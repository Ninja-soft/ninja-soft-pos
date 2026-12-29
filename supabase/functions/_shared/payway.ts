// =============================================================================
// Payway (ex Decidir) · lógica pura compartida por las Edge `payway`,
// `payway_checkout` y `payway_webhook` (testeada con Vitest en
// tests/unit/paywaySandbox.test.ts con respuestas REALES del sandbox público).
// Sin imports: corre igual en Deno (Edge) y en Node (tests).
//
// VERIFICADO en el sandbox público (developers.decidir.com, 2026-10-11):
//   * POST {v2}/tokens (apikey PÚBLICA) → 201 { id, bin, … }; datos inválidos →
//     400 { error_type:'invalid_request_error', validation_errors:[{code,param}] }
//     (p. ej. {code:'CardData', param:'expired card'}).
//   * POST {v2}/payments (apikey PRIVADA), amount entero en CENTAVOS:
//       - 201 { id (número), site_transaction_id, amount, status:'approved' }
//       - 402 { id, status:'rejected', status_details.error.reason.description }
//       - 404 { error_type:'not_found_error', entity_name:'OperationResource' }
//         (token inexistente) · 400 validation_errors [{code:'repeated',
//         param:'token'}] (token reusado) · 400 { error_type:'api_error',
//         message } (falla interna del gateway).
//     Sólo `status:'rejected'` es un rechazo del emisor; el resto son errores
//     de request/gateway y NO deben mostrarse como "tarjeta rechazada".
//   * GET {v2}/payments/{id} → mismo cuerpo que el 201 (amount en centavos);
//     id inexistente → 404 not_found_error.
// =============================================================================

export const PAYWAY_V2 = {
  sandbox: "https://developers.decidir.com/api/v2",
  prod: "https://ventasonline.payway.com.ar/api/v2",
} as const;

export const paywayV2Base = (sandbox: unknown): string =>
  sandbox === true ? PAYWAY_V2.sandbox : PAYWAY_V2.prod;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// ── Marcas → payment_method_id ───────────────────────────────────────────────
// verified:
//   sandbox_approved → cobro aprobado en el sandbox con la tarjeta de prueba.
//   sandbox_accepted → el sandbox aceptó el id con la tarjeta de la marca (el
//                      emisor de prueba respondió; no hubo aprobación).
//   docs             → id de la tabla pública de Decidir, SIN verificar en
//                      sandbox (Mastercard: el sandbox respondió api_error de
//                      3DS). Confirmar con el primer cobro real.
export type PaywayBrand = {
  key: string;
  label: string;
  methodId: number;
  debit: boolean;
  verified: "sandbox_approved" | "sandbox_accepted" | "docs";
};
export const PAYWAY_BRANDS: readonly PaywayBrand[] = [
  { key: "visa", label: "Visa", methodId: 1, debit: false, verified: "sandbox_approved" },
  { key: "visa_debito", label: "Visa Débito", methodId: 31, debit: true, verified: "sandbox_approved" },
  { key: "master", label: "Mastercard", methodId: 104, debit: false, verified: "docs" },
  { key: "maestro", label: "Maestro", methodId: 106, debit: true, verified: "docs" },
  { key: "cabal", label: "Cabal", methodId: 63, debit: false, verified: "docs" },
  { key: "amex", label: "Amex", methodId: 65, debit: false, verified: "sandbox_accepted" },
  { key: "naranja", label: "Naranja X", methodId: 24, debit: false, verified: "docs" },
  { key: "diners", label: "Diners", methodId: 8, debit: false, verified: "docs" },
];

export function paywayBrand(brand: unknown): PaywayBrand | null {
  const k = String(brand ?? "").toLowerCase();
  return PAYWAY_BRANDS.find((b) => b.key === k) ?? null;
}
export const paywayMethodId = (brand: unknown): number | null => paywayBrand(brand)?.methodId ?? null;

// ── Montos ───────────────────────────────────────────────────────────────────
export const round2 = (n: number) => Math.round(n * 100) / 100;
export const toCents = (amount: number) => Math.round(round2(amount) * 100);
export const finalAmountWithSurcharge = (base: number, pct: number) =>
  round2(base * (1 + (Number(pct) || 0) / 100));

