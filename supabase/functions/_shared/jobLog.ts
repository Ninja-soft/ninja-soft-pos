// =============================================================================
// _shared/jobLog.ts: resultado de las corridas de cron de las Edge (OPS-38 ·
// ADR-268).
//
// pg_cron sólo sabe que el pedido quedó en la cola de pg_net (OPS-37); lo que
// la Edge contesta ({"processed":0,"sent":0,"failed":0,...}) se perdía.
// withJobLog(name, handler) envuelve el handler de Deno.serve:
//   * sólo mira los pedidos del cron (POST con header X-Cron-Secret): el resto
//     (panel, staff, usuarios de las Edge mixtas) pasa directo al handler, sin
//     medir ni registrar nada;
//   * mide la duración y, si la respuesta es JSON, toma `processed` y `failed`
//     (número, o largo si es una lista) de un CLON de la respuesta: el body que
//     recibe el llamador no se toca;
//   * escribe UNA línea JSON en el log ({"evt":"job_run",...});
//   * guarda una fila en ops_job_runs (RPC ops_job_run_record, service_role);
//   * si el handler lanza, responde >= 400 (salvo 409/429), o informa failed > 0, llama
//     a ops_incident_upsert (source 'edge', key 'job:<name>'): high si es error,
//     medium si son fallos parciales. ops_job_run_record resuelve ese
//     incidente con la siguiente corrida ok.
//   * OPS-68: un 403 { error: "forbidden" } a un pedido del cron NO es una
//     corrida de este job: el X-Cron-Secret no es el de esta base (el cron
//     propio lee el token de la misma fila que valida la Edge, y si esa fila no
//     tiene token cronAuth responde 503, que sí cuenta). En prod son las bases
//     de CI / dev que aplican las migraciones viejas con la URL de prod fija y
//     disparan pending-charges-sync mientras `supabase start` corre. Sin fila
//     ni incidente: sólo una línea {"evt":"job_auth_rejected",...} en el log.
// Nunca cambia la respuesta: el registro corre en segundo plano
// (EdgeRuntime.waitUntil cuando existe) y cualquier error del registro se
// traga. Una excepción del handler se vuelve a lanzar igual que antes (Deno
// responde 500 como siempre). No se registran secretos ni bodies: sólo el
// nombre del job, números, el status HTTP y un código de error recortado.
// Sin dependencias de Deno: se testea con Vitest (tests/unit/jobLog.test.ts).
// =============================================================================

import { errorText } from "./webhookLog.ts";

export type JobStatus = "ok" | "failed" | "error";

/** Nombre del job (el jobname de pg_cron) o una función que lo elige por pedido (null = no registrar). */
export type JobNameResolver = string | ((req: Request) => string | null | Promise<string | null>);

export interface JobRun {
  job_name: string;
  started_at: string;
  duration_ms: number;
  status: JobStatus;
  http_status: number | null;
  processed: number | null;
  failed: number | null;
  error: string | null;
}

const ERROR_MAX = 300;
const NAME_MAX = 80;

function count(v: unknown): number | null {
  if (Array.isArray(v)) return v.length;
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.min(Math.round(v), 2_147_483_647);
  return null;
}

/** processed / failed / error de un body JSON (cualquier otra cosa queda en null). */
export function extractCounts(body: unknown): { processed: number | null; failed: number | null; error: string | null } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { processed: null, failed: null, error: null };
  const b = body as Record<string, unknown>;
  // Sólo el código de error (string corto), nunca `detail` ni el resto del body.
  const error = typeof b.error === "string" ? b.error : null;
  let processed = count(b.processed);
  let failed = count(b.failed);
  // Algunas Edge (ml_worker) anidan el resultado en `result`.
  const r = b.result;
  if (r && typeof r === "object" && !Array.isArray(r)) {
    const rr = r as Record<string, unknown>;
    if (processed == null) processed = count(rr.processed);
    if (failed == null) failed = count(rr.failed);
  }
  return { processed, failed, error };
}

export function resolveJobStatus(input: { httpStatus: number | null; failed: number | null; error: unknown }): JobStatus {
  const { httpStatus, failed, error } = input;
  if (error != null && httpStatus == null) return "error";
  // 409 / 429 = "ya hay otra corrida" o "esperá": el cron no falló.
  if (httpStatus == null || (httpStatus >= 400 && httpStatus !== 409 && httpStatus !== 429)) return "error";
  if (failed != null && failed > 0) return "failed";
  return "ok";
}

export function buildJobRun(input: {
  name: string;
  startedAt: Date;
  durationMs: number;
  httpStatus: number | null;
  processed: number | null;
  failed: number | null;
  error: unknown;
}): JobRun {
  const status = resolveJobStatus({ httpStatus: input.httpStatus, failed: input.failed, error: input.error });
  let err = errorText(input.error);
  if (!err && status === "error") err = input.httpStatus == null ? "exception" : `http_${input.httpStatus}`;
  if (err && err.length > ERROR_MAX) err = err.slice(0, ERROR_MAX - 1) + "…";
  return {
    job_name: input.name.slice(0, NAME_MAX),
    started_at: input.startedAt.toISOString(),
    duration_ms: Math.max(0, Math.round(input.durationMs)),
    status,
    http_status: input.httpStatus,
    processed: input.processed,
    failed: input.failed,
    error: err,
  };
}

