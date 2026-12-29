// @vitest-environment node
// =============================================================================
// SEC-37 · ADR-248: backfill de secretos sellados (_shared/secretsBackfill.ts,
// Edge secrets_backfill, migración 20270206140000_sec37_secrets_backfill).
//   * selección: qué tablas, columnas, filas y claves jsonb entran;
//   * clave: missing / invalid / ok + ida y vuelta en memoria;
//   * seal de punta a punta contra una base falsa que imita el CAS de SQL:
//     backup antes de escribir, abre al mismo valor, idempotente al re-correr,
//     conflicto si el valor cambió en el medio, sin clave no toca nada;
//   * nunca se serializa un valor (resultado, auditoría ni logs);
//   * la migración y la Edge siguen las reglas (lista cerrada, grants, MFA).
// =============================================================================
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isSealed, isSensitiveKey, open } from "@/supabase/functions/_shared/secretBox";
import {
  BACKFILL_TARGETS,
  BACKUP_TABLES,
  backupSuffix,
  checkKey,
  countAll,
  errorCode,
  parseAction,
  pendingValues,
  pkOf,
  runSeal,
  runStatus,
  sealedValues,
  selectColumns,
  sha256Hex,
  targetId,
  type BackfillDeps,
  type BackfillTarget,
  type Row,
  type SetArgs,
} from "@/supabase/functions/_shared/secretsBackfill";

const ROOT = path.resolve(__dirname, "..", "..");
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");

// Clave de prueba 0x00..0x1f (32 bytes) y otra de 16 bytes (inválida).
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const SHORT_KEY = "AAECAwQFBgcICQoLDA0ODw==";

const target = (table: string, column: string): BackfillTarget => {
  const t = BACKFILL_TARGETS.find((x) => x.table === table && x.column === column);
  if (!t) throw new Error(`sin objetivo ${table}.${column}`);
  return t;
};

// Valores marcados: si alguno aparece en una salida, se filtró un secreto.
const S = (n: string) => `PLAIN-SECRET-${n}-zz`;

// ── base falsa ──────────────────────────────────────────────────────────────

type Tables = Record<string, Row[]>;

function seedTables(): Tables {
  return {
    payment_secrets: [
      {
        id: "p1",
        secrets: { access_token: S("mp-at"), refresh_token: S("mp-rt"), mp_user_id: "123", public_key: "APP_USR-pub", expires_at: "2027-01-01" },
      },
      { id: "p2", secrets: { api_key: S("getnet"), merchant_id: "m-9", device_serials: ["a"], nested: { token: "x" } } },
      { id: "p3", secrets: {} },
    ],
    platform_secrets: [
      { key: "mercadopago", secrets: { client_id: "cid", client_secret: S("mp-cs"), webhook_secret: S("mp-wh") } },
      { key: "ai_config", secrets: { provider: "gemini", gemini_api_key: S("gem"), beta_owner_email: "a@b.c", addon_price_ars: "1000" } },
      // Fuera de la lista: la leen los crons en claro.
      { key: "internal_cron", secrets: { token: S("cron"), apikey: S("anon") } },
      { key: "audit_anchor", secrets: { email: "ops@x.y" } },
    ],
    ml_tokens: [
      { account_id: "a1", access_token: S("ml-at"), refresh_token: S("ml-rt") },
      { account_id: "a2", access_token: S("ml-at2"), refresh_token: null },
    ],
    tenant_email_smtp: [{ tenant_id: "t1", password: S("smtp"), resend_api_key: "" }],
    shipping_secrets: [{ id: "s1", secrets: { username: S("user"), password: S("pass"), port: 443 } }],
    nubceo_credentials: [{ tenant_id: "t1", environment: "prod", api_key: "KEY-1234", api_secret: S("nub") }],
    delivery_channel_secrets: [
      { connection_id: "c1", webhook_secret: S("dwh-0123456789"), credentials: { client_id: "cli", client_secret: S("dcs") } },
    ],
  };
}

