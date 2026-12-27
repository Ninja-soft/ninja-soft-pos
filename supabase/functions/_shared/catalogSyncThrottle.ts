// =============================================================================
// Freno de la sync del catálogo (OPS-57 · ADR-201). Lógica pura, sin imports:
// la usan la Edge `catalog_sync` (Deno) y los tests (Vitest).
//
// Incidente 2026-12-26: una lectura completa agotó el Disk IO budget de la
// base. Además de no reescribir lo que no cambió (migración
// 20270131200000_ops57_catalog_sync_throttle), la Edge:
//   * guarda en lotes chicos (batch_rows filas = productos + ofertas),
//   * espera batch_pause_ms entre lotes,
//   * corta la tanda al llegar a max_rows_per_invocation filas escritas,
//   * auto-pausa la corrida si un lote tarda más de slow_batch_seconds o da
//     timeout / 503 (freno por salud; la reanuda el staff),
//   * no avanza una COMPLETA automática fuera de la ventana horaria.
// La configuración vive en catalog_sync_config (fila única); sin la migración
// aplicada se usan los valores por defecto y no se aplica la ventana.
// =============================================================================

export interface ThrottleConfig {
  /** Filas por llamada al upsert (cada producto cuenta 1 + sus ofertas). */
  batchRows: number;
  /** Pausa entre lotes, en ms. */
  pauseMs: number;
  /** Tope de filas escritas de verdad por invocación. */
  maxRowsPerInvocation: number;
  /** Un lote más lento que esto auto-pausa la corrida. */
  slowBatchMs: number;
  /** Ventana horaria (hora Argentina) de las completas automáticas. */
  window: { enabled: boolean; start: number; end: number };
  /** ¿La base tiene la migración de OPS-57 (pause_reason y config)? */
  migrated: boolean;
}

export const THROTTLE_DEFAULTS: ThrottleConfig = {
  batchRows: 500,
  pauseMs: 2000,
  maxRowsPerInvocation: 10_000,
  slowBatchMs: 20_000,
  window: { enabled: true, start: 2, end: 7 },
  migrated: false,
};

/** Productos por lote como máximo (statement_timeout de PostgREST, ADR-118). */
export const MAX_BATCH_ITEMS = 50;

/** Margen antes de que venza el lease: no se arranca otro lote (evita dos escritores). */
export const LEASE_MARGIN_MS = 30_000;

const num = (v: unknown, def: number, lo: number, hi: number): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(Math.round(n), lo), hi);
};

/** Configuración desde la fila de catalog_sync_config (con rangos de la migración). */
export function throttleConfig(row: Record<string, unknown> | null | undefined): ThrottleConfig {
  const r = row ?? {};
  const migrated = "batch_rows" in r && "full_window_enabled" in r;
  const d = THROTTLE_DEFAULTS;
  return {
    batchRows: num(r.batch_rows, d.batchRows, 50, 5000),
    pauseMs: num(r.batch_pause_ms, d.pauseMs, 0, 30_000),
    maxRowsPerInvocation: num(r.max_rows_per_invocation, d.maxRowsPerInvocation, 500, 500_000),
    slowBatchMs: num(r.slow_batch_seconds, d.slowBatchMs / 1000, 5, 120) * 1000,
    window: {
      // Sin la migración no hay cómo anotar la pausa por ventana: no se aplica.
      enabled: migrated ? r.full_window_enabled !== false : false,
      start: num(r.full_window_start, d.window.start, 0, 23),
      end: num(r.full_window_end, d.window.end, 0, 23),
    },
    migrated,
  };
}

/** Peso de un producto en el lote: la fila del producto + una por oferta. */
export function rowWeight(row: { ofertas?: readonly unknown[] | null }): number {
  return 1 + (Array.isArray(row.ofertas) ? row.ofertas.length : 0);
}

/**
 * Arma los lotes del upsert: hasta `maxRows` filas (producto + ofertas) y
 * `maxItems` productos por lote. Un producto con más ofertas que `maxRows`
 * va solo en su lote (no se parte: el upsert es por producto).
 */
