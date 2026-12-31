// PAY-23 (ADR-297): links de pago de Mercado Pago por la deuda de cuenta
// corriente. La Edge mp_create_qr crea el link (purpose 'account_collection');
// el cobro lo registra el servidor cuando Mercado Pago lo aprueba (trigger del
// intent, verificado por mp_webhook). Acá sólo se lee y se piden acciones.
// PAY-24 (ADR-303): el cupón Rapipago / Pago Fácil (Edge mp_cupon, provider
// 'mp_cupon') usa el mismo propósito y el mismo trigger de imputación.
import { createClient } from "@/lib/supabase/client";
import { cuponErrorCopy } from "@/lib/payments/mpCupon";
import type { MpCuponPayer, MpCuponVoucher } from "@/modules/pos/api";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import { tenantScoped } from "@/lib/supabase/tenantScoped";

export type AccountLinkStatus = "pending" | "approved" | "rejected" | "cancelled" | "expired";

export type AccountLink = {
  id: string;
  amount: number;
  /** 'mercadopago' = link de Checkout Pro; 'mp_cupon' = cupón Rapipago / Pago Fácil. */
  provider_key: string;
  voucher: MpCuponVoucher | null;
  status: AccountLinkStatus;
  init_point: string | null;
  mp_payment_id: string | null;
  account_movement_id: string | null;
  account_error: string | null;
  created_at: string;
};

export const ACCOUNT_LINK_STATUS_LABEL: Record<AccountLinkStatus, string> = {
  pending: "Esperando el pago",
  approved: "Pagado",
  rejected: "Rechazado",
  cancelled: "Anulado",
  expired: "Vencido",
};

/** Estado visible: un pagado sin recibo todavía (o con error) se marca aparte. */
export function accountLinkState(l: Pick<AccountLink, "status" | "account_movement_id" | "account_error">): {
  label: string;
  tone: "success" | "warning" | "danger" | "muted";
  canCancel: boolean;
  canRetry: boolean;
} {
  if (l.status === "approved") {
    if (l.account_movement_id) return { label: "Pagado e imputado", tone: "success", canCancel: false, canRetry: false };
    if (l.account_error) return { label: "Pagado, sin imputar", tone: "danger", canCancel: false, canRetry: true };
    return { label: "Pagado, imputando…", tone: "warning", canCancel: false, canRetry: true };
  }
  if (l.status === "pending") return { label: ACCOUNT_LINK_STATUS_LABEL.pending, tone: "warning", canCancel: true, canRetry: false };
  return { label: ACCOUNT_LINK_STATUS_LABEL[l.status] ?? l.status, tone: "muted", canCancel: false, canRetry: false };
}

const ERRORS: [string, string][] = [
  ["feature_not_in_plan: cuenta_corriente", "La cuenta corriente no está incluida en tu plan"],
  ["feature_not_in_plan: mercado_pago", "Mercado Pago no está incluido en tu plan"],
  ["payment_method_not_allowed", "Mercado Pago no está incluido en tu plan"],
  ["not_connected", "Conectá tu cuenta de Mercado Pago en Configuración > Medios de pago"],
  ["amount_exceeds_debt", "El monto supera la deuda del cliente"],
  ["no_debt", "El cliente no tiene deuda para cobrar"],
  ["invalid_amount", "Ingresá un monto mayor a cero"],
  ["customer_not_found", "No encontramos el cliente"],
  ["feature_not_in_plan: cupones_efectivo", "Los cupones Rapipago / Pago Fácil no están incluidos en tu plan"],
  ["forbidden", "Sólo el dueño o el encargado pueden cobrar por link o cupón"],
  ["intent_not_cancellable", "El link ya no está pendiente"],
  ["cupon_not_cancelled", "Mercado Pago no anuló el cupón todavía. Probá de nuevo en un rato"],
  ["no_open_shift", "No hay caja abierta"],
  ["mp_error", "Mercado Pago no respondió. Probá de nuevo en un rato"],
];

export function accountLinkErrorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e ?? "");
  const cupon = cuponErrorCopy(msg.trim());
  if (cupon) return cupon;
  for (const [code, text] of ERRORS) if (msg.includes(code)) return text;
  return msg || "No se pudo completar la operación";
}

/** ¿Es un cupón Rapipago / Pago Fácil (y no un link de Checkout Pro)? */
export const isAccountCupon = (l: Pick<AccountLink, "provider_key">) => l.provider_key === "mp_cupon";

/** Mensaje de WhatsApp con el cupón. */
export function accountCuponWhatsappMessage(p: {
  name: string;
  amount: string;
  url: string;
  where: string;
  code?: string | null;
  business?: string | null;
}): string {
  const from = p.business ? ` de ${p.business}` : "";
  const code = p.code ? ` Número para pagar: ${p.code}.` : "";
  return `Hola ${p.name}! Te paso el cupón para pagar ${p.amount} de tu cuenta corriente${from} en efectivo en ${p.where}: ${p.url}${code}`;
}