/** Elemento i del array (falla el test si no existe). */
function at<T>(a: T[] | undefined, i: number): T {
  const v = a?.[i];
  if (v === undefined) throw new Error(`sin elemento ${i}`);
  return v;
}

const SENSITIVE_SQL = /c_sensitive constant text := '([^']+)'/;

/** Imita secrets_backfill_set: lista cerrada + CAS por sha256 + no re-sella. */
async function fakeSet(db: Tables, a: SetArgs): Promise<boolean> {
  const t = BACKFILL_TARGETS.find((x) => x.table === a.p_table && x.column === a.p_column);
  if (!t) throw { code: "22023", message: "target_not_allowed" };
  if (!isSealed(a.p_new)) throw { code: "22023", message: "not_sealed" };
  const row = (db[t.table] ?? []).find((r) => t.pk.every((c) => String(r[c]) === a.p_pk[c]));
  if (!row) return false;
  if (t.only && !t.only.values.includes(String(row[t.only.column]))) return false;
  if (t.kind === "text") {
    const cur = row[t.column];
    if (typeof cur !== "string" || isSealed(cur) || (await sha256Hex(cur)) !== a.p_old_sha256) return false;
    row[t.column] = a.p_new;
    return true;
  }
  if (!a.p_field || (t.scope !== "all" && !isSensitiveKey(a.p_field))) throw { code: "22023", message: "field_not_allowed" };
  const obj = row[t.column] as Row;
  const cur = obj?.[a.p_field];
  if (typeof cur !== "string" || isSealed(cur) || (await sha256Hex(cur)) !== a.p_old_sha256) return false;
  row[t.column] = { ...obj, [a.p_field]: a.p_new };
  return true;
}

function fakeDeps(db: Tables, over: Partial<BackfillDeps> = {}) {
  const calls = { backup: [] as string[], set: [] as SetArgs[], audit: [] as Row[], logs: [] as Row[], order: [] as string[] };
  const backups: Record<string, Tables> = {};
  const deps: BackfillDeps = {
    keyRaw: KEY,
    async fetchRows(t) {
      return (db[t.table] ?? [])
        .filter((r) => !t.only || t.only.values.includes(String(r[t.only.column])))
        .map((r) => structuredClone(r));
    },
    async backup(suffix) {
      calls.order.push("backup");
      calls.backup.push(suffix);
      const schema = `backup_secrets_${suffix}`;
      const created = !backups[schema];
      if (created) backups[schema] = structuredClone(db);
      const tables: Record<string, { rows: number; created: boolean }> = {};
      for (const t of BACKUP_TABLES) tables[t] = { rows: backups[schema]?.[t]?.length ?? 0, created };
      return { schema, tables };
    },
    async setValue(a) {
      calls.order.push("set");
      calls.set.push(a);
      return fakeSet(db, a);
    },
    async audit(after) {
      calls.audit.push(after);
      return true;
    },
    now: () => new Date("2026-12-30T03:04:05Z"),
    log: (e) => calls.logs.push(e),
    ...over,
  };
  return { deps, calls, backups };
}

const allMarkers = (db: Tables) => JSON.stringify(db).match(/PLAIN-SECRET-[a-z0-9-]+-zz/g) ?? [];

// ── selección ───────────────────────────────────────────────────────────────