export function chunkByRows<T extends { ofertas?: readonly unknown[] | null }>(
  rows: readonly T[],
  maxRows: number,
  maxItems = MAX_BATCH_ITEMS,
): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let weight = 0;
  for (const row of rows) {
    const w = rowWeight(row);
    if (cur.length > 0 && (weight + w > maxRows || cur.length >= maxItems)) {
      out.push(cur);
      cur = [];
      weight = 0;
    }
    cur.push(row);
    weight += w;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/** Hora (0–23) en Argentina. */
export function argentinaHour(at: Date): number {
  const h = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "numeric",
    hourCycle: "h23",
  }).format(at);
  return Number(h) % 24;
}

/**
 * ¿La hora cae en la ventana? Inicio inclusive, fin exclusivo; si el fin es
 * menor que el inicio cruza la medianoche (22→6); igual = todo el día.
 * Espejo de catalog_sync_tick() (migración OPS-57).
 */
export function inWindow(hour: number, start: number, end: number): boolean {
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export interface WindowRun {
  trigger?: string | null;
  force_full?: boolean | null;
  feed?: { full?: boolean } | null;
  pause_reason?: string | null;
}

/**
 * ¿Esta corrida tiene que esperar la ventana? Sólo las COMPLETAS automáticas
 * (trigger cron); las manuales del staff y las que el staff reanudó a mano
 * corren siempre.
 */
export function waitsForWindow(run: WindowRun, cfg: ThrottleConfig, at: Date): boolean {
  if (!cfg.window.enabled) return false;
  if (run.trigger !== "cron") return false;
  if (run.pause_reason === "staff_resume") return false;
  const full = run.feed?.full ?? run.force_full ?? false;
  if (!full) return false;
  return !inWindow(argentinaHour(at), cfg.window.start, cfg.window.end);
}

/** Errores que indican una base saturada (no un error de datos). */
export function isOverloadError(message: string | null | undefined): boolean {
  return /statement timeout|canceling statement|timed? ?out|\b50[234]\b|service unavailable|bad gateway|gateway timeout|too many connections|remaining connection slots|connection (refused|reset|terminated)|ECONNRESET|fetch failed|upstream/i.test(
    message ?? "",
  );
}

export type HealthVerdict = { pause: false } | { pause: true; reason: string };

/** Freno por salud: un lote lento o un error de sobrecarga pausan la corrida. */
export function batchHealth(sample: { ms: number; error?: string | null }, cfg: ThrottleConfig): HealthVerdict {
  if (sample.error && isOverloadError(sample.error)) {
    return { pause: true, reason: `la base respondió con sobrecarga (${sample.error.slice(0, 200)})` };
  }
  if (sample.ms > cfg.slowBatchMs) {
    return {
      pause: true,
      reason: `un lote tardó ${Math.round(sample.ms / 1000)} s (umbral ${Math.round(cfg.slowBatchMs / 1000)} s)`,
    };
  }
  return { pause: false };
}

/** Texto que queda en catalog_sync_runs.last_error al auto-pausar. */
export function healthPauseMessage(reason: string): string {
  return `Pausa automática por salud de la base (OPS-57): ${reason}. Revisá Disk IO en el dashboard de Supabase y reanudá desde el panel.`.slice(
    0,
    500,
  );
}

/**
 * Filas escritas de verdad por un lote. La RPC nueva devuelve
 * filas_escritas; con la vieja se estima con lo nuevo + lo cambiado.
 */
export function writtenRows(r: {
  filas_escritas?: number | null;
  nuevos?: number;
  actualizados?: number;
  ofertas_nuevas?: number;
  ofertas_actualizadas?: number;
} | null | undefined): number {
  if (!r) return 0;
  if (typeof r.filas_escritas === "number" && Number.isFinite(r.filas_escritas)) return r.filas_escritas;
  return (r.nuevos ?? 0) + (r.actualizados ?? 0) + (r.ofertas_nuevas ?? 0) + (r.ofertas_actualizadas ?? 0);
}

/**
 * Ofertas por lote del cierre (catalog_sync_close_store_batch). En una
 * completa cada lote puede marcar como faltantes todas las que lee: se acota
 * con el mismo freno (10 lotes del upsert), entre 1.000 y 20.000.
 */
export function closeBatchLimit(cfg: ThrottleConfig, max = 20_000): number {
  return Math.min(Math.max(cfg.batchRows * 10, 1000), max);
}

/** ¿Queda lease para otro lote? (si no, se corta aunque sea a mitad de página). */
export function leaseSafe(startedMs: number, nowMs: number, leaseSeconds: number, marginMs = LEASE_MARGIN_MS): boolean {
  return nowMs - startedMs < leaseSeconds * 1000 - marginMs;
}
