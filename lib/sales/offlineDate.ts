// PRD-70 (ADR-261): qué fecha manda en una venta hecha sin conexión.
//
// Regla única: TODOS los reportes (ventas por día, por hora, caja, Z,
// productividad, gastronomía, comparación de sucursales y el listado de
// ventas) usan la fecha de REGISTRO de la venta (sales.created_at, el momento
// en que se sincronizó) y su turno (sales.cash_shift_id). La plata de una
// venta offline entra en la caja donde se registra: así el Z, la caja y las
// ventas del día cuadran entre sí. sales.offline_sold_at (la hora real) es
// informativa: se muestra en la venta y avisa en los reportes. La fecha
// fiscal del comprobante (FIS-001) sigue su propia regla y no se toca acá.
//
// Puro (sin React ni Supabase) para testear suelto.

import { absoluteDateTime } from "@/lib/sales/salesList";

/** Día calendario de Argentina (YYYY-MM-DD), UTC-3 sin horario de verano. */
function arDay(ms: number): string {
  return new Date(ms - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

export interface OfflineDatedSale {
  created_at: string;
  offline_sold_at?: string | null;
}

export interface OfflineSaleDates {
  /** Hora real de la venta (offline_sold_at). */
  soldAt: string;
  /** Hora en que se sincronizó y registró (created_at): la que usan los reportes. */
  syncedAt: string;
  /** Se vendió un día (de Argentina) y se registró otro. */
  otherDay: boolean;
  /** "Venta offline del 13/10/2026 14:05 · sincronizada el 13/10/2026 14:30". */
  label: string;
  /** Explicación corta para el title / ayuda. */
  hint: string;
}

/** Fechas de una venta offline sincronizada; null si la venta fue online. */
export function offlineSaleDates(s: OfflineDatedSale): OfflineSaleDates | null {
  if (!s.offline_sold_at) return null;
  const sold = Date.parse(s.offline_sold_at);
  const synced = Date.parse(s.created_at);
  if (Number.isNaN(sold) || Number.isNaN(synced)) return null;
  return {
    soldAt: s.offline_sold_at,
    syncedAt: s.created_at,
    otherDay: arDay(sold) !== arDay(synced),
    label: `Venta offline del ${absoluteDateTime(s.offline_sold_at)} · sincronizada el ${absoluteDateTime(s.created_at)}`,
    hint: "Los reportes y la caja la cuentan en la fecha y el turno en que se sincronizó.",
  };
}

export interface OfflinePeriodSummary {
  /** Contadas en el período pero vendidas antes de que empiece. */
  soldBefore: number;
  /** Contadas en el período, vendidas dentro pero otro día. */
  otherDay: number;
  /** Vendidas en el período pero registradas después: cuentan en otro período. */
  countedLater: number;
}

/**
 * Clasifica las ventas offline que tocan el período [fromISO, toISO). Las
 * filas pueden venir por created_at o por offline_sold_at dentro del rango.
 */
export function offlinePeriodSummary(rows: OfflineDatedSale[], fromISO: string, toISO: string): OfflinePeriodSummary {
  const from = Date.parse(fromISO);
  const to = Date.parse(toISO);
  const out: OfflinePeriodSummary = { soldBefore: 0, otherDay: 0, countedLater: 0 };
  for (const r of rows) {
    if (!r.offline_sold_at) continue;
    const sold = Date.parse(r.offline_sold_at);
    const synced = Date.parse(r.created_at);
    if (Number.isNaN(sold) || Number.isNaN(synced)) continue;
    const counted = synced >= from && synced < to;
    if (counted) {
      if (sold < from) out.soldBefore += 1;
      else if (arDay(sold) !== arDay(synced)) out.otherDay += 1;
    } else if (sold >= from && sold < to && synced >= to) {
      out.countedLater += 1;
    }
  }
  return out;
}

const ventas = (c: number) => `${c} venta${c === 1 ? "" : "s"} offline`;

/** Aviso del reporte por período; null si ninguna venta offline cambia de día. */
export function offlinePeriodNote(s: OfflinePeriodSummary): { title: string; body: string } | null {
  const shifted = s.soldBefore + s.otherDay;
  if (shifted + s.countedLater === 0) return null;
  const parts: string[] = [];
  if (s.soldBefore > 0) parts.push(`${s.soldBefore} se vendieron antes del período y se cuentan acá`);
  if (s.otherDay > 0) parts.push(`${s.otherDay} se cuentan un día después del que se vendieron`);
  if (s.countedLater > 0) parts.push(`${s.countedLater} vendidas en el período se sincronizaron después y se cuentan en esa fecha`);
  const total = shifted + s.countedLater;
  return {
    title: `${ventas(total)} con fecha de venta distinta a la de registro`,
    body: `${parts.join("; ")}. Todos los reportes y la caja usan la fecha en que la venta se sincronizó, así cuadran con el Z del turno donde entró la plata. La hora real figura en cada venta.`,
  };
}

/** Aviso del Z: ventas del turno vendidas offline antes de su apertura. */
export function offlineShiftNote(count: number): { title: string; body: string } | null {
  const c = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (c === 0) return null;
  return {
    title: `${ventas(c)} de este Z ${c === 1 ? "se vendió" : "se vendieron"} antes de la apertura del turno`,
    body: "Se hicieron sin conexión y se sincronizaron en este turno: cuentan acá porque se registraron en esta caja. La hora real figura en cada venta.",
  };
}
