// =============================================================================
// Panel interno de crons (OPS-37 · ADR-265). Normaliza las filas de
// internal_cron_status() y calcula el estado de cada job:
//   * rojo   → falló en la última hora, o está trabado (la última corrida es
//              más vieja que 2× su intervalo);
//   * ámbar  → fallos en las últimas 24 h;
//   * verde  → sin fallos recientes;
//   * pausado → active = false (sin otros avisos).
// El intervalo sale de cronIntervalMs(): el hueco MÁS LARGO entre dos
// corridas en una semana, así "cada 5 min de 05 a 08 UTC" cuenta como ~20 h y
// no como 5 min. Si el schedule no es simple (día del mes o mes fijos,
// nombres), devuelve null y no hay aviso de trabado.
// =============================================================================

export type CronKind = "http" | "sql";

export interface CronJobStatus {
  jobid: number;
  jobname: string;
  schedule: string;
  active: boolean;
  kind: CronKind;
  lastStart: string | null;
  lastEnd: string | null;
  lastStatus: string | null;
  lastMessage: string | null;
  failures1h: number;
  failures24h: number;
  failures7d: number;
  runs7d: number;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};

export function parseCronStatus(data: unknown): CronJobStatus[] {
  if (!Array.isArray(data)) return [];
  return data.map((raw) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    return {
      jobid: num(r.jobid),
      jobname: str(r.jobname) ?? `job ${num(r.jobid)}`,
      schedule: str(r.schedule) ?? "",
      active: r.active !== false,
      kind: r.kind === "http" ? "http" : "sql",
      lastStart: str(r.last_start),
      lastEnd: str(r.last_end),
      lastStatus: str(r.last_status),
      lastMessage: str(r.last_message),
      failures1h: num(r.failures_1h),
      failures24h: num(r.failures_24h),
      failures7d: num(r.failures_7d),
      runs7d: num(r.runs_7d),
    };
  });
}

// ── Intervalo de un schedule ────────────────────────────────────────────────

const MINUTE = 60_000;
const WEEK_MIN = 7 * 24 * 60;

/** Valores de un campo cron (`*`, `n`, `a-b`, `* /n`, `a-b/n`, `a/n`, listas). null si no se entiende. */
export function cronField(field: string, min: number, max: number): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    const [, range, stepRaw] = m;
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) return null;
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range!.includes("-")) {
      const [a, b] = range!.split("-").map(Number) as [number, number];
      lo = a;
      hi = b;
    } else {
      lo = Number(range);
      // "a/n" = desde a hasta el máximo; "a" solo = ese valor.
      hi = stepRaw === undefined ? lo : max;
    }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out.size > 0 ? [...out].sort((a, b) => a - b) : null;
}

const MACROS: Record<string, number> = {
  "@hourly": 60 * MINUTE,
  "@daily": 24 * 60 * MINUTE,
  "@midnight": 24 * 60 * MINUTE,
  "@weekly": WEEK_MIN * MINUTE,
};

/**
 * Hueco máximo (ms) entre dos corridas de un schedule de pg_cron, o null si
 * no es un schedule simple. Acepta "N seconds", @hourly/@daily/@weekly y cron
 * de 5 campos con día del mes y mes en `*` (el día de la semana sí puede venir).
 */
export function cronIntervalMs(schedule: string): number | null {
  const s = schedule.trim().toLowerCase();
  if (!s) return null;
  const sec = /^(\d+)\s*seconds?$/.exec(s);
  if (sec) {
    const n = Number(sec[1]);
    return n >= 1 && n <= 59 ? n * 1000 : null;
  }
  if (s in MACROS) return MACROS[s]!;
  const parts = s.split(/\s+/);
  if (parts.length !== 5) return null;
  const [mi, ho, dom, mon, dw] = parts as [string, string, string, string, string];
  if (dom !== "*" || mon !== "*") return null;
  const minutes = cronField(mi, 0, 59);
  const hours = cronField(ho, 0, 23);
  const dowRaw = cronField(dw, 0, 7);
  if (!minutes || !hours || !dowRaw) return null;
  const dows = [...new Set(dowRaw.map((d) => d % 7))].sort((a, b) => a - b);

  const fires: number[] = [];
  for (const d of dows) for (const h of hours) for (const m of minutes) fires.push(d * 1440 + h * 60 + m);
  if (fires.length === 0) return null;
  // El hueco del cierre de la semana (de la última a la primera) también cuenta.
  let maxGap = fires[0]! + WEEK_MIN - fires[fires.length - 1]!;
  for (let i = 1; i < fires.length; i++) maxGap = Math.max(maxGap, fires[i]! - fires[i - 1]!);
  return maxGap * MINUTE;
}