describe("secretsBackfill · selección de columnas", () => {
  it("objetivos: las columnas de SEC-35 y nada fuera de lista", () => {
    expect(BACKFILL_TARGETS.map(targetId).sort()).toEqual(
      [
        "delivery_channel_secrets.credentials",
        "delivery_channel_secrets.webhook_secret",
        "ml_tokens.access_token",
        "ml_tokens.refresh_token",
        "nubceo_credentials.api_secret",
        "payment_secrets.secrets",
        "platform_secrets.secrets",
        "shipping_secrets.secrets",
        "tenant_email_smtp.password",
        "tenant_email_smtp.resend_api_key",
      ].sort(),
    );
    // nubceo api_key queda en claro (SQL arma la pista right(api_key, 4)).
    expect(BACKFILL_TARGETS.some((t) => t.table === "nubceo_credentials" && t.column === "api_key")).toBe(false);
    expect(target("platform_secrets", "secrets").only?.values).toEqual(["mercadopago", "ai_config", "email_addon", "ml_app"]);
    expect(target("shipping_secrets", "secrets").scope).toBe("all");
    expect(BACKUP_TABLES).toHaveLength(7);
  });

  it("jsonb sensitive: sólo claves sensibles string no vacías y no selladas", () => {
    const t = target("payment_secrets", "secrets");
    const fields = pendingValues(t, {
      id: "x",
      secrets: {
        access_token: "a",
        refresh_token: "enc:v1:AAAA:BBBB",
        mp_user_id: "1",
        public_key: "p",
        client_secret: "",
        pin: "1234",
        nested: { token: "x" },
        point_pos_ids: ["1"],
        api_key: 7,
      },
    }).map((p) => p.field);
    expect(fields.sort()).toEqual(["access_token", "pin"]);
  });

  it("jsonb scope all: todo string no vacío; text: la columna entera", () => {
    expect(pendingValues(target("shipping_secrets", "secrets"), { id: "s", secrets: { username: "u", port: 1, x: "" } }).map((p) => p.field)).toEqual(["username"]);
    expect(pendingValues(target("ml_tokens", "refresh_token"), { account_id: "a", refresh_token: null })).toEqual([]);
    expect(pendingValues(target("tenant_email_smtp", "password"), { tenant_id: "t", password: "" })).toEqual([]);
    expect(pendingValues(target("ml_tokens", "access_token"), { account_id: "a", access_token: "enc:v1:x:y" })).toEqual([]);
    expect(pendingValues(target("ml_tokens", "access_token"), { account_id: "a", access_token: "tok" })).toEqual([{ field: null, plain: "tok" }]);
  });

  it("platform_secrets: internal_cron y filas fuera de lista nunca entran", () => {
    const t = target("platform_secrets", "secrets");
    expect(pendingValues(t, { key: "internal_cron", secrets: { token: "t", apikey: "k" } })).toEqual([]);
    expect(sealedValues(t, { key: "internal_cron", secrets: { token: "enc:v1:a:b" } })).toBe(0);
    expect(pendingValues(t, { key: "ml_app", secrets: { client_secret: "c", client_id: "i" } }).map((p) => p.field)).toEqual(["client_secret"]);
  });

  it("select con PK + filtro + columna; PK compuesta de nubceo", () => {
    expect(selectColumns(target("platform_secrets", "secrets"))).toBe("key, secrets");
    expect(selectColumns(target("nubceo_credentials", "api_secret"))).toBe("tenant_id, environment, api_secret");
    expect(pkOf(target("nubceo_credentials", "api_secret"), { tenant_id: "t", environment: "prod", api_secret: "s" })).toEqual({ tenant_id: "t", environment: "prod" });
  });

  it("conteos por tabla.columna", () => {
    const db = seedTables();
    const m = new Map(backfillRows(db));
    const { pending, sealed } = countAll(m);
    expect(pending["payment_secrets.secrets"]).toBe(3);
    expect(pending["platform_secrets.secrets"]).toBe(3);
    expect(pending["ml_tokens.refresh_token"]).toBe(1);
    expect(pending["tenant_email_smtp.resend_api_key"]).toBe(0);
    expect(pending["shipping_secrets.secrets"]).toBe(2);
    expect(Object.values(sealed).every((n) => n === 0)).toBe(true);
  });
});

function backfillRows(db: Tables): Array<[string, Row[]]> {
  return BACKFILL_TARGETS.map((t) => [
    targetId(t),
    (db[t.table] ?? []).filter((r) => !t.only || t.only.values.includes(String(r[t.only.column]))),
  ]);
}

// ── clave y utilidades ──────────────────────────────────────────────────────