/** Mensaje de WhatsApp con el link. */
export function accountLinkWhatsappMessage(p: { name: string; amount: string; url: string; business?: string | null }): string {
  const from = p.business ? ` de ${p.business}` : "";
  return `Hola ${p.name}! Te paso el link para pagar ${p.amount} de tu cuenta corriente${from} con Mercado Pago: ${p.url}`;
}

async function edgeError(error: unknown): Promise<Error> {
  const ctx = (error as { context?: Response }).context;
  try {
    const body = ctx ? await ctx.json() : null;
    if (body?.error) return new Error(String(body.error));
  } catch {
    // sin cuerpo legible
  }
  return error instanceof Error ? error : new Error("No se pudo crear el link");
}

// Columnas de PAY-23 fuera de los tipos generados (no se regeneran).
type LooseQuery = PromiseLike<{ data: unknown; error: { message: string } | null }> & {
  eq: (c: string, v: unknown) => LooseQuery;
  order: (c: string, o: { ascending: boolean }) => LooseQuery;
  limit: (n: number) => LooseQuery;
};
type Loose = { from: (t: string) => { select: (cols: string) => LooseQuery } };

type RpcRes = { data: unknown; error: { message: string } | null };

export const accountLinkApi = {
  create: async (customerId: string, amount: number): Promise<{ intent_id: string; init_point: string }> => {
    const supabase = createClient();
    const { data, error } = await supabase.functions.invoke("mp_create_qr", {
      body: { purpose: "account_collection", customer_id: customerId, amount },
    });
    if (error) throw await edgeError(error);
    if ((data as { error?: string })?.error) throw new Error((data as { error: string }).error);
    return data as { intent_id: string; init_point: string };
  },

  list: async (customerId: string): Promise<AccountLink[]> => {
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return [];
    const db = createClient() as unknown as Loose;
    const { data, error } = await tenantScoped(
      db
        .from("mp_payment_intents")
        .select(
          "id, amount, provider_key, voucher, status, init_point, mp_payment_id, account_movement_id, account_error, created_at",
        )
        .eq("purpose", "account_collection")
        .eq("customer_id", customerId),
      tenantId,
    )
      .order("created_at", { ascending: false })
      .limit(20);
    if (error) throw error;
    return ((data ?? []) as unknown as AccountLink[]).map((r) => ({ ...r, amount: Number(r.amount) }));
  },

  // PAY-24: cupón Rapipago / Pago Fácil por la deuda (Edge mp_cupon).
  createCupon: async (
    customerId: string,
    amount: number,
    payer: MpCuponPayer,
  ): Promise<{ intent_id: string; init_point: string; voucher: MpCuponVoucher | null }> => {
    const supabase = createClient();
    const { data, error } = await supabase.functions.invoke("mp_cupon", {
      body: {
        action: "create",
        purpose: "account_collection",
        customer_id: customerId,
        amount,
        method: payer.method,
        ...(payer.email ? { email: payer.email } : {}),
        ...(payer.name ? { name: payer.name } : {}),
        ...(payer.docNumber ? { doc_number: payer.docNumber } : {}),
      },
    });
    if (error) throw await edgeError(error);
    if ((data as { error?: string })?.error) throw new Error((data as { error: string }).error);
    return data as { intent_id: string; init_point: string; voucher: MpCuponVoucher | null };
  },

  /** Re-lee el cupón en Mercado Pago (completa el cupón y sincroniza el estado). */
  cuponStatus: async (intentId: string): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase.functions.invoke("mp_cupon", { body: { action: "status", intent_id: intentId } });
    if (error) throw await edgeError(error);
  },

  /** Anula el cupón en Mercado Pago (sólo mientras no se pagó). */
  cancelCupon: async (intentId: string): Promise<void> => {
    const supabase = createClient();
    const { data, error } = await supabase.functions.invoke("mp_cupon", { body: { action: "cancel", intent_id: intentId } });
    if (error) throw await edgeError(error);
    const res = data as { error?: string; status?: string } | null;
    if (res?.error) throw new Error(res.error);
    if (res?.status === "pending") throw new Error("cupon_not_cancelled");
  },

  cancel: async (intentId: string): Promise<void> => {
    const supabase = createClient();
    const { error } = (await supabase.rpc("account_link_cancel" as never, { p_intent: intentId } as never)) as unknown as RpcRes;
    if (error) throw new Error(error.message);
  },

  retry: async (intentId: string): Promise<{ ok: boolean; error?: string }> => {
    const supabase = createClient();
    const { data, error } = (await supabase.rpc("account_link_retry" as never, { p_intent: intentId } as never)) as unknown as RpcRes;
    if (error) throw new Error(error.message);
    return (data ?? { ok: false }) as { ok: boolean; error?: string };
  },
};