export function buildPaymentBody(p: {
  siteTransactionId: string;
  token: string;
  methodId: number;
  bin: string;
  finalAmount: number;
  installments: number;
}) {
  return {
    site_transaction_id: p.siteTransactionId,
    token: p.token,
    payment_method_id: p.methodId,
    bin: String(p.bin ?? "").slice(0, 6),
    amount: toCents(p.finalAmount),
    currency: "ARS",
    installments: p.installments,
    description: "Venta NinjaPos",
    payment_type: "single",
    sub_payments: [],
  };
}

// Id de pago de Payway: entero. Nunca devuelve el string "null".
export function paywayPaymentId(v: unknown): string | null {
  if (typeof v === "number" && Number.isInteger(v) && v > 0) return String(v);
  if (typeof v === "string" && /^[0-9]+$/.test(v.trim())) return v.trim();
  return null;
}

// ── Errores ──────────────────────────────────────────────────────────────────
export type PaywayErrorReason = "token" | "card_data" | "gateway" | "unknown";

function validationErrors(b: Obj): { code: string; param: string }[] {
  const v = b.validation_errors;
  if (!Array.isArray(v)) return [];
  return v.filter(isObj).map((e) => ({ code: String(e.code ?? ""), param: String(e.param ?? "") }));
}

export function paywayErrorDetail(body: unknown): string {
  if (!isObj(body)) return "";
  const parts: string[] = [];
  if (body.error_type) parts.push(String(body.error_type));
  const ve = validationErrors(body);
  if (ve.length) parts.push(ve.map((e) => `${e.code}:${e.param}`).join(", "));
  if (body.entity_name) parts.push(String(body.entity_name));
  if (body.message) parts.push(String(body.message));
  if (body.description) parts.push(String(body.description));
  return parts.join(" | ").slice(0, 300);
}

function errorReason(body: Obj): PaywayErrorReason {
  const type = String(body.error_type ?? "");
  const ve = validationErrors(body);
  if (ve.some((e) => e.param === "token")) return "token";
  if (type === "not_found_error" && String(body.entity_name ?? "") === "OperationResource") return "token";
  if (ve.some((e) => /card/i.test(e.code) || /card|bin|security_code|expir/i.test(e.param))) {
    return "card_data";
  }
  if (type === "api_error") return "gateway";
  return "unknown";
}

// ── POST /payments ───────────────────────────────────────────────────────────
export type PayOutcome =
  | { kind: "approved"; paymentId: string | null; amountCents: number }
  | { kind: "amount_mismatch"; paymentId: string | null; expectedCents: number; gotCents: number | null }
  | { kind: "rejected"; paymentId: string | null; reason: string | null }
  | { kind: "pending"; paymentId: string | null; state: string }
  | { kind: "error"; httpStatus: number; errorType: string; reason: PaywayErrorReason; detail: string };

function rejectReason(body: Obj): string | null {
  const sd = body.status_details;
  if (!isObj(sd) || !isObj(sd.error)) return null;
  const reason = sd.error.reason;
  if (isObj(reason) && reason.description) return String(reason.description).slice(0, 200);
  return sd.error.type ? String(sd.error.type) : null;
}

export function classifyPayResponse(httpStatus: number, body: unknown, expectedCents: number): PayOutcome {
  if (!isObj(body)) {
    return { kind: "error", httpStatus, errorType: "", reason: "unknown", detail: `http_${httpStatus}` };
  }
  const state = String(body.status ?? "").toLowerCase();
  const paymentId = paywayPaymentId(body.id);

  // Rechazo del emisor: Payway responde 402 con status 'rejected'.
  if (state === "rejected") return { kind: "rejected", paymentId, reason: rejectReason(body) };

  if (httpStatus >= 200 && httpStatus < 300 && state) {
    if (state === "approved" || state === "accredited") {
      const got = typeof body.amount === "number" || typeof body.amount === "string" ? Number(body.amount) : NaN;
      if (Number.isFinite(got) && got === expectedCents) {
        return { kind: "approved", paymentId, amountCents: got };
      }
      return {
        kind: "amount_mismatch",
        paymentId,
        expectedCents,
        gotCents: Number.isFinite(got) ? got : null,
      };
    }
    return { kind: "pending", paymentId, state };
  }

  return {
    kind: "error",
    httpStatus,
    errorType: String(body.error_type ?? ""),
    reason: errorReason(body),
    detail: paywayErrorDetail(body) || `http_${httpStatus}`,
  };
}

