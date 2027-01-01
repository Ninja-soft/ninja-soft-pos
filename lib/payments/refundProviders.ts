// =============================================================================
// PAY-20 · Registro de medios que reintegran una devolución por el medio
// original (ADR-067, adenda): Mercado Pago, Talo, Ualá Bis, dLocal Go y
// Payway (PAY-21). PAY-22: Mobbex, Getnet, Nave y GO Cuotas se devuelven
// desde el panel del proveedor (PANEL_REFUND_PROVIDERS).
// Lógica pura para el wizard de devolución y el panel del reintegro. Sin red
// ni React.
//
// El servidor decide (return_sale_v2, provider_refund_partial,
// _provider_refundable y la Edge de cada medio); esto arma las opciones, el
// tope y los textos honestos. `partial` es espejo de provider_refund_partial().
// =============================================================================
import {
  maxMpAmount,
  mpRefundErrorMessage,
  mpRefundReceipt,
  mpRefundUnavailableReason,
  usablePayments,
  type MpRefundOptions,
  type MpRefundablePayment,
  type MpRefundStatus,
} from "@/lib/payments/mpRefund";
import { formatCurrency } from "@/lib/utils/format";

export type RefundProviderKey = "mercadopago" | "talo" | "dlocalgo" | "ualabis" | "payway";

/** Cobro reintegrable de cualquier medio (misma forma que el de MP). */
export type RefundablePayment = MpRefundablePayment;

export interface RefundProvider {
  key: RefundProviderKey;
  label: string;
  /** Edge que pide la devolución de la pata. */
  edge: "mp_refund" | "talo" | "dlocalgo" | "ualabis" | "payway";
  /** ¿Devuelve una parte del cobro? Ualá Bis y dLocal Go sólo el total. */
  partial: boolean;
  /** Plazo del medio para devolver (días desde el cobro); null = lo decide el medio. */
  windowDays: number | null;
  /** provider_key de los intents de este medio. */
  intentKeys: readonly string[];
  /** A dónde vuelve la plata (copy del wizard). */
  destination: string;
  /** ¿Se puede reintegrar este cobro en una devolución de `returnTotal`? */
  available: (payment: RefundablePayment, returnTotal: number) => { ok: true } | { ok: false; reason: string };
}

const EPS = 0.009;

function availableFor(
  p: Pick<RefundProvider, "label" | "partial" | "windowDays">,
): RefundProvider["available"] {
  return (payment, returnTotal) => {
    if (payment.expired) {
      return {
        ok: false,
        reason: p.windowDays
          ? `Pasaron más de ${p.windowDays} días desde el cobro: ${p.label} ya no permite devolverlo.`
          : `${p.label} ya no permite devolver ese cobro.`,
      };
    }
    if (Number(payment.refundable) <= EPS) return { ok: false, reason: `Ese cobro de ${p.label} ya fue reintegrado.` };
    if (!p.partial && Number(payment.refundable) > Number(returnTotal) + EPS) {
      return {
        ok: false,
        reason: `${p.label} sólo devuelve el cobro completo (${formatCurrency(payment.refundable)}) y esta devolución es de ${formatCurrency(returnTotal)}: no se puede reintegrar una parte por ${p.label}. Devolvelo en efectivo o con un vale.`,
      };
    }
    return { ok: true };
  };
}

function provider(def: Omit<RefundProvider, "available">): RefundProvider {
  return { ...def, available: availableFor(def) };
}

export const REFUND_PROVIDERS: Record<RefundProviderKey, RefundProvider> = {
  mercadopago: provider({
    key: "mercadopago",
    label: "Mercado Pago",
    edge: "mp_refund",
    partial: true,
    windowDays: 180,
    intentKeys: ["mercadopago", "mercadopago_point"],
    destination: "Vuelve a la tarjeta o cuenta con la que pagó el cliente.",
  }),
  talo: provider({
    key: "talo",
    label: "Talo",
    edge: "talo",
    partial: true,
    windowDays: null,
    intentKeys: ["talo"],
    destination: "Vuelve por transferencia a la cuenta desde la que pagó el cliente.",
  }),
  dlocalgo: provider({
    key: "dlocalgo",
    label: "dLocal Go",
    edge: "dlocalgo",
    partial: false,
    windowDays: null,
    intentKeys: ["dlocalgo"],
    destination: "Vuelve al medio con el que pagó el cliente en dLocal Go.",
  }),
  ualabis: provider({
    key: "ualabis",
    label: "Ualá Bis",
    edge: "ualabis",
    partial: false,
    windowDays: null,
    intentKeys: ["ualabis"],
    destination: "Vuelve a la tarjeta o cuenta con la que pagó el cliente en Ualá Bis.",
  }),
  // PAY-21: devolución total o parcial por la API de Payway (monto en centavos).
  payway: provider({
    key: "payway",
    label: "Payway",
    edge: "payway",
    partial: true,
    windowDays: null,
    intentKeys: ["payway"],
    destination: "Vuelve a la tarjeta con la que pagó el cliente (según el banco emisor).",
  }),
};

