// Reparto de propinas entre mozos (F13 · H52). Puro: trabaja sobre los totales
// por mozo de gastro_turnover_report. Dos criterios:
//   * "por_mozo": cada mozo se lleva lo que generaron sus mesas.
//   * "pozo":     se junta todo y se reparte en partes iguales entre los mozos
//                 que atendieron mesas en el período.
// Reconciliación en centavos: el remanente del redondeo va al primero, así la
// suma del reparto es exactamente el total de propinas.

export type TipSplitMode = "por_mozo" | "pozo";

export interface WaiterTipRow {
  waiter: string;
  tips: number;
  orders: number;
}

export interface TipShare {
  waiter: string;
  generated: number;
  share: number;
}

export const toCents = (n: number) => Math.round((Number(n) || 0) * 100);

/**
 * Reparte `totalCents` (entero) en `n` partes iguales al centavo. Regla
 * (ADR-335): base = floor(total / n) y el resto (menos de n centavos) va de a
 * 1 centavo a las primeras partes. La suma es siempre exactamente el total:
 * 100000 en 3 → [33334, 33333, 33333].
 */
export function splitCentsEvenly(totalCents: number, n: number): number[] {
  if (!Number.isInteger(n) || n <= 0) return [];
  const total = Math.trunc(totalCents);
  const base = Math.floor(total / n);
  const rest = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < rest ? 1 : 0));
}

export function splitTips(rows: WaiterTipRow[], mode: TipSplitMode): TipShare[] {
  const active = rows.filter((r) => r.orders > 0);
  if (mode === "por_mozo") {
    return active.map((r) => ({ waiter: r.waiter, generated: r.tips, share: toCents(r.tips) / 100 }));
  }
  const totalCents = active.reduce((acc, r) => acc + toCents(r.tips), 0);
  const parts = splitCentsEvenly(totalCents, active.length);
  return active.map((r, i) => ({
    waiter: r.waiter,
    generated: r.tips,
    share: (parts[i] ?? 0) / 100,
  }));
}

export function tipsTotal(rows: WaiterTipRow[]): number {
  return rows.reduce((acc, r) => acc + toCents(r.tips), 0) / 100;
}
