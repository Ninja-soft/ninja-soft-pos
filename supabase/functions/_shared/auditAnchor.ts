// =============================================================================
// Ancla diaria de la cadena de auditoría (SEC-40 · ADR-207). Lógica pura.
//
// El documento del ancla es { v, anchor_date, heads: [{ tenant, seq, hash }] }
// con las cabezas ordenadas por tenant. Se serializa en JSON canónico (claves
// ordenadas, sin espacios) y su sha256 hex es el digest que viaja por email,
// queda en el bucket audit-anchors y en la fila de audit_anchors.
//
// La misma serialización la arma audit_chain_verify_anchor en SQL (para
// recalcular el digest de la fila): cualquier cambio acá cambia la versión
// `v` y la función SQL a la vez. Vectores fijos en tests/unit/auditAnchor.test.ts.
// =============================================================================

export const ANCHOR_VERSION = 1;
export const SYSTEM_TENANT_KEY = "00000000-0000-0000-0000-000000000000";

export interface AnchorHead {
  /** tenant_key de audit_chain_heads (0000… = registros de sistema). */
  tenant: string;
  seq: number;
  hash: string | null;
}

export interface AnchorDocument {
  v: number;
  anchor_date: string;
  heads: AnchorHead[];
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/**
 * JSON canónico: claves de objeto en orden por unidad de código (como
 * Array.prototype.sort), sin espacios, arrays en su orden. Rechaza lo que no
 * es JSON (undefined, funciones, números no finitos) para que el digest no
 * dependa de cómo JSON.stringify los descarta.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new Error("canonical_json_non_finite");
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      return `{${keys
        .map((k) => {
          const v = obj[k];
          if (v === undefined) throw new Error(`canonical_json_undefined:${k}`);
          return `${JSON.stringify(k)}:${canonicalJson(v)}`;
        })
        .join(",")}}`;
    }
    default:
      throw new Error(`canonical_json_unsupported:${typeof value}`);
  }
}

/** sha256 hex de un string UTF-8 (Web Crypto: Deno y Node 18+). */
export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Fecha de Argentina (UTC-3 fijo, sin horario de verano) como AAAA-MM-DD. */
export function artDate(now: Date): string {
  return new Date(now.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
}

/** Ruta del objeto dentro del bucket audit-anchors: AAAA/MM/DD.json. */
export function anchorObjectPath(date: string): string {
  if (!DATE_RE.test(date)) throw new Error("anchor_bad_date");
  const [y, m, d] = date.split("-");
  return `${y}/${m}/${d}.json`;
}

/** Normaliza filas de audit_chain_heads (o de audit_anchors.heads) al documento. */
export function anchorDocument(
  date: string,
  rows: Array<{ tenant_key?: string; tenant?: string; last_seq?: number | string; seq?: number | string; last_hash?: string | null; hash?: string | null }>,
): AnchorDocument {
  if (!DATE_RE.test(date)) throw new Error("anchor_bad_date");
  const heads: AnchorHead[] = rows
    .map((r) => ({
      tenant: String(r.tenant_key ?? r.tenant ?? "").toLowerCase(),
      seq: Number(r.last_seq ?? r.seq ?? 0),
      hash: (r.last_hash ?? r.hash ?? null) || null,
    }))
    .filter((h) => h.tenant !== "" && Number.isSafeInteger(h.seq) && h.seq > 0);
  heads.sort((a, b) => (a.tenant < b.tenant ? -1 : a.tenant > b.tenant ? 1 : 0));
  return { v: ANCHOR_VERSION, anchor_date: date, heads };
}

export async function anchorDigest(doc: AnchorDocument): Promise<{ canonical: string; digest: string }> {
  const canonical = canonicalJson(doc as unknown as Json);
  return { canonical, digest: await sha256Hex(canonical) };
}

/** Resultado de un destino (va a audit_anchors.destinations). */
export interface DestinationResult {
  ok: boolean;
  status: string;
  at: string;
  detail?: string;
}

/** Destinos que hay que (re)intentar: los que faltan o fallaron. */
export function pendingDestinations(
  current: Record<string, DestinationResult | undefined> | null | undefined,
  all: readonly string[] = ["email", "storage"],
): string[] {
  return all.filter((k) => !current?.[k]?.ok);
}

/** Lista de emails de operaciones (string con comas o array), validada y sin repetidos. */
export function opsRecipients(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,;\s]+/) : [];
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return [...new Set(list.map((e) => String(e).trim().toLowerCase()).filter((e) => re.test(e)))];
}

/** base64 de un string UTF-8, por tramos (un spread de 100 KB rompe la pila). */
export function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