// ── PAY-22: medios que se devuelven desde el panel del proveedor ─────────────
// Relevamiento en docs/payments/devoluciones.md (ADR-305). Mobbex y Getnet
// documentan un endpoint de devolución: su dialecto vive en funciones puras
// (_shared/mobbexRefund.ts, _shared/getnetRefund.ts) con fixtures sintéticos,
// pero quedan `enabled: false` hasta validarlo con un caso real (no hay Edge
// que lo pida ni rama en return_sale_v2). Nave y GO Cuotas no publican una API
// de devolución: sin doc oficial no se implementa. Mientras tanto el wizard
// explica que la plata se devuelve desde el panel y la devolución de la
// mercadería sigue en efectivo o vale, como hoy.

export type PanelRefundProviderKey = "mobbex" | "getnet" | "nave" | "gocuotas";

export interface PanelRefundProvider {
  key: PanelRefundProviderKey;
  label: string;
  /** payments.method / provider_key de los cobros de este medio. */
  methods: readonly string[];
  /** ¿El proveedor documenta un endpoint de devolución? */
  api: "documented" | "none";
  /** Reintegro integrado habilitado. false hasta validarlo con un caso real. */
  enabled: false;
  /** Según la doc: ¿devuelve una parte? null = no hay API. */
  partial: boolean | null;
  /** Doc pública que respalda la fila. */
  source: string;
}

export const PANEL_REFUND_PROVIDERS: Record<PanelRefundProviderKey, PanelRefundProvider> = {
  mobbex: {
    key: "mobbex",
    label: "Mobbex",
    methods: ["mobbex"],
    api: "documented",
    enabled: false,
    partial: true,
    source: "https://mobbex.dev/devoluciones",
  },
  getnet: {
    key: "getnet",
    label: "Getnet",
    methods: ["getnet", "getnet_point"],
    api: "documented",
    enabled: false,
    partial: true,
    source: "https://docs.globalgetnet.com/en/products/online-payments/web-checkout?doc=cancell-or-refund-a-payment-wbc",
  },
  nave: {
    key: "nave",
    label: "Nave",
    methods: ["nave", "nave_point"],
    api: "none",
    enabled: false,
    partial: null,
    source: "https://wordpress.org/plugins/nave-for-woocommerce/",
  },
  gocuotas: {
    key: "gocuotas",
    label: "GO Cuotas",
    methods: ["gocuotas"],
    api: "none",
    enabled: false,
    partial: null,
    source: "https://gocuotas-api.stoplight.io/docs/gocuotas",
  },
};

/** Medio que se devuelve desde su panel para un payments.method (o null). */
export function panelRefundProviderFor(method: string | null | undefined): PanelRefundProvider | null {
  if (!method) return null;
  const m = method.toLowerCase();
  return Object.values(PANEL_REFUND_PROVIDERS).find((p) => p.methods.includes(m)) ?? null;
}

/** Texto del wizard para un medio sin reintegro integrado. */
export function panelRefundMessage(p: PanelRefundProvider): string {
  return `Se devuelve desde el panel de ${p.label}.`;
}