describe("secretsBackfill · clave y utilidades", () => {
  it("checkKey: missing, invalid y ok con ida y vuelta", async () => {
    expect(await checkKey(null)).toMatchObject({ key: "missing", roundtrip: false });
    expect(await checkKey("   ")).toMatchObject({ key: "missing", roundtrip: false });
    expect(await checkKey(SHORT_KEY)).toMatchObject({ key: "invalid", roundtrip: false });
    expect(await checkKey("no es base64 !!")).toMatchObject({ key: "invalid", roundtrip: false });
    const ok = await checkKey(KEY);
    expect(ok.key).toBe("ok");
    expect(ok.roundtrip).toBe(true);
  });

  it("acción: sin body = status; seal sólo confirma con SELLAR", () => {
    expect(parseAction(undefined)).toEqual({ action: "status", confirmed: false });
    expect(parseAction({})).toEqual({ action: "status", confirmed: false });
    expect(parseAction({ action: "seal" })).toEqual({ action: "seal", confirmed: false });
    expect(parseAction({ action: "seal", confirm: "sellar" })).toEqual({ action: "seal", confirmed: false });
    expect(parseAction({ action: "seal", confirm: "SELLAR" })).toEqual({ action: "seal", confirmed: true });
    expect(parseAction({ action: "drop" })).toEqual({ error: "invalid_action" });
  });

  it("sufijo de backup UTC y sha256 igual al de SQL", async () => {
    expect(backupSuffix(new Date("2026-12-30T23:59:59Z"))).toBe("20261230");
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await sha256Hex("contraseña ñ")).toBe(createHash("sha256").update("contraseña ñ", "utf8").digest("hex"));
  });

  it("errorCode: sólo el código, nunca mensaje ni details", () => {
    const e = { code: "23514", message: `violates check ${S("x")}`, details: `Failing row contains (${S("y")})` };
    expect(errorCode(e)).toBe("23514");
    expect(errorCode(new TypeError(S("z")))).toBe("TypeError");
    expect(errorCode({ code: `bad code ${S("w")}` })).toBe("error");
    expect(errorCode("x")).toBe("error");
  });
});

// ── corridas ────────────────────────────────────────────────────────────────

describe("secretsBackfill · status", () => {
  it("sólo lectura: no hace backup ni escribe, y no devuelve valores", async () => {
    const db = seedTables();
    const { deps, calls } = fakeDeps(db);
    const r = await runStatus(deps);
    expect(r.key).toBe("ok");
    expect(r.roundtrip).toBe(true);
    expect(r.pending["payment_secrets.secrets"]).toBe(3);
    expect(calls.backup).toEqual([]);
    expect(calls.set).toEqual([]);
    expect(calls.audit).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/PLAIN-SECRET|AAECAwQF/);
  });

  it("sin clave: key missing y conteos igual", async () => {
    const { deps } = fakeDeps(seedTables(), { keyRaw: null });
    const r = await runStatus(deps);
    expect(r).toMatchObject({ key: "missing", roundtrip: false });
    expect(r.pending["ml_tokens.access_token"]).toBe(2);
  });
});

