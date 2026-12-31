// PAY-25 (ADR-300): links de pago reutilizables de Mercado Pago. El alta y la
// baja van por RPC (payment_link_create / payment_link_cancel, dueño o
// encargado, con el plan); el cobro lo registra el servidor cuando mp_webhook
// verifica cada pago (un intent hijo por pago). Acá sólo se lee y se piden
// acciones.
import { createClient } from "@/lib/supabase/client";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import { tenantScoped } from "@/lib/supabase/tenantScoped";

export type PaymentLinkStatus = "active" | "exhausted" | "cancelled";
export type PaymentLinkState = "active" | "expired" | "exhausted" | "cancelled";

export type PaymentLink = {
  id: string;
  title: string;
  amount: number | null;
  max_uses: number | null;
  uses_count: number;
  paid_total: number;
  status: PaymentLinkStatus;
  expires_at: string;
  last_paid_at: string | null;
  store_id: string | null;
  created_at: string;
  deleted_at: string | null;
};

export type ReviewReason = "duplicate_payment" | "link_exhausted" | "link_expired" | "link_cancelled";

export type PaymentReview = {
  id: string;
  amount: number;
  mp_payment_id: string | null;
  purpose: string;
  link_id: string | null;
  parent_intent_id: string | null;
  review_reason: ReviewReason;
  created_at: string;
};

/** Estado efectivo (el vencimiento lo vuelve a exigir el servidor al abrir el link). */
export function paymentLinkState(
  l: Pick<PaymentLink, "status" | "expires_at" | "max_uses" | "uses_count" | "deleted_at">,
  now: Date = new Date(),
): PaymentLinkState {
  if (l.deleted_at || l.status === "cancelled") return "cancelled";
  const exp = Date.parse(l.expires_at);
  if (!Number.isFinite(exp) || exp <= now.getTime()) return "expired";
  if (l.status === "exhausted") return "exhausted";
  if (l.max_uses != null && l.uses_count >= l.max_uses) return "exhausted";
  return "active";
}

/** Estado que devuelve la Edge pública (unavailable = el negocio no tiene el plan). */
export type PublicLinkStatus = PaymentLinkState | "unavailable";

const CLOSED: Record<Exclude<PublicLinkStatus, "active">, string> = {
  expired: "Este link de pago venció.",
  exhausted: "Este link de pago ya no acepta más pagos.",
  cancelled: "Este link de pago fue anulado.",
  unavailable: "Este link de pago no está disponible.",
};

/** Mensaje de la página pública cuando el link no cobra (null = vivo). */
export function publicLinkClosedMessage(status: PublicLinkStatus | "not_found"): string | null {
  if (status === "active") return null;
  if (status === "not_found") return "No encontramos este link de pago.";
  return CLOSED[status];
}

export const PAYMENT_LINK_STATE_LABEL: Record<PaymentLinkState, string> = {
  active: "Activo",
  expired: "Vencido",
  exhausted: "Sin usos",
  cancelled: "Anulado",
};

export const PAYMENT_LINK_STATE_TONE: Record<PaymentLinkState, "success" | "neutral" | "warning" | "danger"> = {
  active: "success",
  expired: "neutral",
  exhausted: "warning",
  cancelled: "neutral",
};

export const REVIEW_REASON_LABEL: Record<ReviewReason, string> = {
  duplicate_payment: "Pagó dos veces el mismo link",
  link_exhausted: "Pago con el link sin usos",
  link_expired: "Pago con el link vencido",
  link_cancelled: "Pago con el link anulado",
};

/** "3 de 10 usos" / "3 usos" (sin tope). */
export function usesLabel(l: Pick<PaymentLink, "uses_count" | "max_uses">): string {
  const n = l.uses_count;
  if (l.max_uses == null) return n === 1 ? "1 uso" : `${n} usos`;
  return `${n} de ${l.max_uses} ${l.max_uses === 1 ? "uso" : "usos"}`;
}

/** URL pública del link. */
export function paymentLinkUrl(origin: string, id: string): string {
  return `${origin.replace(/\/+$/, "")}/pagar/l/${id}`;
}

export function paymentLinkWhatsappMessage(p: { title: string; amount: string | null; url: string; business?: string | null }): string {
  const from = p.business ? ` de ${p.business}` : "";
  const what = p.amount ? `${p.title} (${p.amount})` : p.title;
  return `Hola! Te paso el link para pagar ${what}${from} con Mercado Pago: ${p.url}`;
}