// ── Estado de un job ────────────────────────────────────────────────────────

export type CronHealthLevel = "danger" | "warning" | "ok" | "paused";

export interface CronHealth {
  level: CronHealthLevel;
  /** La última corrida es más vieja que 2× el intervalo (o no hubo en 7 días). */
  stale: boolean;
  intervalMs: number | null;
}

/** Margen sobre 2× el intervalo: pg_cron arranca al minuto y los datos pueden tener unos segundos. */
const STALE_SLACK_MS = MINUTE;
/** Ventana de corridas que trae la RPC. */
export const CRON_WINDOW_MS = 7 * 24 * 60 * MINUTE;

export function cronHealth(job: CronJobStatus, nowMs: number): CronHealth {
  const intervalMs = cronIntervalMs(job.schedule);
  if (!job.active) return { level: "paused", stale: false, intervalMs };
  let stale = false;
  if (intervalMs !== null) {
    const limit = 2 * intervalMs + STALE_SLACK_MS;
    if (job.lastStart) {
      const t = Date.parse(job.lastStart);
      stale = Number.isFinite(t) && nowMs - t > limit;
    } else {
      // Sin corridas en la ventana de 7 días: sólo es "trabado" si debería haber corrido.
      stale = limit < CRON_WINDOW_MS;
    }
  }
  const level: CronHealthLevel =
    job.failures1h > 0 || stale ? "danger" : job.failures24h > 0 ? "warning" : "ok";
  return { level, stale, intervalMs };
}

/** "5 min", "1 h", "30 s", "2 d" (duración corta, para el hueco máximo). */
export function formatInterval(ms: number | null): string | null {
  if (ms === null) return null;
  if (ms < MINUTE) return `${Math.round(ms / 1000)} s`;
  if (ms < 60 * MINUTE) return `${Math.round(ms / MINUTE)} min`;
  if (ms < 24 * 60 * MINUTE) {
    const h = ms / (60 * MINUTE);
    return `${Number.isInteger(h) ? h : h.toFixed(1).replace(".", ",")} h`;
  }
  const d = ms / (24 * 60 * MINUTE);
  return `${Number.isInteger(d) ? d : d.toFixed(1).replace(".", ",")} d`;
}

// ── Resultado de la Edge (OPS-38 · ADR-268) ─────────────────────────────────
// internal_job_runs_last(): lo que contestó la Edge en la última corrida del
// cron (withJobLog). El jobname de pg_cron es la clave.

export type JobRunStatus = "ok" | "failed" | "error";

export interface JobRunLast {
  jobName: string;
  startedAt: string | null;
  durationMs: number;
  status: JobRunStatus;
  httpStatus: number | null;
  processed: number | null;
  failed: number | null;
  error: string | null;
  errors24h: number;
  runs24h: number;
}

const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

export function parseJobRuns(data: unknown): Map<string, JobRunLast> {
  const out = new Map<string, JobRunLast>();
  if (!Array.isArray(data)) return out;
  for (const raw of data) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const jobName = str(r.job_name);
    if (!jobName) continue;
    out.set(jobName, {
      jobName,
      startedAt: str(r.started_at),
      durationMs: num(r.duration_ms),
      status: r.status === "error" ? "error" : r.status === "failed" ? "failed" : "ok",
      httpStatus: numOrNull(r.http_status),
      processed: numOrNull(r.processed),
      failed: numOrNull(r.failed),
      error: str(r.error),
      errors24h: num(r.errors_24h),
      runs24h: num(r.runs_24h),
    });
  }
  return out;
}
