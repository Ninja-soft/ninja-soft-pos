// Healthcheck (F1.5 · ADR-098). Liveness siempre; con ?deep=1 además prueba que
// Supabase responde (Auth y PostgREST con la anon key, nada privado). Pensado
// para un monitor de uptime externo y para el humo post-deploy.
import pkg from "../package.json";

// Versión de la app (OPS-53): sale de package.json en el build, no de
// npm_package_version (que sólo existe si el proceso arranca con npm/pnpm y en
// Vercel no está). La sube `pnpm release:prepare` en cada deploy.
export const APP_VERSION: string = pkg.version;

export interface HealthCheck {
  ok: boolean;
  status: number | null;
  ms: number;
  error?: string;
}

export interface HealthReport {
  status: "ok" | "degraded";
  service: string;
  version: string;
  env: string;
  commit: string | null;
  time: string;
  checks?: Record<string, HealthCheck>;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

async function probe(
  fetchFn: FetchFn,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<HealthCheck> {
  const t0 = Date.now();
  try {
    const r = await fetchFn(url, {
      ...init,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: r.ok, status: r.status, ms: Date.now() - t0 };
  } catch (e) {
    const name = (e as { name?: string })?.name;
    return {
      ok: false,
      status: null,
      ms: Date.now() - t0,
      error: name === "TimeoutError" ? "timeout" : "unreachable",
    };
  }
}

// Tope de cada chequeo de Supabase (OPS-31). El monitor de uptime corta a los
// 30 s: con 10 s por chequeo (Auth y base corren en paralelo) la respuesta
// llega siempre antes, y si Supabase no contesta a tiempo el chequeo da
// `timeout` (ok: false) y la ruta responde 503 en vez de colgarse.
export const DEEP_CHECK_TIMEOUT_MS = 10_000;

export async function deepChecks(opts: {
  fetchFn: FetchFn;
  supabaseUrl: string | undefined;
  anonKey: string | undefined;
  timeoutMs?: number;
}): Promise<{ supabase_auth: HealthCheck; supabase_db: HealthCheck }> {
  const {
    fetchFn,
    supabaseUrl,
    anonKey,
    timeoutMs = DEEP_CHECK_TIMEOUT_MS,
  } = opts;
  if (!supabaseUrl || !anonKey) {
    const missing: HealthCheck = {
      ok: false,
      status: null,
      ms: 0,
      error: "not_configured",
    };
    return { supabase_auth: missing, supabase_db: missing };
  }
  const base = supabaseUrl.replace(/\/+$/, "");
  const headers = { apikey: anonKey, Authorization: `Bearer ${anonKey}` };
  const [auth, db] = await Promise.all([
    probe(fetchFn, `${base}/auth/v1/health`, { headers }, timeoutMs),
    // Lectura anónima de una tabla pública: con RLS devuelve [] y 200 si la base
    // responde. Prueba la cadena PostgREST → Postgres sin datos de nadie.
    probe(
      fetchFn,
      `${base}/rest/v1/plans?select=key&limit=1`,
      { headers },
      timeoutMs,
    ),
  ]);
  return { supabase_auth: auth, supabase_db: db };
}

export function baseReport(
  env: Record<string, string | undefined>,
  now = new Date(),
  version = APP_VERSION,
): HealthReport {
  return {
    status: "ok",
    service: "ninja-soft-pos",
    version,
    env: env.VERCEL_ENV ?? env.NODE_ENV ?? "unknown",
    commit: env.VERCEL_GIT_COMMIT_SHA
      ? env.VERCEL_GIT_COMMIT_SHA.slice(0, 7)
      : null,
    time: now.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Bloque `ops` (OPS-32 · ADR-220): salud de crons y colas. Sólo con
// ?deep=1&ops=1 y el header x-health-token igual a HEALTH_OPS_TOKEN (env
// server-only). Sin la env, el bloque nunca se activa. Llama a la RPC
// ops_health_summary() con el service role desde el server: sólo conteos.
// ---------------------------------------------------------------------------

export const OPS_KEYS = [
  "crons_failed_1h",
  "crons_stale",
  "arca_dead_letter",
  "webhook_errors_1h",
  "offline_pending_24h",
] as const;
export type OpsKey = (typeof OPS_KEYS)[number];
export type OpsCounts = Record<OpsKey, number | null> & {
  crons_runs_1h: number | null;
};

/** Umbrales: con un valor >= umbral el bloque (y el health) da `degraded`. */
export const OPS_THRESHOLDS: Record<OpsKey, number> = {
  crons_failed_1h: 3,
  crons_stale: 1,
  arca_dead_letter: 1,
  webhook_errors_1h: 5,
  offline_pending_24h: 1,
};

export interface OpsCheck extends HealthCheck {
  counts?: OpsCounts;
  breaches: OpsKey[];
}

/** Largo mínimo de HEALTH_OPS_TOKEN: uno más corto deja el bloque apagado. */
export const OPS_TOKEN_MIN_LENGTH = 32;

/** Compara el header con la env en tiempo constante. Sin env o env corta → false. */
export function opsAuthorized(
  header: string | null | undefined,
  expected: string | undefined,
): boolean {
  if (!expected || expected.length < OPS_TOKEN_MIN_LENGTH || !header)
    return false;
  // Sin node:crypto (este módulo también lo importan páginas): XOR de todos
  // los bytes sobre el largo del esperado, sin cortar en el primer distinto.
  const a = new TextEncoder().encode(header);
  const b = new TextEncoder().encode(expected);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function opsBreaches(
  counts: Partial<Record<OpsKey, number | null>>,
  thresholds = OPS_THRESHOLDS,
): OpsKey[] {
  return OPS_KEYS.filter(
    (k) =>
      typeof counts[k] === "number" && (counts[k] as number) >= thresholds[k],
  );
}

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export async function opsCheck(opts: {
  fetchFn: FetchFn;
  supabaseUrl: string | undefined;
  serviceKey: string | undefined;
  timeoutMs?: number;
  thresholds?: Record<OpsKey, number>;
}): Promise<OpsCheck> {
  const {
    fetchFn,
    supabaseUrl,
    serviceKey,
    timeoutMs = 5_000,
    thresholds = OPS_THRESHOLDS,
  } = opts;
  if (!supabaseUrl || !serviceKey)
    return {
      ok: false,
      status: null,
      ms: 0,
      error: "not_configured",
      breaches: [],
    };
  const t0 = Date.now();
  try {
    const r = await fetchFn(
      `${supabaseUrl.replace(/\/+$/, "")}/rest/v1/rpc/ops_health_summary`,
      {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
        },
        body: "{}",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    const ms = Date.now() - t0;
    if (!r.ok)
      return {
        ok: false,
        status: r.status,
        ms,
        error: "rpc_failed",
        breaches: [],
      };
    const raw = ((await r.json()) ?? {}) as Record<string, unknown>;
    const counts = {
      ...(Object.fromEntries(OPS_KEYS.map((k) => [k, num(raw[k])])) as Record<
        OpsKey,
        number | null
      >),
      crons_runs_1h: num(raw.crons_runs_1h),
    };
    const breaches = opsBreaches(counts, thresholds);
    return {
      ok: breaches.length === 0,
      status: r.status,
      ms,
      counts,
      breaches,
    };
  } catch (e) {
    const name = (e as { name?: string })?.name;
    return {
      ok: false,
      status: null,
      ms: Date.now() - t0,
      error: name === "TimeoutError" ? "timeout" : "unreachable",
      breaches: [],
    };
  }
}