/** Medio del registro para el provider_key de un intent o una pata (o null). */
export function refundProviderFor(key: string | null | undefined): RefundProvider | null {
  if (!key) return null;
  return Object.values(REFUND_PROVIDERS).find((p) => p.intentKeys.includes(key)) ?? null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Tope de la pata: los que devuelven una parte, hasta lo devuelto y lo
 * disponible; los de cobro completo, el cobro entero si entra en lo devuelto
 * (si no, 0: no se ofrece).
 */
export function maxRefundAmount(p: RefundProvider, returnTotal: number, payment: RefundablePayment | null | undefined): number {
  if (!payment) return 0;
  if (p.partial) return maxMpAmount(returnTotal, payment);
  const all = round2(Number(payment.refundable) || 0);
  return all > 0 && all <= round2(Number(returnTotal) || 0) + EPS ? all : 0;
}

/** Opciones de Talo / Ualá Bis / dLocal Go (RPC provider_refund_options). */
export interface ProviderRefundOptions {
  feature: boolean;
  is_supervisor: boolean;
  providers: Partial<Record<Exclude<RefundProviderKey, "mercadopago">, boolean>>;
  payments: RefundablePayment[];
}

export interface RefundChoice {
  provider: RefundProvider;
  payment: RefundablePayment;
  max: number;
}

export interface RefundChoices {
  /** Cobros que se pueden reintegrar en esta devolución. */
  choices: RefundChoice[];
  /** Por qué no se ofrecen los otros (sin repetir). */
  reasons: string[];
  /** Quien opera es supervisor (no pide PIN). */
  isSupervisor: boolean;
}

/**
 * Junta los cobros reintegrables de todos los medios de la venta para una
 * devolución de `returnTotal`: los que se ofrecen y, de los que no, por qué.
 */
export function buildRefundChoices(
  mp: MpRefundOptions | null | undefined,
  other: ProviderRefundOptions | null | undefined,
  returnTotal: number,
  /** PAY-22: payments.method de la venta (medios que se devuelven desde su panel). */
  saleMethods: readonly (string | null | undefined)[] = [],
): RefundChoices {
  const choices: RefundChoice[] = [];
  const reasons: string[] = [];
  const push = (r: string | null) => {
    if (r && !reasons.includes(r)) reasons.push(r);
  };

  // Mercado Pago: sus propias reglas (ajuste del dueño, plazo de 180 días).
  const mpP = REFUND_PROVIDERS.mercadopago;
  if (mp && mp.feature && mp.enabled) {
    for (const pay of usablePayments(mp)) {
      const max = maxRefundAmount(mpP, returnTotal, pay);
      if (max > 0) choices.push({ provider: mpP, payment: pay, max });
    }
  }
  push(mpRefundUnavailableReason(mp));

  for (const pay of other?.payments ?? []) {
    const p = refundProviderFor(pay.provider_key);
    if (!p || p.key === "mercadopago") continue;
    if (!other?.feature) {
      push(`Tu plan no incluye el reintegro por ${p.label}.`);
      continue;
    }
    if (other.providers[p.key as Exclude<RefundProviderKey, "mercadopago">] !== true) {
      push(`Tu plan no incluye ${p.label}: no se puede reintegrar por ahí.`);
      continue;
    }
    const a = p.available(pay, returnTotal);
    if (!a.ok) {
      push(a.reason);
      continue;
    }
    choices.push({ provider: p, payment: pay, max: maxRefundAmount(p, returnTotal, pay) });
  }

  // PAY-22: sin reintegro integrado (Mobbex, Getnet, Nave, GO Cuotas).
  for (const m of saleMethods) {
    const p = panelRefundProviderFor(m);
    if (p && !p.enabled) push(panelRefundMessage(p));
  }

  return {
    choices,
    reasons,
    isSupervisor: Boolean(mp?.is_supervisor || other?.is_supervisor),
  };
}

/**
 * ¿Se ofrece pasar la pata a efectivo o vale? Espejo de mp_refund_fallback:
 * con Talo, Ualá Bis o dLocal Go no, si la plata del medio pudo haber salido
 * (el medio dice que ya se devolvió, o la pata quedó para revisar). El
 * servidor además mira la fila del medio enlazada a la pata.
 */
export function refundFallbackAllowed(r: { status: MpRefundStatus; error_code: string | null; provider_key?: string | null }): boolean {
  if (r.status !== "failed" && r.status !== "pending") return false;
  const p = refundProviderFor(r.provider_key) ?? REFUND_PROVIDERS.mercadopago;
  if (p.key === "mercadopago") return true;
  return !/(exceed|nothing_to_refund|already|needs_review|stale_processing)/i.test(r.error_code ?? "");
}

// ── Textos por medio ─────────────────────────────────────────────────────────

const STATUS_COPY: Record<MpRefundStatus, { label: (l: string) => string; tone: "success" | "warning" | "danger" | "neutral" }> = {
  pending: { label: (l) => `Por enviar a ${l}`, tone: "warning" },
  processing: { label: (l) => `Enviando a ${l}`, tone: "warning" },
  approved: { label: (l) => `Reintegrado por ${l}`, tone: "success" },
  in_process: { label: (l) => `${l} lo está procesando`, tone: "success" },
  failed: { label: (l) => `${l} no pudo`, tone: "danger" },
  error: { label: (l) => `Sin respuesta de ${l}`, tone: "warning" },
  fallback: { label: () => "Reintegrado en efectivo o vale", tone: "neutral" },
};

export function refundStatusLabel(
  status: MpRefundStatus,
  p: RefundProvider = REFUND_PROVIDERS.mercadopago,
): { label: string; tone: "success" | "warning" | "danger" | "neutral" } {
  const c = STATUS_COPY[status] ?? STATUS_COPY.pending;
  return { label: c.label(p.label), tone: c.tone };
}

/** Mensaje honesto de un error del medio o del servidor. */
export function refundErrorMessage(code: string | null | undefined, p: RefundProvider = REFUND_PROVIDERS.mercadopago): string {
  if (p.key === "mercadopago") return mpRefundErrorMessage(code);
  const l = p.label;
  const map: Record<string, string> = {
    provider_refund_full_only: `${l} sólo devuelve el cobro completo: no se puede reintegrar una parte.`,
    needs_review: `No sabemos si ${l} hizo la devolución. Revisalo en ${l} antes de reintentar: no se paga en efectivo ni con vale para no devolver dos veces.`,
    refund_needs_review: `${l} pudo haber devuelto esa plata: revisalo en ${l}. No se paga en efectivo ni con vale para no devolver dos veces.`,
    stale_processing: `El pedido a ${l} quedó sin respuesta. Reintentá: antes de volver a pedirlo se revisa si ya salió.`,
    exceed: `${l} dice que ese cobro ya fue devuelto en parte o por completo. Revisalo en ${l}: no se paga en efectivo ni con vale.`,
    full_only: `${l} sólo devuelve el cobro completo: no se puede reintegrar una parte.`,
    already_refunded: `${l} dice que ese cobro ya fue devuelto o anulado. Revisalo en ${l}: no se paga en efectivo ni con vale.`,
    payment_not_found: `${l} no encuentra ese cobro (puede haberse cobrado en otro ambiente). Revisalo en ${l}.`,
    provider_refund_reason_required: `Elegí el motivo de la devolución para reintegrar por ${l}.`,
    provider_payment_not_refundable: `Ese cobro no se puede reintegrar por ${l}.`,
    provider_amount_exceeds_refundable: "El monto supera lo que queda por reintegrar de ese cobro.",
    amount_exceeds_refundable: `${l} dice que ese cobro ya fue devuelto en parte o por completo. Revisalo en ${l}: no se paga en efectivo ni con vale.`,
    mp_amount_exceeds_return: `El monto por ${l} no puede ser mayor que lo devuelto.`,
    "feature_not_in_plan: reintegro_mp": `Tu plan no incluye el reintegro por ${l}.`,
    feature_not_in_plan: `Tu plan no incluye el reintegro por ${l}.`,
    payment_method_not_allowed: `Tu plan no incluye ${l}.`,
    refund_in_progress: `Ya hay una devolución en curso de ese cobro en ${l}. Esperá y reintentá.`,
    in_progress: `Ya se está enviando a ${l}. Esperá unos segundos.`,
    not_refundable: `${l} no permite devolver ese cobro.`,
    not_paid: `${l} todavía no registra ese pago como cobrado.`,
    intent_mismatch: "El reintegro no corresponde a ese cobro.",
    no_email: "Tu usuario no tiene email: Talo lo pide para registrar quién hace la devolución.",
    not_connected: `La cuenta de ${l} con la que se cobró no está conectada.`,
    retry_: `${l} no respondió. No sabemos si hizo la devolución: reintentá (no se duplica).`,
    refund_not_fallbackable: "Ese reintegro ya no se puede pasar a efectivo o vale.",
    forbidden: "No tenés permiso para esta acción.",
  };
  const generic = `${l} no pudo hacer la devolución. Podés reintentar o devolverlo en efectivo o con un vale.`;
  if (!code) return generic;
  const key = Object.keys(map)
    .sort((a, b) => b.length - a.length)
    .find((k) => code.includes(k));
  return (key && map[key]) || generic;
}

/**
 * Datos del reintegro para el comprobante de devolución: sólo cuando el medio
 * lo aceptó y hay una referencia.
 */
export function refundReceipt(
  r: { amount: number; status: MpRefundStatus; mp_refund_id: string | null } | null | undefined,
  p: RefundProvider = REFUND_PROVIDERS.mercadopago,
): { title: string; id: string; amount: number; note: string } | null {
  if (p.key === "mercadopago") return mpRefundReceipt(r);
  if (!r || !r.mp_refund_id) return null;
  if (r.status !== "approved" && r.status !== "in_process") return null;
  return {
    title: `Reintegro por ${p.label}`,
    id: String(r.mp_refund_id),
    amount: round2(Number(r.amount) || 0),
    note: r.status === "approved" ? "Se acredita según el banco o la billetera del cliente." : `${p.label} lo está procesando.`,
  };
}
