// =============================================================================
// Backfill de secretos sellados (SEC-37 · ADR-248). Lógica de la Edge de un
// solo uso `secrets_backfill`, sin Deno ni supabase-js: la base entra por
// `BackfillDeps` (la Edge pasa las llamadas reales, los tests un fake).
//
//   status (sólo lectura): ¿SECRETS_ENC_KEY existe y son 32 bytes?, ida y
//     vuelta seal→open de un valor de prueba en memoria, y por cada
//     tabla.columna cuántos valores faltan sellar y cuántos ya están.
//   seal: copia de respaldo (backup_secrets_<yyyymmdd>, RPC
//     secrets_backfill_backup) → sella valor por valor lo que no empieza con
//     enc:v1: → recuenta → audit_logs `secrets_sealed` con conteos.
//
// Idempotente: sólo se toca lo que no está sellado, y cada escritura es un
// compare-and-swap en SQL (secrets_backfill_set) con el sha256 del valor
// leído. Re-ejecutar no sella dos veces ni pisa un valor que cambió en el
// medio (refresh de un token): lo cuenta como conflicto y queda para la
// próxima corrida.
//
// NUNCA sale un valor: los resultados son conteos y los errores de la base se
// reducen a su código (el `details` de Postgres puede traer la fila entera).
// =============================================================================

import {
  SEALED_PREFIX,
  importSecretKey,
  isSealed,
  isSensitiveKey,
  open,
  seal,
  type SealScope,
} from "./secretBox.ts";

export type SecretTable =
  | "payment_secrets"
  | "platform_secrets"
  | "ml_tokens"
  | "tenant_email_smtp"
  | "shipping_secrets"
  | "nubceo_credentials"
  | "delivery_channel_secrets";

export interface BackfillTarget {
  table: SecretTable;
  column: string;
  /** text: la columna entera es el secreto; jsonb: valores de primer nivel. */
  kind: "text" | "jsonb";
  /** Columnas de la PK (lo único que viaja junto al valor sellado). */
  pk: readonly string[];
  /** Sólo jsonb: qué claves se sellan (igual que el escritor de SEC-35). */
  scope?: SealScope;
  /** Filas a considerar (platform_secrets: sólo las que sella su escritor). */
  only?: { column: string; values: readonly string[] };
}

/**
 * Columnas objetivo: las que SEC-35 sella al escribir y cuyos lectores ya
 * abren los dos formatos (ADR-206 §4 y §5). Fuera a propósito:
 *   - platform_secrets.internal_cron: la leen en claro los crons de pg_cron.
 *   - nubceo_credentials.api_key: SQL arma la pista right(api_key, 4).
 *   - email_providers: sus lectores todavía no abren (fuera de SEC-35).
 *   - supervisor_pin_methods: los lee SQL (SEC-38, Vault).
 */
export const BACKFILL_TARGETS: readonly BackfillTarget[] = [
  { table: "payment_secrets", column: "secrets", kind: "jsonb", pk: ["id"], scope: "sensitive" },
  {
    table: "platform_secrets",
    column: "secrets",
    kind: "jsonb",
    pk: ["key"],
    scope: "sensitive",
    only: { column: "key", values: ["mercadopago", "ai_config", "email_addon", "ml_app"] },
  },
  { table: "ml_tokens", column: "access_token", kind: "text", pk: ["account_id"] },
  { table: "ml_tokens", column: "refresh_token", kind: "text", pk: ["account_id"] },
  { table: "tenant_email_smtp", column: "password", kind: "text", pk: ["tenant_id"] },
  { table: "tenant_email_smtp", column: "resend_api_key", kind: "text", pk: ["tenant_id"] },
  { table: "shipping_secrets", column: "secrets", kind: "jsonb", pk: ["id"], scope: "all" },
  { table: "nubceo_credentials", column: "api_secret", kind: "text", pk: ["tenant_id", "environment"] },
  { table: "delivery_channel_secrets", column: "webhook_secret", kind: "text", pk: ["connection_id"] },
  {
    table: "delivery_channel_secrets",
    column: "credentials",
    kind: "jsonb",
    pk: ["connection_id"],
    scope: "sensitive",
  },
];

/** Tablas que se copian al backup (una vez cada una). */
export const BACKUP_TABLES: readonly SecretTable[] = [...new Set(BACKFILL_TARGETS.map((t) => t.table))];

/** "tabla.columna", la clave de los conteos. */
export const targetId = (t: BackfillTarget): string => `${t.table}.${t.column}`;

/** Columnas a leer de la tabla para este objetivo. */
export const selectColumns = (t: BackfillTarget): string =>
  [...new Set([...t.pk, ...(t.only ? [t.only.column] : []), t.column])].join(", ");

export type Row = Record<string, unknown>;

/** Un valor sin sellar. Vive sólo en memoria de la Edge: nunca se serializa. */
export interface PendingValue {
  /** Clave del jsonb (null en columnas text). */
  field: string | null;
  plain: string;
}

