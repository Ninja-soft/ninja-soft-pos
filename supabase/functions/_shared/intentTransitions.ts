// =============================================================================
// _shared/intentTransitions.ts (PAY-26, ADR-282)
//
// Desde qué estados de mp_payment_intents se puede aplicar una decisión del
// proveedor. Lógica pura (sin imports de URL ni Deno.*) para que la prueben
// los tests de Vitest (tests/unit/intentTransitions.test.ts).
//
// payment_intents_expire_sweep (PAY-01) pasa a 'expired' los intents
// 'pending' viejos sin llamar al proveedor. Si después llega la aprobación
// real, el pago entró: se registra como 'approved' (la conciliación de Cobros
// QR lo muestra como "aprobado sin venta") en vez de perderse. Un vencido NO
// pasa a rejected / cancelled: esas decisiones sólo resuelven intents
// pendientes. El update sigue siendo condicional (`.in("status", from)`), así
// un reintento del webhook o un poll en paralelo no duplican la transición ni
// la auditoría; los triggers de pending_charges / paused_sales ya tratan una
// aprobación tardía (needs_review, sin crear la venta sola).
// =============================================================================

/** Estados desde los que una aprobación verificada acredita. */
export const LATE_APPROVAL_FROM: readonly string[] = ["pending", "expired"];

/** Origen de la decisión: el webhook del proveedor, el poll del POS o el cron. */
export type DecisionVia = "webhook" | "status" | "cron";

/**
 * Proveedores con from-list propia. `webhookAlsoFrom`: estados terminales que
 * un `approved` del WEBHOOK también pisa (el POS lo dio por rechazado o
 * cancelado y después el proveedor confirmó el pago).
 */
export const INTENT_FROM_RULES = {
  talo: { webhookAlsoFrom: ["rejected", "cancelled"] },
  ualabis: { webhookAlsoFrom: ["rejected", "cancelled"] },
  viumi: { webhookAlsoFrom: ["rejected", "cancelled"] },
  directo: { webhookAlsoFrom: ["rejected", "cancelled"] },
  gocuotas: { webhookAlsoFrom: ["rejected", "cancelled"] },
  getnet: { webhookAlsoFrom: ["rejected"] },
  pagos360: { webhookAlsoFrom: [] },
  mercadopago_point: { webhookAlsoFrom: [] },
} as const satisfies Record<string, { webhookAlsoFrom: readonly string[] }>;

export type IntentFromProvider = keyof typeof INTENT_FROM_RULES;

/**
 * Estados de origen válidos para pasar un intent a `next`.
 *   approved → pending + expired (+ los terminales del webhook del proveedor)
 *   resto    → sólo pending
 */
export function intentUpdateFrom(provider: IntentFromProvider, next: string, via: DecisionVia): string[] {
  if (next !== "approved") return ["pending"];
  const extra = via === "webhook" ? INTENT_FROM_RULES[provider].webhookAlsoFrom : [];
  return [...LATE_APPROVAL_FROM, ...extra];
}

/**
 * ¿Vale la pena re-consultar al proveedor un intent en este estado? Pending
 * siempre; expired también, porque sólo una aprobación tardía lo cambia.
 */
export function canReceiveApproval(status: string | null | undefined): boolean {
  return status === "pending" || status === "expired";
}
