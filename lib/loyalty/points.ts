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

// ── Canje a saldo a favor (PRD-07 · ADR-298) ─────────────────────────────────

/** Pesos de saldo a favor por un canje (espejo de `loyalty_redeem`: round(puntos × valor, 2)). */
export function loyaltyRedeemAmount(points: number, pointValue: number): number {
  if (!(points > 0) || !(pointValue > 0)) return 0;
  return Math.round(points * pointValue * 100) / 100;
}

export type RedeemProblem = "invalid_points" | "below_min_redeem" | "insufficient_points" | "loyalty_program_inactive";

/** Valida un canje antes de mandarlo (el servidor vuelve a validar todo). */
export function loyaltyRedeemProblem(args: {
  points: number;
  available: number;
  minRedeem: number;
  programActive: boolean;
}): RedeemProblem | null {
  const { points, available, minRedeem, programActive } = args;
  if (!programActive) return "loyalty_program_inactive";
  if (!Number.isInteger(points) || points <= 0 || points > 1_000_000) return "invalid_points";
  if (points < Math.max(1, minRedeem)) return "below_min_redeem";
  if (points > available) return "insufficient_points";
  return null;
}

const LOYALTY_ERRORS: Record<string, string> = {
  insufficient_points: "El cliente no tiene esos puntos disponibles.",
  below_min_redeem: "No llega al canje mínimo del programa.",
  invalid_points: "Ingresá una cantidad de puntos válida.",
  loyalty_program_inactive: "El programa de puntos está pausado.",
  idempotency_key_mismatch: "El canje ya se procesó con otros datos. Volvé a intentarlo.",
  customer_not_found: "No encontramos el cliente en tu negocio.",
  "feature_not_in_plan: fidelizacion": "La fidelización con puntos no está en tu plan.",
  forbidden: "Tu rol no puede canjear puntos.",
  invalid_program: "Revisá los valores del programa.",
  account_inactive: "La cuenta del negocio no está activa.",
};

/** Mensaje en castellano para un error de las RPC de fidelización. */
export function loyaltyErrorMessage(e: unknown, fallback = "No se pudo completar la operación."): string {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const key = Object.keys(LOYALTY_ERRORS).find((k) => msg.includes(k));
  return key ? LOYALTY_ERRORS[key]! : fallback;
}

export const LEDGER_KIND_LABEL: Record<LedgerKind, string> = {
  earn: "Puntos ganados",
  redeem: "Canje a saldo a favor",
  expire: "Puntos vencidos",
  reverse: "Puntos revertidos",
  adjust: "Ajuste manual",
};

export interface LoyaltyProgramDraft {
  is_active: boolean;
  amount_per_point: number;
  points_per_step: number;
  rounding: LoyaltyRounding;
  expiry_days: number | null;
  point_value: number;
  min_redeem_points: number;
  tiers: LoyaltyTier[];
}

export const DEFAULT_PROGRAM: LoyaltyProgramDraft = {
  is_active: true,
  amount_per_point: 100,
  points_per_step: 1,
  rounding: "floor",
  expiry_days: null,
  point_value: 1,
  min_redeem_points: 1,
  tiers: [],
};

/** Errores del formulario del programa (mismos límites que los CHECK de la base). */
export function loyaltyProgramErrors(d: LoyaltyProgramDraft): Partial<Record<keyof LoyaltyProgramDraft, string>> {
  const e: Partial<Record<keyof LoyaltyProgramDraft, string>> = {};
  if (!(d.amount_per_point > 0) || d.amount_per_point > 100_000_000) e.amount_per_point = "Tiene que ser mayor a $0.";
  if (!Number.isInteger(d.points_per_step) || d.points_per_step < 1 || d.points_per_step > 1_000_000)
    e.points_per_step = "Un número entero desde 1.";
  if (!(d.point_value > 0) || d.point_value > 1_000_000) e.point_value = "Tiene que ser mayor a $0.";
  if (!Number.isInteger(d.min_redeem_points) || d.min_redeem_points < 1 || d.min_redeem_points > 1_000_000)
    e.min_redeem_points = "Un número entero desde 1.";
  if (d.expiry_days !== null && (!Number.isInteger(d.expiry_days) || d.expiry_days < 1 || d.expiry_days > 3650))
    e.expiry_days = "Entre 1 y 3650 días.";
  if (d.tiers.length > 10) e.tiers = "Hasta 10 niveles.";
  else if (
    d.tiers.some(
      (t) =>
        t.name.trim().length < 1 ||
        t.name.trim().length > 40 ||
        !Number.isInteger(t.min_points) ||
        t.min_points < 0 ||
        t.min_points > 1_000_000_000,
    )
  )
    e.tiers = "Cada nivel necesita nombre (hasta 40 letras) y un umbral entero desde 0.";
  else if (new Set(d.tiers.map((t) => t.min_points)).size !== d.tiers.length) e.tiers = "Dos niveles no pueden tener el mismo umbral.";
  return e;
}