/** ¿La fila entra en este objetivo? (filtro `only`). */
export function rowInScope(t: BackfillTarget, row: Row): boolean {
  if (!t.only) return true;
  return t.only.values.includes(String(row[t.only.column] ?? ""));
}

/** ¿Esta clave del jsonb se sella con el scope del objetivo? */
export function fieldInScope(t: BackfillTarget, field: string): boolean {
  return t.scope === "all" || isSensitiveKey(field);
}

function jsonbObject(v: unknown): Row | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : null;
}

/**
 * Valores de la fila que faltan sellar: strings no vacíos, sin el prefijo
 * enc:v1:, en las claves del scope (jsonb) o la columna entera (text).
 * Mismo criterio que sealFields / sealValue de secretBox.
 */
export function pendingValues(t: BackfillTarget, row: Row): PendingValue[] {
  if (!rowInScope(t, row)) return [];
  const v = row[t.column];
  if (t.kind === "text") {
    return typeof v === "string" && v !== "" && !isSealed(v) ? [{ field: null, plain: v }] : [];
  }
  const obj = jsonbObject(v);
  if (!obj) return [];
  const out: PendingValue[] = [];
  for (const [field, val] of Object.entries(obj)) {
    if (typeof val !== "string" || val === "" || isSealed(val)) continue;
    if (!fieldInScope(t, field)) continue;
    out.push({ field, plain: val });
  }
  return out;
}

/** Valores ya sellados de la fila (cualquier clave del jsonb). */
export function sealedValues(t: BackfillTarget, row: Row): number {
  if (!rowInScope(t, row)) return 0;
  const v = row[t.column];
  if (t.kind === "text") return isSealed(v) ? 1 : 0;
  const obj = jsonbObject(v);
  return obj ? Object.values(obj).filter(isSealed).length : 0;
}

/** PK de la fila como objeto de strings (lo que recibe secrets_backfill_set). */
export function pkOf(t: BackfillTarget, row: Row): Record<string, string> {
  const pk: Record<string, string> = {};
  for (const c of t.pk) pk[c] = String(row[c] ?? "");
  return pk;
}

export type Counts = Record<string, number>;

/** Conteo de pendientes y sellados por tabla.columna. */
export function countAll(rowsByTarget: Map<string, Row[]>): { pending: Counts; sealed: Counts } {
  const pending: Counts = {};
  const sealed: Counts = {};
  for (const t of BACKFILL_TARGETS) {
    const id = targetId(t);
    const rows = rowsByTarget.get(id) ?? [];
    pending[id] = rows.reduce((n, r) => n + pendingValues(t, r).length, 0);
    sealed[id] = rows.reduce((n, r) => n + sealedValues(t, r), 0);
  }
  return { pending, sealed };
}

// ── clave ───────────────────────────────────────────────────────────────────

export type KeyState = "ok" | "missing" | "invalid";

/**
 * Estado de SECRETS_ENC_KEY y prueba de ida y vuelta con un valor aleatorio
 * en memoria (no toca la base). Nunca devuelve la clave.
 */
export async function checkKey(raw: string | null | undefined): Promise<{
  key: KeyState;
  roundtrip: boolean;
  cryptoKey: CryptoKey | null;
}> {
  const clean = String(raw ?? "").trim();
  if (!clean) return { key: "missing", roundtrip: false, cryptoKey: null };
  let k: CryptoKey;
  try {
    k = await importSecretKey(clean);
  } catch {
    return { key: "invalid", roundtrip: false, cryptoKey: null };
  }
  try {
    const probe = `sec37-roundtrip-${crypto.randomUUID()}`;
    const box = await seal(probe, k);
    const ok = isSealed(box) && box !== probe && (await open(box, k)) === probe;
    return { key: "ok", roundtrip: ok, cryptoKey: ok ? k : null };
  } catch {
    return { key: "ok", roundtrip: false, cryptoKey: null };
  }
}

// ── utilidades ──────────────────────────────────────────────────────────────

/** sha256 hex del texto UTF-8 (lo mismo que calcula SQL para el CAS). */
export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Sufijo del schema de backup: fecha UTC yyyymmdd. */
export function backupSuffix(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

export const CONFIRM_WORD = "SELLAR";

export type Action = "status" | "seal";

/** Acción del body: sin body o sin action = status (sólo lectura). */
export function parseAction(body: unknown): { action: Action; confirmed: boolean } | { error: string } {
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Row) : {};
  const a = b.action ?? "status";
  if (a === "status") return { action: "status", confirmed: false };
  if (a === "seal") return { action: "seal", confirmed: b.confirm === CONFIRM_WORD };
  return { error: "invalid_action" };
}

/**
 * Error sin datos: sólo el código (Postgres / PostgREST) o el nombre del
 * error. Nunca `message` de un error de base (puede citar el valor) ni
 * `details` (trae la fila que falló un check).
 */
