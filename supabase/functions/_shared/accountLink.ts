// =============================================================================
// _shared/accountLink.ts (PAY-23, ADR-297)
//
// Link de pago de Mercado Pago (Checkout Pro) por la deuda de cuenta corriente
// de un cliente. Lógica pura (sin imports de URL ni Deno.*) para que la
// prueben los tests de Vitest (tests/unit/accountLink.test.ts).
//
// La Edge mp_create_qr la usa con body.purpose = 'account_collection'. El
// cobro NO se registra acá: lo registra el trigger mpi_account_link_collect
// (migración 20270212130000) cuando mp_webhook verifica el pago con el token
// del negocio y pasa el intent a 'approved'.
// =============================================================================

/** Vigencia del link: la misma ventana del barrido de intents (PAY-01). */
export const ACCOUNT_LINK_TTL_HOURS = 72;

/** Quién puede generar un link de cobro de cuenta corriente. */
export const ACCOUNT_LINK_ROLES: readonly string[] = ["owner", "manager"];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LinkPurpose =
  | { ok: true; purpose: "sale" }
  | { ok: true; purpose: "account_collection"; customerId: string }
  | { ok: false; error: "invalid_purpose" | "invalid_customer" };

/** Propósito del link pedido por el body (sin propósito: el de una venta). */
export function parseLinkPurpose(b: Record<string, unknown>): LinkPurpose {
  const raw = b.purpose;
  if (raw === undefined || raw === null || raw === "" || raw === "sale") return { ok: true, purpose: "sale" };
  if (raw !== "account_collection") return { ok: false, error: "invalid_purpose" };
  const id = typeof b.customer_id === "string" ? b.customer_id.trim() : "";
  if (!UUID_RE.test(id)) return { ok: false, error: "invalid_customer" };
  return { ok: true, purpose: "account_collection", customerId: id };
}

/**
 * Monto del link contra el saldo deudor del cliente (positivo = debe). Deuda
 * total o parcial: nunca más que lo que debe (tolerancia de un centavo).
 */
export function accountLinkAmountError(
  amount: number,
  balance: number,
): "invalid_amount" | "no_debt" | "amount_exceeds_debt" | null {
  if (!Number.isFinite(amount) || amount <= 0) return "invalid_amount";
  if (!Number.isFinite(balance) || balance <= 0) return "no_debt";
  if (Math.round(amount * 100) > Math.round(balance * 100)) return "amount_exceeds_debt";
  return null;
}

/** Vencimiento de la preferencia de Checkout Pro (ISO con zona). */
export function preferenceExpiry(now: Date, hours = ACCOUNT_LINK_TTL_HOURS) {
  return {
    expires: true,
    expiration_date_from: now.toISOString(),
    expiration_date_to: new Date(now.getTime() + hours * 3_600_000).toISOString(),
  };
}

/** Título que ve el cliente en Checkout Pro. */
export function accountLinkTitle(businessName: string | null | undefined): string {
  const name = String(businessName ?? "").trim();
  return (name ? `Pago de cuenta corriente · ${name}` : "Pago de cuenta corriente").slice(0, 120);
}