/** Pedido del cron interno: POST con X-Cron-Secret (no se lee el valor). */
export function isCronRequest(req: Request): boolean {
  return req.method.toUpperCase() === "POST" && (req.headers.get("X-Cron-Secret") ?? "") !== "";
}

/**
 * `mode` del body JSON de un pedido del cron, leído de un clon (el handler
 * recibe el pedido intacto). null si no hay o no es JSON.
 */
export async function cronMode(req: Request): Promise<string | null> {
  try {
    const b = (await req.clone().json()) as { mode?: unknown } | null;
    return b && typeof b.mode === "string" ? b.mode : null;
  } catch {
    return null;
  }
}

/**
 * OPS-68: respuesta de un llamador que no es el cron de esta base (secreto que
 * no coincide). No se registra como corrida ni abre incidente.
 */
export function isForeignCronRejection(httpStatus: number | null, error: string | null): boolean {
  return httpStatus === 403 && error === "forbidden";
}

async function rpc(fn: string, args: Record<string, unknown>, job: string): Promise<void> {
  try {
    const env = (globalThis as { Deno?: { env: { get(k: string): string | undefined } } }).Deno?.env;
    const url = env?.get("SUPABASE_URL");
    const key = env?.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) return;
    const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) console.warn(JSON.stringify({ evt: "job_log_failed", rpc: fn, status: res.status, job }));
  } catch (e) {
    try {
      console.warn(JSON.stringify({ evt: "job_log_failed", rpc: fn, job, error: errorText(e) }));
    } catch {
      // nada
    }
  }
}

/** Log + fila + incidente. Nunca lanza. */
export async function recordJobRun(run: JobRun): Promise<void> {
  try {
    console.log(JSON.stringify({ evt: "job_run", ...run }));
  } catch {
    // nada
  }
  if (run.status !== "ok") {
    await rpc(
      "ops_incident_upsert",
      {
        p_source: "edge",
        p_key: `job:${run.job_name}`,
        p_severity: run.status === "error" ? "high" : "medium",
        p_sample:
          run.status === "error"
            ? `${run.job_name}: ${run.error ?? "error"}`
            : `${run.job_name}: ${run.failed} fallido(s) de ${run.processed ?? "?"}`,
        p_count: 1,
      },
      run.job_name,
    );
  }
  await rpc(
    "ops_job_run_record",
    {
      p_job_name: run.job_name,
      p_started_at: run.started_at,
      p_duration_ms: run.duration_ms,
      p_status: run.status,
      p_http_status: run.http_status,
      p_processed: run.processed,
      p_failed: run.failed,
      p_error: run.error,
    },
    run.job_name,
  );
}

function background(p: Promise<void>): void {
  const rt = (globalThis as { EdgeRuntime?: { waitUntil?(p: Promise<unknown>): void } }).EdgeRuntime;
  if (rt?.waitUntil) {
    try {
      rt.waitUntil(p);
      return;
    } catch {
      // cae al fire-and-forget
    }
  }
  p.catch(() => {});
}

function isJson(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
}

export function withJobLog(
  name: JobNameResolver,
  handler: (req: Request) => Response | Promise<Response>,
): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    let job: string | null = null;
    try {
      if (isCronRequest(req)) job = typeof name === "string" ? name : await name(req);
    } catch {
      job = null;
    }
    if (!job) return await handler(req);

    const startedAt = new Date();
    const t0 = performance.now();
    const jobName = job;
    const record = (httpStatus: number | null, err: unknown, clone: Response | null) => {
      const durationMs = performance.now() - t0;
      const write = async () => {
        let counts = { processed: null as number | null, failed: null as number | null, error: null as string | null };
        if (clone) {
          try {
            counts = extractCounts(await clone.json());
          } catch {
            // body no JSON: sin números
          }
        }
        if (err == null && isForeignCronRejection(httpStatus, counts.error)) {
          try {
            console.warn(
              JSON.stringify({
                evt: "job_auth_rejected",
                job_name: jobName,
                http_status: httpStatus,
                duration_ms: Math.max(0, Math.round(durationMs)),
              }),
            );
          } catch {
            // nada
          }
          return;
        }
        const run = buildJobRun({
          name: jobName,
          startedAt,
          durationMs,
          httpStatus,
          processed: counts.processed,
          failed: counts.failed,
          error: err ?? (httpStatus != null && (httpStatus >= 400 || (counts.failed ?? 0) > 0) ? counts.error : null),
        });
        await recordJobRun(run);
      };
      try {
        background(write().catch(() => {}));
      } catch {
        // el registro nunca rompe la Edge
      }
    };

    let res: Response;
    try {
      res = await handler(req);
    } catch (e) {
      record(null, e, null);
      throw e;
    }
    let clone: Response | null = null;
    try {
      if (isJson(res) && res.body) clone = res.clone();
    } catch {
      clone = null;
    }
    record(res.status, null, clone);
    return res;
  };
}