/** Vencimiento por defecto para el formulario: dentro de N días a las 23:59 (hora local). */
export function defaultExpiry(days = 30, now: Date = new Date()): string {
  const d = new Date(now.getTime() + days * 86_400_000);
  d.setHours(23, 59, 0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export type PaymentLinkForm = {
  title: string;
  openAmount: boolean;
  amount: string;
  limitUses: boolean;
  maxUses: string;
  expiresAt: string;
};

/** Validación del formulario (la base vuelve a validar todo). */
export function validatePaymentLinkForm(
  f: PaymentLinkForm,
  now: Date = new Date(),
): { ok: true; title: string; amount: number | null; maxUses: number | null; expiresAt: string } | { ok: false; error: string } {
  const title = f.title.trim();
  if (!title) return { ok: false, error: "Poné un título" };
  if (title.length > 120) return { ok: false, error: "El título es muy largo (máximo 120 caracteres)" };
  let amount: number | null = null;
  if (!f.openAmount) {
    const n = Number(f.amount);
    if (!Number.isFinite(n) || n <= 0) return { ok: false, error: "Ingresá un monto mayor a cero" };
    if (n > 99_999_999) return { ok: false, error: "El monto es demasiado alto" };
    amount = Math.round(n * 100) / 100;
  }
  let maxUses: number | null = null;
  if (f.limitUses) {
    const n = Number(f.maxUses);
    if (!Number.isInteger(n) || n < 1 || n > 100_000) return { ok: false, error: "Los usos van de 1 a 100.000" };
    maxUses = n;
  }
  const exp = new Date(f.expiresAt);
  if (!f.expiresAt || Number.isNaN(exp.getTime())) return { ok: false, error: "Elegí el vencimiento" };
  if (exp.getTime() <= now.getTime() + 5 * 60_000) return { ok: false, error: "El vencimiento tiene que ser en el futuro" };
  if (exp.getTime() > now.getTime() + 366 * 86_400_000) return { ok: false, error: "El vencimiento no puede pasar de un año" };
  return { ok: true, title, amount, maxUses, expiresAt: exp.toISOString() };
}

const ERRORS: [string, string][] = [
  ["feature_not_in_plan: links_pago", "Los links de pago no están incluidos en tu plan"],
  ["feature_not_in_plan: mercado_pago", "Mercado Pago no está incluido en tu plan"],
  ["forbidden", "Sólo el dueño o el encargado pueden manejar los links de pago"],
  ["invalid_title", "Poné un título de hasta 120 caracteres"],
  ["invalid_amount", "Ingresá un monto mayor a cero"],
  ["invalid_max_uses", "Los usos van de 1 a 100.000"],
  ["invalid_expiry", "El vencimiento tiene que ser en el futuro y antes de un año"],
  ["store_not_found", "No encontramos la sucursal"],
  ["payment_link_not_found", "El link ya estaba anulado"],
  ["review_not_found", "Ese pago ya estaba revisado"],
];

export function paymentLinkErrorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e ?? "");
  for (const [code, text] of ERRORS) if (msg.includes(code)) return text;
  return msg || "No se pudo completar la operación";
}

// Tablas / columnas de PAY-25 fuera de los tipos generados (no se regeneran).
type LooseQuery = PromiseLike<{ data: unknown; error: { message: string } | null }> & {
  eq: (c: string, v: unknown) => LooseQuery;
  not: (c: string, op: string, v: unknown) => LooseQuery;
  is: (c: string, v: unknown) => LooseQuery;
  order: (c: string, o: { ascending: boolean }) => LooseQuery;
  limit: (n: number) => LooseQuery;
};
type Loose = { from: (t: string) => { select: (cols: string) => LooseQuery } };
type RpcRes = { data: unknown; error: { message: string } | null };

const rpc = async (fn: string, args: Record<string, unknown>): Promise<unknown> => {
  const supabase = createClient();
  const { data, error } = (await supabase.rpc(fn as never, args as never)) as unknown as RpcRes;
  if (error) throw new Error(error.message);
  return data;
};

export const paymentLinksApi = {
  list: async (): Promise<PaymentLink[]> => {
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return [];
    const db = createClient() as unknown as Loose;
    const { data, error } = await tenantScoped(
      db
        .from("payment_links")
        .select("id, title, amount, max_uses, uses_count, paid_total, status, expires_at, last_paid_at, store_id, created_at, deleted_at"),
      tenantId,
    )
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw error;
    return ((data ?? []) as PaymentLink[]).map((r) => ({
      ...r,
      amount: r.amount == null ? null : Number(r.amount),
      paid_total: Number(r.paid_total),
      uses_count: Number(r.uses_count),
    }));
  },

  /** Pagos cobrados para revisar (pago duplicado o link agotado / vencido / anulado). */
  reviews: async (): Promise<PaymentReview[]> => {
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return [];
    const db = createClient() as unknown as Loose;
    const { data, error } = await tenantScoped(
      db
        .from("mp_payment_intents")
        .select("id, amount, mp_payment_id, purpose, link_id, parent_intent_id, review_reason, created_at"),
      tenantId,
    )
      .not("review_reason", "is", null)
      .is("reviewed_at", null)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw error;
    return ((data ?? []) as PaymentReview[]).map((r) => ({ ...r, amount: Number(r.amount) }));
  },

  create: async (p: { title: string; amount: number | null; maxUses: number | null; expiresAt: string; storeId?: string | null }) =>
    (await rpc("payment_link_create", {
      p_title: p.title,
      p_amount: p.amount,
      p_max_uses: p.maxUses,
      p_expires_at: p.expiresAt,
      p_store_id: p.storeId ?? null,
    })) as { ok: boolean; id: string },

  cancel: async (id: string) => {
    await rpc("payment_link_cancel", { p_link: id });
  },

  resolveReview: async (intentId: string) => {
    await rpc("mp_payment_review_resolve", { p_intent: intentId });
  },
};
