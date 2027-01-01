// =============================================================================
// PAY-22 · Anulación / devolución de un cobro Getnet (credenciales "global":
// Web Checkout y Checkout API, ADR-065 y ADR-069): lógica PURA, sin red ni
// Deno. Testeada con Vitest (tests/unit/pay22ProviderRefunds.test.ts y los
// fixtures sintéticos tests/fixtures/payments/getnet/refund-*.json). Ninguna
// Edge la importa todavía: el registro del front la deja `enabled: false`
// hasta validarla con un cobro real (ADR-305). Sin imports.
//
// Contrato (doc oficial, Argentina, "Cancel or refund a payment (Web
// Checkout)" https://docs.globalgetnet.com/en/products/online-payments/web-checkout?doc=cancell-or-refund-a-payment-wbc,
// leída 2027-01-01; resumen en docs/payments/getnet-checkout-api.md):
//   * Anular: POST {host}/digital-checkout/v1/payments/{payment_id}/cancellation,
//     Bearer, sin cuerpo → 201 { payment_id, status: "Cancelled",
//     authorization_code, transaction_datetime, generated_by }. Mismo día, total.
//   * Devolver: POST {host}/digital-checkout/v1/payments/{payment_id}/refund,
//     Bearer, { amount } entero en centavos (opcional: sin amount devuelve el
//     total) → 201 { payment_id, status: "Refunded", … }. Desde D+1.
//     El monto va SIEMPRE explícito.
//   * No documenta errores, límites ni idempotencia.
//   * La API Geopagos (plugin WooCommerce de Getnet AR) no publica devolución:
//     esos cobros se devuelven desde el panel.
// INFERIDO (validar con el primer caso real): que la devolución parcial se
// pida con un `amount` menor; la forma de los errores (se clasifican por HTTP).
// =============================================================================

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const getnetCancelPath = (paymentId: string) =>
  `/digital-checkout/v1/payments/${encodeURIComponent(paymentId)}/cancellation`;
export const getnetRefundPath = (paymentId: string) =>
  `/digital-checkout/v1/payments/${encodeURIComponent(paymentId)}/refund`;

/** Día calendario en Argentina (UTC-3, sin horario de verano). */
function arDay(iso: string | Date): string | null {
  const t = typeof iso === "string" ? Date.parse(iso) : iso.getTime();
  if (!Number.isFinite(t)) return null;
  return new Date(t - 3 * 3600_000).toISOString().slice(0, 10);
}

const toCents = (n: number) => Math.round(Number(n) * 100);

export type GetnetRefundPlan =
  | { ok: true; path: string; body: { amount: number } | null; kind: "cancel" | "refund" }
  | { ok: false; code: string };

/**
 * Qué se le pide a Getnet. `credential` es la del tenant: sólo "global" tiene
 * endpoint documentado. `paymentId` es el payment_id de Getnet guardado en el
 * intent (uuid); `paid` y `amount` en pesos.
 *   mismo día + total → cancelación · mismo día + parcial →
 *   getnet_partial_same_day · desde D+1 → devolución con amount en centavos.
 */
export function planGetnetRefund(p: {
  credential: "global" | "geopagos";
  paymentId: string | null | undefined;
  amount: number;
  paid: number;
  paidAt: string;
  now: Date;
}): GetnetRefundPlan {
  if (p.credential !== "global") return { ok: false, code: "provider_refund_unavailable" };
  if (typeof p.paymentId !== "string" || !UUID_RE.test(p.paymentId)) return { ok: false, code: "payment_not_found" };
  const want = toCents(p.amount);
  const paid = toCents(p.paid);
  if (!Number.isInteger(want) || want <= 0) return { ok: false, code: "invalid_amount" };
  if (!Number.isInteger(paid) || want > paid) return { ok: false, code: "exceed_amount" };
  const paidDay = arDay(p.paidAt);
  const today = arDay(p.now);
  if (!paidDay || !today) return { ok: false, code: "needs_review:paid_at" };
  if (paidDay === today) {
    if (want !== paid) return { ok: false, code: "getnet_partial_same_day" };
    return { ok: true, path: getnetCancelPath(p.paymentId), body: null, kind: "cancel" };
  }
  return { ok: true, path: getnetRefundPath(p.paymentId), body: { amount: want }, kind: "refund" };
}

export interface GetnetRefundOutcome {
  state: "refunded" | "initiated" | "failed";
  code: string | null;
  ref: string | null;
}

/**
 * Respuesta de /cancellation o /refund. Los de duda empiezan con retry_ o
 * needs_review (la pata queda en 'error' sin efectivo ni vale).
 *   2xx Cancelled / Refunded del mismo payment_id → refunded ·
 *   2xx pending → initiated · 2xx otro payment_id u otro estado →
 *   needs_review:* · 400 / 422 → failed invalid_request (firme) ·
 *   401 / 403 → not_connected · 404 → payment_not_found · 409 →
 *   refund_in_progress · 5xx, red o ilegible → retry_*.
 */
export function parseGetnetRefund(httpStatus: number, body: unknown, paymentId: string): GetnetRefundOutcome {
  const ok = httpStatus >= 200 && httpStatus < 300;
  const ref = paymentId.slice(0, 64);
  if (ok) {
    if (!isObj(body)) return { state: "failed", code: "needs_review:unparsed_response", ref };
    const got = str(body.payment_id);
    if (got && got !== paymentId) return { state: "failed", code: "needs_review:payment_mismatch", ref };
    const st = String(body.status ?? "").toLowerCase();
    if (st === "cancelled" || st === "canceled" || st === "refunded") return { state: "refunded", code: null, ref };
    if (st === "pending" || st === "processing") return { state: "initiated", code: null, ref };
    return { state: "failed", code: `needs_review:status_${st || "none"}`.slice(0, 60), ref };
  }
  if (httpStatus === 400 || httpStatus === 422) return { state: "failed", code: "invalid_request", ref };
  if (httpStatus === 401 || httpStatus === 403) return { state: "failed", code: "not_connected", ref };
  if (httpStatus === 404) return { state: "failed", code: "payment_not_found", ref };
  if (httpStatus === 409) return { state: "failed", code: "refund_in_progress", ref };
  return { state: "failed", code: `retry_${httpStatus || "network"}`, ref };
}

const REFUNDABLE = new Set(["APPROVED", "AUTHORIZED", "CAPTURED", "PAID"]);
const VOIDED = new Set(["CANCELED", "CANCELLED", "REFUNDED", "REVERSED"]);

/**
 * Antes de pedir, el pago RE-CONSULTADO (GET /dpm/hub-payment-info/v1/payments/info/{id})
 * tiene que estar cobrado. null = se puede pedir.
 *   CANCELED / REFUNDED → already_refunded · DENIED / ERROR → not_refundable ·
 *   PENDING → not_paid · otro → needs_review:payment_status_*.
 */
export function checkGetnetRefundTarget(info: unknown): string | null {
  if (!isObj(info)) return "payment_not_found";
  const st = String(info.status ?? "").toUpperCase();
  if (VOIDED.has(st)) return "already_refunded";
  if (st === "DENIED" || st === "ERROR") return "not_refundable";
  if (st === "PENDING") return "not_paid";
  if (!REFUNDABLE.has(st)) return `needs_review:payment_status_${st.toLowerCase() || "none"}`.slice(0, 60);
  return null;
}