describe("secretsBackfill · seal", () => {
  it("backup antes de escribir, sella todo lo pendiente y abre al mismo valor", async () => {
    const db = seedTables();
    const original = structuredClone(db);
    const { deps, calls, backups } = fakeDeps(db);
    const r = await runSeal(deps);
    if (!r.ok) throw new Error(r.error);

    expect(calls.order[0]).toBe("backup");
    expect(calls.backup).toEqual(["20261230"]);
    expect(r.backup_schema).toBe("backup_secrets_20261230");
    expect(backups["backup_secrets_20261230"]).toEqual(original);

    expect(Object.values(r.pending_after).every((n) => n === 0)).toBe(true);
    expect(r.pending_before["payment_secrets.secrets"]).toBe(3);
    expect(r.results["payment_secrets.secrets"]).toEqual({ sealed: 3, conflicts: 0, errors: 0 });
    expect(r.audited).toBe(true);

    // Lo que no es secreto queda igual; lo sellado abre al valor original.
    const p1 = at(db.payment_secrets, 0).secrets as Row;
    expect(p1.mp_user_id).toBe("123");
    expect(p1.public_key).toBe("APP_USR-pub");
    expect(await open(p1.access_token as string, KEY)).toBe(S("mp-at"));
    expect((at(db.payment_secrets, 1).secrets as Row).nested).toEqual({ token: "x" });
    expect(await open(at(db.ml_tokens, 0).refresh_token as string, KEY)).toBe(S("ml-rt"));
    expect(at(db.ml_tokens, 1).refresh_token).toBeNull();
    expect(at(db.nubceo_credentials, 0).api_key).toBe("KEY-1234");
    expect((at(db.shipping_secrets, 0).secrets as Row).port).toBe(443);
    // internal_cron intacto.
    expect(at(db.platform_secrets, 2)).toEqual(at(original.platform_secrets, 2));
    // En toda la base sólo quedan en claro los de internal_cron.
    expect(allMarkers(db).sort()).toEqual([S("anon"), S("cron")].sort());
  });

  it("idempotente: la segunda corrida no sella nada ni pisa el backup del día", async () => {
    const db = seedTables();
    const original = structuredClone(db);
    const { deps, calls, backups } = fakeDeps(db);
    await runSeal(deps);
    const afterFirst = structuredClone(db);
    calls.set.length = 0;

    const r2 = await runSeal(deps);
    if (!r2.ok) throw new Error(r2.error);
    expect(calls.set).toEqual([]);
    expect(db).toEqual(afterFirst);
    expect(Object.values(r2.results).every((o) => o.sealed === 0 && o.conflicts === 0 && o.errors === 0)).toBe(true);
    expect(Object.values(r2.pending_before).every((n) => n === 0)).toBe(true);
    expect(Object.values(r2.backup).every((b) => b.created === false)).toBe(true);
    expect(backups["backup_secrets_20261230"]).toEqual(original);
  });

  it("valor cambiado entre la lectura y la escritura: conflicto, no se pisa", async () => {
    const db = seedTables();
    const { deps } = fakeDeps(db);
    const base = deps.setValue;
    deps.setValue = async (a) => {
      if (a.p_table === "ml_tokens" && a.p_column === "access_token" && a.p_pk.account_id === "a1") {
        at(db.ml_tokens, 0).access_token = "token-refrescado";
      }
      return base(a);
    };
    const r = await runSeal(deps);
    if (!r.ok) throw new Error(r.error);
    expect(r.results["ml_tokens.access_token"]).toEqual({ sealed: 1, conflicts: 1, errors: 0 });
    expect(at(db.ml_tokens, 0).access_token).toBe("token-refrescado");
    expect(r.pending_after["ml_tokens.access_token"]).toBe(1);
  });

  it("sin clave, clave inválida o backup fallido: no escribe nada", async () => {
    for (const keyRaw of [null, SHORT_KEY]) {
      const db = seedTables();
      const { deps, calls } = fakeDeps(db, { keyRaw });
      const r = await runSeal(deps);
      expect(r).toMatchObject({ ok: false, error: "key_not_ready" });
      expect(calls.backup).toEqual([]);
      expect(calls.set).toEqual([]);
      expect(db).toEqual(seedTables());
    }
    const db = seedTables();
    const { deps, calls } = fakeDeps(db, {
      backup: async () => {
        throw { code: "42501", message: S("leak"), details: S("leak2") };
      },
    });
    const r = await runSeal(deps);
    expect(r).toEqual({ ok: false, error: "backup_failed" });
    expect(calls.set).toEqual([]);
    expect(JSON.stringify(calls.logs)).not.toMatch(/PLAIN-SECRET/);
  });

  it("un error de la base cuenta como error, sigue con el resto y no filtra el valor", async () => {
    const db = seedTables();
    const { deps, calls } = fakeDeps(db);
    const base = deps.setValue;
    deps.setValue = async (a) => {
      if (a.p_table === "nubceo_credentials") throw { code: "23514", message: "check", details: `Failing row contains (${S("nub")})` };
      return base(a);
    };
    const r = await runSeal(deps);
    if (!r.ok) throw new Error(r.error);
    expect(r.results["nubceo_credentials.api_secret"]).toEqual({ sealed: 0, conflicts: 0, errors: 1 });
    expect(r.results["payment_secrets.secrets"]?.sealed).toBe(3);
    expect(calls.logs).toEqual([{ evt: "secrets_backfill_set_failed", target: "nubceo_credentials.api_secret", code: "23514" }]);
  });

  it("nunca se serializa un valor: ni en el resultado, ni en la auditoría, ni en el CAS", async () => {
    const db = seedTables();
    const { deps, calls } = fakeDeps(db);
    const r = await runSeal(deps);
    const out = JSON.stringify({ r, audit: calls.audit, logs: calls.logs });
    expect(out).not.toMatch(/PLAIN-SECRET/);
    expect(out).not.toContain(KEY);
    expect(out).not.toContain("enc:v1:");
    // A secrets_backfill_set viaja el hash y el valor sellado, nunca el claro.
    const setPayload = JSON.stringify(calls.set);
    expect(setPayload).not.toMatch(/PLAIN-SECRET/);
    for (const a of calls.set) {
      expect(a.p_old_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(isSealed(a.p_new)).toBe(true);
    }
    expect(Object.keys(at(calls.audit, 0)).sort()).toEqual(["backup_schema", "pending_after", "pending_before", "results"]);
  });
});

// ── migración y Edge ────────────────────────────────────────────────────────

describe("secretsBackfill · migración y Edge", () => {
  const sql = read("supabase/migrations/20270206140000_sec37_secrets_backfill.sql");
  const edge = read("supabase/functions/secrets_backfill/index.ts");

  it("el patrón sensible de SQL es el mismo que isSensitiveKey", () => {
    const m = sql.match(SENSITIVE_SQL);
    expect(m).not.toBeNull();
    const re = new RegExp(String(m?.[1]), "i");
    const keys = ["access_token", "client_secret", "password", "passwd", "api_key", "apikey", "private_key", "smtp_pass", "pass", "pin", "PIN", "client_id", "merchant_id", "public_key", "pinned", "passport", "email", "device_serials"];
    for (const k of keys) expect(re.test(k), k).toBe(isSensitiveKey(k));
  });

  it("lista cerrada: cada objetivo tiene su rama y nada más", () => {
    const branches = [...sql.matchAll(/when '([a-z_]+\.[a-z_]+)' then/g)].map((m) => m[1]).sort();
    expect(branches).toEqual(BACKFILL_TARGETS.map(targetId).sort());
    expect(sql).toMatch(/raise exception 'target_not_allowed'/);
    expect(sql).toMatch(/key in \('mercadopago', 'ai_config', 'email_addon', 'ml_app'\)/);
    expect(sql).toMatch(/p_new not like 'enc:v1:%'/);
    for (const t of BACKUP_TABLES) expect(sql).toContain(`'${t}'`);
  });

  it("funciones SECURITY DEFINER sólo para service_role", () => {
    for (const fn of ["secrets_backfill_backup(text)", "secrets_backfill_set(text, jsonb, text, text, text, text)"]) {
      expect(sql).toContain(`revoke all on function public.${fn} from public, anon, authenticated;`);
      expect(sql).toContain(`grant execute on function public.${fn} to service_role;`);
    }
    expect(sql.match(/security definer\s+set search_path = public, pg_temp/g)).toHaveLength(2);
    expect(sql).toMatch(/revoke all on schema %I from public, anon, authenticated/);
  });

  it("Edge: staff + MFA, verify_jwt, sin valores en logs", () => {
    expect(edge).toMatch(/if \(!meta\.is_internal\) return json\(\{ error: "forbidden" \}, 403\)/);
    expect(edge).toMatch(/await staffMfaRejection\(userClient, authHeader\)/);
    expect(edge).toMatch(/confirm_required/);
    expect(read("supabase/config.toml")).toMatch(/\[functions\.secrets_backfill\]\r?\nverify_jwt = true/);
    // Logs y respuestas de error sólo con errorCode.
    for (const m of edge.matchAll(/console\.(log|warn|error)\(([^;]*)\);/g)) {
      expect(m[2]).not.toMatch(/message|details|plain|keyRaw/);
    }
    expect(edge).not.toMatch(/error\.message|\.details/);
  });
});