// Respuesta HTTP de payway_checkout (action pay) según el resultado.
export function payHttpResponse(o: PayOutcome, finalAmount: number): { status: number; body: Obj } {
  switch (o.kind) {
    case "approved":
      return { status: 200, body: { ok: true, status: "approved", amount: finalAmount } };
    case "rejected":
      return { status: 402, body: { ok: false, status: "rejected_attempt", detail: o.reason ?? "" } };
    case "pending":
      return { status: 202, body: { ok: false, status: "pending_review", state: o.state } };
    case "amount_mismatch":
      return {
        status: 502,
        body: {
          ok: false,
          error: "payway_error",
          reason: "amount_mismatch",
          detail: `expected ${o.expectedCents} got ${o.gotCents ?? "none"}`,
        },
      };
    case "error":
      return {
        status: 502,
        body: {
          ok: false,
          error: "payway_error",
          reason: o.reason,
          error_type: o.errorType,
          http_status: o.httpStatus,
          detail: o.detail,
        },
      };
  }
}

// ── GET /payments/{id} (status del POS y webhook) ────────────────────────────
// Acredita sólo approved + monto EXACTO en centavos (+ site_transaction_id del
// intent cuando se conoce). Sin monto no acredita.
export type StatusDecision =
  | { status: "approved" }
  | { status: "rejected"; reason?: string }
  | { status: "pending"; reason?: string }
  | { status: "ignore"; reason: string };

export function decidePaymentStatus(
  pay: unknown,
  expectedAmount: number,
  expectedSiteTransactionId?: string | null,
): StatusDecision {
  if (!isObj(pay) || pay.error_type) return { status: "pending", reason: "not_found" };
  if (expectedSiteTransactionId && String(pay.site_transaction_id ?? "") !== expectedSiteTransactionId) {
    return { status: "ignore", reason: "site_transaction_mismatch" };
  }
  const state = String(pay.status ?? "").toLowerCase();
  if (state === "approved" || state === "accredited") {
    const got = Number(pay.amount ?? NaN);
    if (Number.isFinite(got) && got === toCents(expectedAmount)) return { status: "approved" };
    return { status: "rejected", reason: "amount_mismatch" };
  }
  if (["rejected", "annulled", "voided"].includes(state)) return { status: "rejected", reason: state };
  return { status: "pending", reason: state || "unknown" };
}

// ── POST /payments/{id}/refunds (PAY-21 · devolución por la API) ─────────────
// Fuente: SDK oficial payway-ar/sdk-node-ventaonline (lib/services/refunds.js:
// refund / partialRefund → POST {v2}/payments/{id}/refunds con apikey PRIVADA)
// y decidir/sdk-java-v2 (RefundPayment { amount en CENTAVOS, sub_payments },
// RefundPaymentResponse { id, amount, status, status_details, error }; el 402
// es un rechazo y el 400 con validation_errors.status, un pago que no está en
// estado de devolverse). Sin amount Payway lo toma como anulación TOTAL: por
// eso el monto va siempre explícito.
// NO verificado contra el sandbox desde este repo (sin pago de prueba con
// credenciales). Payway no documenta clave de idempotencia: la protección es
// local (payway_refunds + returnRefundLeg.priorAttempt). Todo el dialecto de la
// devolución vive en este bloque.

export const paywayRefundPath = (paymentId: string) => `/payments/${paymentId}/refunds`;

/** Cuerpo de la devolución: SIEMPRE con el monto (en centavos). */
export function buildRefund(amount: number): { amount: number; sub_payments: never[] } | null {
  const cents = toCents(Number(amount));
  if (!Number.isFinite(cents) || !Number.isInteger(cents) || cents <= 0) return null;
  return { amount: cents, sub_payments: [] };
}

/** Resultado de la devolución, con los estados de payway_refunds. */
export interface RefundOutcome {
  state: "refunded" | "initiated" | "failed";
  code: string | null;
  /** Id de la devolución en Payway. */
  ref: string | null;
}

const REFUND_OK = new Set(["approved", "refund_approved", "annulment_approved", "refunded", "accredited"]);
const REFUND_PENDING = new Set(["review", "pending", "pre_approved", "in_process"]);
const PAY_REFUNDABLE = new Set(["approved", "accredited", "approved_with_refund"]);
const PAY_REFUNDED = new Set(["refunded", "annulled", "annulment_approved", "refund_approved", "reversed"]);

function refundRef(body: Obj): string | null {
  const id = body.id;
  if (typeof id === "number" && Number.isFinite(id)) return String(id).slice(0, 64);
  if (typeof id === "string" && id.trim()) return id.trim().slice(0, 64);
  return null;
}

