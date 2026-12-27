// Incidentes de operación (OPS-35 · ADR-229): helpers server-side para abrir o
// sumar a un incidente en `ops_incidents` vía la RPC `ops_incident_upsert`
// (sólo service_role). NUNCA importar desde código de cliente: la key de
// service role sólo existe en el server (`SUPABASE_SERVICE_ROLE_KEY`). Sin la
// env, todo queda dormido (no rompe ni loguea nada nuevo).

import { redact } from "@/lib/errors/clientError";

export type OpsIncidentSource = "cron" | "webhook" | "arca" | "client_error" | "edge";
export type OpsIncidentSeverity = "low" | "medium" | "high" | "critical";

export interface OpsIncidentInput {
  source: OpsIncidentSource;
  key: string;
  severity: OpsIncidentSeverity;
  sample?: string | null;
  tenant?: string | null;
  count?: number;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Llama a `ops_incident_upsert`. Devuelve false (sin tirar) si no está configurado o falla. */
export async function upsertOpsIncident(
  opts: { fetchFn: FetchFn; supabaseUrl: string | undefined; serviceKey: string | undefined; timeoutMs?: number },
  input: OpsIncidentInput,
): Promise<boolean> {
  const { fetchFn, supabaseUrl, serviceKey, timeoutMs = 2_000 } = opts;
  if (!supabaseUrl || !serviceKey) return false;
  try {
    const r = await fetchFn(`${supabaseUrl.replace(/\/+$/, "")}/rest/v1/rpc/ops_incident_upsert`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        p_source: input.source,
        p_key: input.key.slice(0, 200),
        p_severity: input.severity,
        // La RPC vuelve a tachar con ops_redact; se limpia también acá.
        p_sample: input.sample ? redact(input.sample).slice(0, 500) : null,
        p_tenant: input.tenant ?? null,
        p_count: input.count ?? 1,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** Repeticiones por clave en la ventana antes de abrir/sumar al incidente. */
export const CLIENT_INCIDENT_THRESHOLD = 5;
export const CLIENT_INCIDENT_WINDOW_MS = 10 * 60_000;
/** Tope de upserts por instancia y ventana: el endpoint es público y la clave la arma el cliente. */
export const CLIENT_INCIDENT_MAX_UPSERTS = 20;

/**
 * Contador en memoria por instancia: `hit(key)` devuelve true cada vez que la
 * clave junta `threshold` repeticiones dentro de la ventana (y reinicia su
 * cuenta), con un tope de `maxUpserts` true por ventana para toda la instancia.
 * En serverless cada instancia cuenta por separado: es una señal, no un conteo exacto.
 */
export function createIncidentCounter(
  threshold = CLIENT_INCIDENT_THRESHOLD,
  windowMs = CLIENT_INCIDENT_WINDOW_MS,
  maxUpserts = CLIENT_INCIDENT_MAX_UPSERTS,
  maxKeys = 500,
) {
  const keys = new Map<string, { n: number; start: number }>();
  let budget = { used: 0, start: 0 };
  return {
    hit(key: string, now = Date.now()): boolean {
      if (now - budget.start > windowMs) budget = { used: 0, start: now };
      let e = keys.get(key);
      if (!e || now - e.start > windowMs) {
        if (!e && keys.size >= maxKeys) {
          for (const [k, v] of keys) if (now - v.start > windowMs) keys.delete(k);
          if (keys.size >= maxKeys) return false;
        }
        e = { n: 0, start: now };
        keys.set(key, e);
      }
      e.n += 1;
      if (e.n < threshold) return false;
      keys.delete(key);
      if (budget.used >= maxUpserts) return false;
      budget.used += 1;
      return true;
    },
  };
}

/** Saca del path los segmentos variables (uuid, números, ids largos) para que un error no abra un incidente por registro. */
export function normalizeIncidentPath(path: string): string {
  const normalized = path
    .split("/")
    .map((seg) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /\d/.test(seg) || seg.length > 40 ? ":id" : seg,
    )
    .join("/");
  return redact(normalized).slice(0, 120);
}

/** Digest de Next: alfanumérico corto. Cualquier otra cosa se ignora (lo manda el cliente). */
const DIGEST_RE = /^[A-Za-z0-9]{1,32}$/;

/** Clave del incidente de un error del front: el digest de Next o el nombre + path normalizado. Sin PII. */
export function clientIncidentKey(r: { kind: string; name: string; digest: string | null; path: string }): string {
  const name = r.name.replace(/[^A-Za-z0-9_.$-]/g, "").slice(0, 40) || "Error";
  const what = r.digest && DIGEST_RE.test(r.digest) ? `digest:${r.digest}` : `${name}@${normalizeIncidentPath(r.path)}`;
  return `${r.kind}:${what}`.slice(0, 200);
}

/** Muestra del incidente del front: sin el mensaje (texto libre del cliente, puede traer datos personales). */
export function clientIncidentSample(r: { name: string; boundary: string; path: string; digest: string | null }): string {
  const digest = r.digest && DIGEST_RE.test(r.digest) ? ` digest ${r.digest}` : "";
  return `${r.name.slice(0, 80)} en ${r.boundary.slice(0, 40)} ${normalizeIncidentPath(r.path)}${digest}`;
}
