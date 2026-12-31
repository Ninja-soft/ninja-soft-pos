// Monitor fiscal (FIS-010 · ADR-283): semáforo de la numeración por serie,
// formato de las métricas de 24 h y reproceso en lote de dead-letter. PURO
// (sin React ni red): lo usa components/arca/ArcaMonitor.tsx.

/** Tope del reproceso en lote por vez (decisión por defecto de FIS-010). */
export const BATCH_RETRY_MAX = 50;

/** Un chequeo "ok" más viejo que esto ya no se muestra en verde. */
export const SERIES_STALE_MS = 24 * 3600_000;

export type SeriesTone = "success" | "warning" | "danger";

export interface SeriesLight {
  tone: SeriesTone;
  label: string;
  hint: string;
}

export interface SeriesLike {
  status: "ok" | "drift_ahead" | "drift_behind" | "error";
  local_last: number | null;
  arca_last: number | null;
  message: string | null;
  checked_at: string;
}

/**
 * Verde: coincide con ARCA y se chequeó en las últimas 24 h.
 * Ámbar: no se pudo chequear, o el último chequeo es viejo.
 * Rojo: la numeración no coincide con ARCA (en cualquier sentido).
 */
export function seriesLight(c: SeriesLike, now: number = Date.now()): SeriesLight {
  if (c.status === "drift_ahead") {
    return {
      tone: "danger",
      label: "ARCA tiene más",
      hint: `ARCA tiene autorizado hasta el N° ${c.arca_last ?? "?"} y NinjaSoft hasta el N° ${c.local_last ?? 0}. Puede que se esté facturando con este punto de venta desde otro sistema o desde la web de ARCA. La próxima factura sigue la numeración de ARCA.`,
    };
  }
  if (c.status === "drift_behind") {
    return {
      tone: "danger",
      label: "ARCA tiene menos",
      hint: `NinjaSoft tiene hasta el N° ${c.local_last ?? 0} y ARCA informa hasta el N° ${c.arca_last ?? "?"}. Escribinos a soporte para revisarlo.`,
    };
  }
  if (c.status === "error") {
    return {
      tone: "warning",
      label: "Sin chequear",
      hint: c.message ? `No pudimos consultar a ARCA: ${c.message}` : "No pudimos consultar a ARCA. Se vuelve a intentar sola.",
    };
  }
  const age = now - new Date(c.checked_at).getTime();
  if (!Number.isFinite(age) || age > SERIES_STALE_MS) {
    return { tone: "warning", label: "Chequeo viejo", hint: "Coincidía con ARCA en el último chequeo, pero hace más de un día." };
  }
  return { tone: "success", label: "Al día", hint: `Coincide con ARCA (N° ${c.local_last ?? 0}).` };
}

/** "850 ms", "1,2 s", null → null. */
export function formatLatency(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms)) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  return `${(s < 10 ? s.toFixed(1) : String(Math.round(s))).replace(".", ",")} s`;
}

/** Aprobados sobre resueltos (aprobados + rechazados), 0-100; null sin datos. */
export function approvalRate(approved: number, rejected: number): number | null {
  const total = approved + rejected;
  if (total <= 0) return null;
  return Math.round((approved / total) * 100);
}

export interface BatchRetryResult {
  /** Volvieron a la cola. */
  queued: number;
  /** Siguen frenados por un dato faltante (requiere_accion con blocker). */
  blocked: number;
  /** La RPC falló (otro estado, permisos, red). */
  failed: number;
  /** Ids que no se intentaron por pasar el tope. */
  skipped: string[];
}

/**
 * Reprocesa de a uno, en orden, hasta BATCH_RETRY_MAX (los demás se informan
 * en `skipped`). Un fallo no corta el lote.
 */
export async function retryBatch(
  ids: string[],
  retry: (id: string) => Promise<{ status: string }>,
): Promise<BatchRetryResult> {
  const unique = [...new Set(ids)];
  const take = unique.slice(0, BATCH_RETRY_MAX);
  const out: BatchRetryResult = { queued: 0, blocked: 0, failed: 0, skipped: unique.slice(BATCH_RETRY_MAX) };
  for (const id of take) {
    try {
      const r = await retry(id);
      if (r.status === "pendiente") out.queued += 1;
      else out.blocked += 1;
    } catch {
      out.failed += 1;
    }
  }
  return out;
}

/** Puntos de venta para el filtro: los de sucursales y cajas más los de las series, sin repetir. */
export function posOptions(
  stores: { id: string; afip_pos_number: number | null; registers: { afip_pos_number: number | null }[] }[],
  series: { pto_vta: number }[],
  storeId: string | null = null,
): number[] {
  const set = new Set<number>();
  for (const s of stores) {
    if (storeId && s.id !== storeId) continue;
    if (s.afip_pos_number) set.add(s.afip_pos_number);
    for (const r of s.registers) if (r.afip_pos_number) set.add(r.afip_pos_number);
  }
  if (!storeId) for (const x of series) set.add(x.pto_vta);
  return [...set].sort((a, b) => a - b);
}
