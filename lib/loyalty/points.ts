// lib/loyalty/points.ts
//
// Fidelización (PRD-06 · ADR-294). Funciones PURAS, espejo de las de
// supabase/migrations/20270212100000_prd06_puntos.sql. El servidor es la fuente
// de verdad (acredita y revierte en triggers); esto sirve para la vista previa
// del POS y la configuración (PRD-07) y para fijar las reglas con tests.

export type LoyaltyRounding = "floor" | "round" | "ceil";

export interface LoyaltyRule {
  /** Cada cuántos pesos se gana `pointsPerStep` (p. ej. 100). */
  amountPerPoint: number;
  /** Puntos por cada tramo de `amountPerPoint` (p. ej. 1). */
  pointsPerStep: number;
  rounding: LoyaltyRounding;
}

export interface LoyaltyTier {
  name: string;
  min_points: number;
}

export type LedgerKind = "earn" | "redeem" | "expire" | "reverse" | "adjust";

export interface LedgerRow {
  kind: LedgerKind;
  points: number;
  expires_at: string | null;
}

/** Puntos de un monto (espejo de `_loyalty_points_for`). */
export function loyaltyPointsFor(amount: number, rule: LoyaltyRule): number {
  if (!(amount > 0) || !(rule.amountPerPoint > 0) || !(rule.pointsPerStep > 0)) return 0;
  const steps = amount / rule.amountPerPoint;
  const n =
    rule.rounding === "round" ? pgRound(steps) : rule.rounding === "ceil" ? Math.ceil(steps) : Math.floor(steps);
  return n * rule.pointsPerStep;
}

/** Base de la acumulación: total de la venta menos lo cobrado con saldo a favor. */
export function loyaltyEarnBase(total: number, storeCreditPaid: number): number {
  return Math.max(0, (total || 0) - (storeCreditPaid || 0));
}

/**
 * Puntos a revertir por una devolución (espejo de `_loyalty_reverse_return`):
 * round(earned × min(1, devuelto acumulado / total)) − lo ya revertido por
 * devoluciones, sin pasar de lo que queda de la venta.
 */
export function loyaltyReturnReversal(args: {
  earned: number;
  saleTotal: number;
  returnedCumulative: number;
  reversedByReturns: number;
  remaining: number;
}): number {
  const { earned, saleTotal, returnedCumulative, reversedByReturns, remaining } = args;
  if (!(earned > 0) || !(saleTotal > 0)) return 0;
  const ratio = Math.min(1, Math.max(0, returnedCumulative) / saleTotal);
  const target = pgRound(earned * ratio);
  return Math.max(0, Math.min(target - reversedByReturns, remaining));
}

/**
 * Puntos que vencen hoy (espejo de `loyalty_expire_points`, FIFO): los débitos
 * consumen primero lo más viejo, así vence max(0, créditos vencidos − débitos).
 */
export function loyaltyExpirable(rows: LedgerRow[], now: Date): number {
  let expiredCredits = 0;
  let debits = 0;
  for (const r of rows) {
    if (r.points > 0 && r.expires_at && new Date(r.expires_at).getTime() <= now.getTime()) expiredCredits += r.points;
    if (r.points < 0) debits += -r.points;
  }
  return Math.max(0, expiredCredits - debits);
}

/** Saldo = Σ points. */
export function loyaltyBalance(rows: Pick<LedgerRow, "points">[]): number {
  return rows.reduce((s, r) => s + r.points, 0);
}

/** Nivel alcanzado y el siguiente, por puntos ganados netos (informativo). */
export function loyaltyTier(net: number, tiers: LoyaltyTier[]): { tier: LoyaltyTier | null; next: LoyaltyTier | null } {
  const sorted = [...tiers].sort((a, b) => a.min_points - b.min_points);
  let tier: LoyaltyTier | null = null;
  let next: LoyaltyTier | null = null;
  for (const t of sorted) {
    if (t.min_points <= net) tier = t;
    else if (!next) next = t;
  }
  return { tier, next };
}

// round() de Postgres sobre numeric: mitades lejos del cero.
function pgRound(x: number): number {
  return Math.sign(x) * Math.round(Math.abs(x));
}