/**
 * Respuesta de POST /payments/{id}/refunds → estado de payway_refunds.
 * Códigos (los de duda empiezan con retry_ o needs_review: la pata queda en
 * 'error' y no se ofrece efectivo ni vale; `exceed` y `already` tampoco):
 *   2xx approved + monto exacto → refunded · 2xx review → initiated ·
 *   2xx con otro monto u otro estado → needs_review:* ·
 *   rejected (402) → failed payway_rejected (firme) ·
 *   400 validation_errors.status (el pago no se puede devolver: ¿ya devuelto?)
 *   → needs_review:invalid_status · 400 sobre amount → exceed_amount ·
 *   400 otro → failed invalid_request (firme) · 401/403 → not_connected ·
 *   404 → payment_not_found · 409 → refund_in_progress ·
 *   5xx, api_error, red o cuerpo ilegible → retry_*.
 */
export function parseRefund(httpStatus: number, body: unknown, expectedCents: number): RefundOutcome {
  const ok = httpStatus >= 200 && httpStatus < 300;
  if (!isObj(body)) {
    if (ok) return { state: "failed", code: "needs_review:unparsed_response", ref: null };
    return { state: "failed", code: `retry_${httpStatus || "network"}`, ref: null };
  }
  const state = String(body.status ?? "").toLowerCase();
  const ref = refundRef(body);

  if (state === "rejected") return { state: "failed", code: "payway_rejected", ref };

  if (ok) {
    if (REFUND_OK.has(state)) {
      const raw = body.amount;
      const got = typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "") ? Number(raw) : null;
      if (got !== null && got !== expectedCents) {
        return { state: "failed", code: "needs_review:amount_mismatch", ref };
      }
      return { state: "refunded", code: null, ref };
    }
    if (REFUND_PENDING.has(state)) return { state: "initiated", code: null, ref };
    return { state: "failed", code: `needs_review:status_${state || "none"}`.slice(0, 60), ref };
  }

  const type = String(body.error_type ?? "");
  const ve = body.validation_errors;
  if ((httpStatus === 400 && isObj(ve) && ve.status !== undefined) || type === "invalid_status_error") {
    return { state: "failed", code: "needs_review:invalid_status", ref };
  }
  if (httpStatus === 400 && type !== "api_error") {
    const list = validationErrors(body);
    if (list.some((e) => /amount/i.test(e.param) || /amount/i.test(e.code))) {
      return { state: "failed", code: "exceed_amount", ref };
    }
    return { state: "failed", code: "invalid_request", ref };
  }
  if (httpStatus === 401 || httpStatus === 403) return { state: "failed", code: "not_connected", ref };
  if (httpStatus === 404) return { state: "failed", code: "payment_not_found", ref };
  if (httpStatus === 409) return { state: "failed", code: "refund_in_progress", ref };
  if (type === "api_error") return { state: "failed", code: "retry_gateway", ref };
  return { state: "failed", code: `retry_${httpStatus || "network"}`, ref };
}

/**
 * Antes de pedir la devolución, el pago RE-CONSULTADO (GET /payments/{id})
 * tiene que ser el del intent (site_transaction_id), estar cobrado y cubrir el
 * monto. Devuelve null si se puede pedir o el código por el que no.
 *   ya devuelto / anulado → already_refunded (sin efectivo ni vale) ·
 *   otro site_transaction_id → needs_review:site_transaction_mismatch ·
 *   monto menor → exceed_amount · rechazado → not_refundable ·
 *   estado desconocido → needs_review:payment_status_*.
 */
export function checkRefundTarget(pay: unknown, intentId: string, wantCents: number): string | null {
  if (!isObj(pay) || pay.error_type) return "payment_not_found";
  if (String(pay.site_transaction_id ?? "") !== intentId) return "needs_review:site_transaction_mismatch";
  const state = String(pay.status ?? "").toLowerCase();
  if (PAY_REFUNDED.has(state)) return "already_refunded";
  if (["rejected", "voided", "group_rejected", "group_annulled"].includes(state)) return "not_refundable";
  if (!PAY_REFUNDABLE.has(state)) return `needs_review:payment_status_${state || "none"}`.slice(0, 60);
  const amount = Number(pay.amount ?? NaN);
  if (!Number.isFinite(amount) || amount < wantCents) return "exceed_amount";
  return null;
}