export function errorCode(e: unknown): string {
  if (e && typeof e === "object") {
    const o = e as { code?: unknown; name?: unknown };
    if (typeof o.code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(o.code)) return o.code;
    if (typeof o.name === "string" && /^[A-Za-z]{1,40}$/.test(o.name)) return o.name;
  }
  return "error";
}

// ── corridas ────────────────────────────────────────────────────────────────

export interface SetArgs {
  p_table: string;
  p_pk: Record<string, string>;
  p_column: string;
  p_field: string | null;
  p_old_sha256: string;
  p_new: string;
}

export interface BackfillDeps {
  /** Valor crudo de SECRETS_ENC_KEY (o null). */
  keyRaw: string | null;
  /** Filas de la tabla con selectColumns(t) (todas, paginadas por la Edge). */
  fetchRows(t: BackfillTarget): Promise<Row[]>;
  /** RPC secrets_backfill_backup. */
  backup(suffix: string): Promise<{ schema: string; tables: Record<string, { rows: number; created: boolean }> }>;
  /** RPC secrets_backfill_set: true si escribió la fila. */
  setValue(args: SetArgs): Promise<boolean>;
  /** Inserta audit_logs; true si quedó escrito. */
  audit(after: Row): Promise<boolean>;
  now(): Date;
  /** Log de la Edge (sólo eventos con conteos y códigos). */
  log?(evt: Row): void;
}

export interface StatusResult {
  key: KeyState;
  roundtrip: boolean;
  pending: Counts;
  sealed: Counts;
}

async function readAll(deps: BackfillDeps): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>();
  for (const t of BACKFILL_TARGETS) out.set(targetId(t), await deps.fetchRows(t));
  return out;
}

export async function runStatus(deps: BackfillDeps): Promise<StatusResult> {
  const { key, roundtrip } = await checkKey(deps.keyRaw);
  const { pending, sealed } = countAll(await readAll(deps));
  return { key, roundtrip, pending, sealed };
}

export interface TargetOutcome {
  sealed: number;
  conflicts: number;
  errors: number;
}

export type SealResult =
  | { ok: false; error: string; key?: KeyState; roundtrip?: boolean }
  | {
      ok: true;
      backup_schema: string;
      backup: Record<string, { rows: number; created: boolean }>;
      results: Record<string, TargetOutcome>;
      pending_before: Counts;
      pending_after: Counts;
      sealed_after: Counts;
      audited: boolean;
    };

export async function runSeal(deps: BackfillDeps): Promise<SealResult> {
  // 1) Clave válida y ida y vuelta OK: si no, no se toca nada.
  const { key, roundtrip, cryptoKey } = await checkKey(deps.keyRaw);
  if (key !== "ok" || !roundtrip || !cryptoKey) return { ok: false, error: "key_not_ready", key, roundtrip };

  // 2) Backup ANTES de modificar. Si falla, no se sella nada.
  const suffix = backupSuffix(deps.now());
  let backup: Awaited<ReturnType<BackfillDeps["backup"]>>;
  try {
    backup = await deps.backup(suffix);
  } catch (e) {
    deps.log?.({ evt: "secrets_backfill_backup_failed", code: errorCode(e) });
    return { ok: false, error: "backup_failed" };
  }

  // 3) Sellar fila por fila sólo lo pendiente (CAS por sha256 del valor leído).
  const before = await readAll(deps);
  const pendingBefore = countAll(before).pending;
  const results: Record<string, TargetOutcome> = {};
  for (const t of BACKFILL_TARGETS) {
    const id = targetId(t);
    const out: TargetOutcome = { sealed: 0, conflicts: 0, errors: 0 };
    for (const row of before.get(id) ?? []) {
      for (const pv of pendingValues(t, row)) {
        try {
          const sealedValue = await seal(pv.plain, cryptoKey);
          // Se verifica que abre al mismo valor antes de escribirlo.
          if (!sealedValue.startsWith(SEALED_PREFIX) || (await open(sealedValue, cryptoKey)) !== pv.plain) {
            out.errors++;
            continue;
          }
          const wrote = await deps.setValue({
            p_table: t.table,
            p_pk: pkOf(t, row),
            p_column: t.column,
            p_field: pv.field,
            p_old_sha256: await sha256Hex(pv.plain),
            p_new: sealedValue,
          });
          if (wrote) out.sealed++;
          else out.conflicts++;
        } catch (e) {
          out.errors++;
          deps.log?.({ evt: "secrets_backfill_set_failed", target: id, code: errorCode(e) });
        }
      }
    }
    results[id] = out;
  }

  // 4) Recuento real después de escribir.
  const after = countAll(await readAll(deps));

  // 5) Auditoría con conteos, sin valores.
  const audited = await deps.audit({
    backup_schema: backup.schema,
    results,
    pending_before: pendingBefore,
    pending_after: after.pending,
  });

  return {
    ok: true,
    backup_schema: backup.schema,
    backup: backup.tables,
    results,
    pending_before: pendingBefore,
    pending_after: after.pending,
    sealed_after: after.sealed,
    audited,
  };
}
