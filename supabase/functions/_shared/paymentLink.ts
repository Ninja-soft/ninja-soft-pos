// =============================================================================
// _shared/paymentLink.ts (PAY-25, ADR-300)
//
// Links de pago reutilizables de Mercado Pago (payment_links): monto fijo o
// abierto, usos máximos y vencimiento. Lógica pura (sin imports de URL ni
// Deno.*) para que la prueben los tests de Vitest
// (tests/unit/paymentLinks.test.ts).
//
// La usan la Edge pública mp_payment_link (página /pagar/l/<id>: decide si el
// link está vivo y arma la preferencia de Checkout Pro) y el handler de
// mp_webhook (?link=<id>: valida el monto del pago antes de registrarlo con
// _payment_link_record). El registro y la cuenta de usos viven en la base
// (migración 20270212160000).
// =============================================================================

/** Tope de un monto (fijo o elegido por quien paga), igual que la base. */
export const PAYMENT_LINK_MAX_AMOUNT = 99_999_999;
/** Mínimo de un monto abierto (un peso). */
export const PAYMENT_LINK_MIN_OPEN_AMOUNT = 1;

export const PAYMENT_LINK_FEATURES = ["links_pago", "mercado_pago"] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Id de pago de Mercado Pago: sólo dígitos. */
const MP_PAYMENT_ID_RE = /^\d{1,20}$/;

export function isLinkId(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

export function isMpPaymentId(v: unknown): v is string {
  return typeof v === "string" && MP_PAYMENT_ID_RE.test(v);
}

export type PaymentLinkRow = {
  id: string;
  tenant_id: string;
  store_id?: string | null;
  title: string;
  amount: number | string | null;
  max_uses: number | null;
  uses_count: number;
  status: string;
  expires_at: string;
  deleted_at?: string | null;
  preference_id?: string | null;
  init_point?: string | null;
  mp_env?: string | null;
  secret_store_id?: string | null;
};

export type PaymentLinkState = "active" | "expired" | "exhausted" | "cancelled";

/** Estado efectivo: el vencimiento se evalúa contra la hora del servidor. */
export function paymentLinkState(l: Pick<PaymentLinkRow, "status" | "expires_at" | "max_uses" | "uses_count" | "deleted_at">, now: Date): PaymentLinkState {
  if (l.deleted_at || l.status === "cancelled") return "cancelled";
  const exp = Date.parse(l.expires_at);
  if (!Number.isFinite(exp) || exp <= now.getTime()) return "expired";
  if (l.status === "exhausted") return "exhausted";
  if (l.max_uses != null && Number(l.uses_count) >= Number(l.max_uses)) return "exhausted";
  return "active";
}

const cents = (n: number) => Math.round(n * 100);

/** Monto a cobrar: el fijo del link (el del cuerpo se ignora) o el abierto validado. */
export function checkoutAmount(
  linkAmount: number | string | null,
  bodyAmount: unknown,
): { ok: true; amount: number } | { ok: false; error: "invalid_amount" } {
  if (linkAmount != null) {
    const fixed = Number(linkAmount);
    if (!Number.isFinite(fixed) || fixed <= 0) return { ok: false, error: "invalid_amount" };
    return { ok: true, amount: cents(fixed) / 100 };
  }
  const n = typeof bodyAmount === "number" ? bodyAmount : typeof bodyAmount === "string" ? Number(bodyAmount) : NaN;
  if (!Number.isFinite(n) || n < PAYMENT_LINK_MIN_OPEN_AMOUNT || n > PAYMENT_LINK_MAX_AMOUNT) {
    return { ok: false, error: "invalid_amount" };
  }
  return { ok: true, amount: cents(n) / 100 };
}

/**
 * Antifraude del webhook: un link fijo exige el monto exacto (tolerancia de un
 * centavo); uno abierto acepta lo que pagó el cliente dentro de los topes.
 */
export function linkPaymentAmountOk(paid: unknown, linkAmount: number | string | null): boolean {
  const p = Number(paid);
  if (!Number.isFinite(p) || p <= 0 || p > PAYMENT_LINK_MAX_AMOUNT) return false;
  if (linkAmount == null) return true;
  const expected = Number(linkAmount);
  return Number.isFinite(expected) && Math.abs(cents(p) - cents(expected)) <= 1;
}

/** URL de notificación: el ambiente viaja como pista (sólo elige cuál de los tokens del negocio usar). */
export function linkNotificationUrl(supabaseUrl: string, linkId: string, env: "prod" | "test"): string {
  return `${supabaseUrl}/functions/v1/mp_webhook?link=${linkId}&env=${env}`;
}

export function parseEnvHint(v: string | null | undefined): "prod" | "test" | null {
  return v === "prod" || v === "test" ? v : null;
}

/** Cuerpo de la preferencia de Checkout Pro: vence con el link. */
export function linkPreferenceBody(p: {
  linkId: string;
  title: string;
  amount: number;
  expiresAt: string;
  notificationUrl: string;
  now: Date;
}) {
  return {
    items: [
      {
        title: String(p.title || "Pago").slice(0, 120),
        quantity: 1,
        unit_price: cents(p.amount) / 100,
        currency_id: "ARS",
      },
    ],
    external_reference: p.linkId,
    notification_url: p.notificationUrl,
    binary_mode: true,
    expires: true,
    expiration_date_from: p.now.toISOString(),
    expiration_date_to: new Date(p.expiresAt).toISOString(),
  };
}

/** Init point según el ambiente de la credencial. */
export function pickInitPoint(env: "prod" | "test", pref: { init_point?: string; sandbox_init_point?: string }): string {
  return env === "test"
    ? pref.sandbox_init_point || pref.init_point || ""
    : pref.init_point || pref.sandbox_init_point || "";
}
