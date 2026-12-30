// =============================================================================
// Pagos360 · lógica pura compartida por la Edge `pagos360` (create/status) y
// `_shared/pagos360_server.ts` (syncPagos360Intent, que usa también el cron
// pending_charges_sync). Sin imports: corre igual en Deno (Edge) y en Node
// (tests/unit/pagos360.test.ts + fixtures tests/fixtures/payments/pagos360/).
//
// Pagos360 no tiene webhook obligatorio (ADR-028): el estado se re-consulta con
// GET {base}/payment-request/{id}. Regla conservadora: sólo acredita con
// state=paid y monto exacto (tolerancia de 0,01: se compara en centavos).
// Estados de la doc pública: pending · paid · expired · canceled · reverted.
// =============================================================================

export const PAGOS360_API = "https://api.pagos360.com";
export const PAGOS360_SANDBOX_API = "https://api.sandbox.pagos360.com";

/** Base de la API según el ambiente del medio de pago del negocio. */
export function pagos360Base(sandbox: boolean | null | undefined): string {
  return sandbox ? PAGOS360_SANDBOX_API : PAGOS360_API;
}

/**
 * Fecha DD-MM-YYYY en hora argentina del primer vencimiento del link: mañana,
 * para evitar el borde de medianoche AR vs UTC en un cobro de mostrador.
 */
export function firstDueDateAr(now: number = Date.now()): string {
  const ar = new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(new Date(now + 24 * 60 * 60 * 1000));
  const get = (t: string) => ar.find((p) => p.type === t)?.value ?? "";
  return `${get("day")}-${get("month")}-${get("year")}`;
}

export interface Pagos360PaymentRequestBody {
  payment_request: {
    description: string;
    first_due_date: string;
    first_total: number;
    payer_name: string;
    external_reference: string;
  };
}

/** Body de POST {base}/payment-request (external_reference = id del intent). */
export function buildPaymentRequest(input: {
  intentId: string;
  amount: number;
  title?: string | null;
  firstDueDate: string;
}): Pagos360PaymentRequestBody {
  return {
    payment_request: {
      description: String(input.title ?? "Venta NinjaPos").slice(0, 120),
      first_due_date: input.firstDueDate,
      first_total: Math.round(input.amount * 100) / 100,
      payer_name: "Consumidor final",
      external_reference: input.intentId,
    },
  };
}

/** Campos de la solicitud de pago que lee el código (GET/POST payment-request). */
export interface Pagos360PaymentRequest {
  id?: number | string;
  state?: string | null;
  first_total?: number | string | null;
  external_reference?: string | null;
  checkout_url?: string | null;
  form_url?: string | null;
}

/** Link hosted a mostrar en el POS (checkout_url o, en su defecto, form_url). */
export function pickCheckoutUrl(pr: Pagos360PaymentRequest | null | undefined): string {
  return String(pr?.checkout_url || pr?.form_url || "");
}

export type Pagos360Status = "approved" | "rejected" | "cancelled" | "pending";

export interface Pagos360Decision {
  status: Pagos360Status;
  /** Estado de Pagos360 normalizado (minúsculas). */
  state: string;
  reason?: "amount_mismatch" | "reference_mismatch";
}

const CANCELLED_STATES = new Set(["expired", "canceled", "cancelled", "reverted"]);

function cents(v: unknown): number {
  if (v === null || v === undefined || v === "") return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

/** Monto exacto con tolerancia de 0,01 (comparado en centavos, sin errores de float). */
export function pagos360AmountMatches(paid: unknown, expected: unknown): boolean {
  const a = cents(paid);
  const b = cents(expected);
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

/**
 * Decide el estado del intent a partir de la solicitud re-consultada.
 *   * paid + monto exacto → approved · paid con otro monto → rejected.
 *   * paid con external_reference de otro intent → pending (no acredita).
 *   * expired / canceled / reverted → cancelled.
 *   * cualquier otro estado → pending.
 * `amount` = first_total de Pagos360; `expected` = monto del intent.
 */
export function decidePagos360(input: {
  state: unknown;
  amount: unknown;
  expected: unknown;
  external_reference?: unknown;
  intentId: string;
}): Pagos360Decision {
  const state = String(input.state ?? "").toLowerCase();
  if (state === "paid") {
    const ref = input.external_reference;
    if (ref !== null && ref !== undefined && ref !== "" && String(ref) !== input.intentId) {
      return { status: "pending", state, reason: "reference_mismatch" };
    }
    if (!pagos360AmountMatches(input.amount, input.expected)) {
      return { status: "rejected", state, reason: "amount_mismatch" };
    }
    return { status: "approved", state };
  }
  if (CANCELLED_STATES.has(state)) return { status: "cancelled", state };
  return { status: "pending", state };
}
