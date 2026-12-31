// =============================================================================
// _shared/processorData.ts: datos de un cobro según el procesador (ADR-061).
//
// Normaliza la respuesta de cada API (Mercado Pago, Payway, Nave, GO Cuotas,
// Clover, Getnet y, desde PAY-11, Mobbex, MODO, Pagos360, Ualá Bis, Viumi,
// Talo, dLocal Go y Directo) a una forma única que muestra el detalle de la venta
// ("Datos del procesador") y que usa la conciliación de procesadores
// (settlement_lines). Comisiones, impuestos, neto, fecha de acreditación,
// cuotas, tarjeta, pagador y línea de tiempo.
//
// Archivo PURO y SIN imports: lo usan las Edge Functions (Deno), Vitest y el
// front (`@/supabase/functions/_shared/processorData`). No agregar imports.
// =============================================================================

type Obj = Record<string, unknown>;

export type ProcessorFeeKind = "fee" | "tax" | "financing" | "other";

export interface ProcessorFee {
  label: string;
  amount: number;
  kind: ProcessorFeeKind;
  /**
   * Nombre original del concepto en la API (p. ej. el `name` de
   * charges_details de Mercado Pago). Lo usa la clasificación de
   * retenciones sufridas (ADR-095) junto con la etiqueta.
   */
  code?: string;
}

export interface ProcessorTimelineEvent {
  at: string;
  label: string;
}

export interface ProcessorPaymentData {
  provider: string;
  external_id: string | null;
  order_id: string | null;
  external_reference: string | null;
  /** Estado del procesador en minúsculas (approved, refunded, rejected...). */
  status: string;
  status_detail: string | null;
  status_label: string;
  operation_at: string | null;
  approved_at: string | null;
  /** Fecha de acreditación (MP money_release_date). */
  release_date: string | null;
  /** true = el dinero ya está disponible. null = el procesador no lo informa. */
  released: boolean | null;
  gross: number | null;
  fee_total: number;
  taxes_total: number;
  net: number | null;
  refunded: number;
  currency: string | null;
  installments: number | null;
  installment_amount: number | null;
  payment_method: string | null;
  payment_type: string | null;
  card: { brand: string | null; last4: string | null; first6: string | null; holder: string | null } | null;
  authorization: string | null;
  lote: string | null;
  cupon: string | null;
  comercio: string | null;
  terminal: string | null;
  pos_id: string | null;
  store_ext_id: string | null;
  payer: { email: string | null; name: string | null; doc: string | null } | null;
  fees: ProcessorFee[];
  timeline: ProcessorTimelineEvent[];
}

// ── helpers ──────────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj | null => (isObj(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function str(v: unknown): string | null {
  if (typeof v === "string") {
    const t = v.trim();
    return t ? t : null;
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

export function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

const last4Of = (v: unknown): string | null => {
  const s = str(v)?.replace(/\D/g, "") ?? "";
  return s.length >= 4 ? s.slice(-4) : null;
};

function isoOrNull(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const BRAND_LABEL: Record<string, string> = {
  visa: "Visa",
  debvisa: "Visa",
  master: "Mastercard",
  mastercard: "Mastercard",
  debmaster: "Mastercard",
  mc: "Mastercard",
  amex: "American Express",
  american_express: "American Express",
  cabal: "Cabal",
  debcabal: "Cabal",
  naranja: "Naranja",
  maestro: "Maestro",
  argencard: "Argencard",
  cencosud: "Cencosud",
  diners: "Diners",
  tarshop: "Tarjeta Shopping",
  account_money: "Dinero en cuenta",
  consumer_credits: "Mercado Crédito",
};

export function brandLabel(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  return BRAND_LABEL[s.toLowerCase()] ?? s.charAt(0).toUpperCase() + s.slice(1);
}

const PAYMENT_TYPE_LABEL: Record<string, string> = {
  credit_card: "Crédito",
  debit_card: "Débito",
  prepaid_card: "Prepaga",
  account_money: "Dinero en cuenta",
  ticket: "Efectivo (cupón)",
  bank_transfer: "Transferencia",
  digital_currency: "Mercado Crédito",
  digital_wallet: "Billetera",
  credit: "Crédito",
  debit: "Débito",
  card: "Tarjeta",
};

export function paymentTypeLabel(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  return PAYMENT_TYPE_LABEL[s.toLowerCase()] ?? s;
}

const STATUS_LABEL: Record<string, string> = {
  approved: "Aprobado",
  accredited: "Aprobado",
  authorized: "Autorizado",
  pending: "Pendiente",
  in_process: "En proceso",
  in_mediation: "En disputa",
  rejected: "Rechazado",
  cancelled: "Cancelado",
  annulled: "Anulado",
  voided: "Anulado",
  refunded: "Devuelto",
  partially_refunded: "Devuelto en parte",
  charged_back: "Contracargo",
  expired: "Vencido",
  unknown: "Sin dato",
};

export function statusLabel(v: unknown): string {
  const s = (str(v) ?? "unknown").toLowerCase();
  return STATUS_LABEL[s] ?? s;
}

function empty(provider: string): ProcessorPaymentData {
  return {
    provider,
    external_id: null,
    order_id: null,
    external_reference: null,
    status: "unknown",
    status_detail: null,
    status_label: statusLabel("unknown"),
    operation_at: null,
    approved_at: null,
    release_date: null,
    released: null,
    gross: null,
    fee_total: 0,
    taxes_total: 0,
    net: null,
    refunded: 0,
    currency: null,
    installments: null,
    installment_amount: null,
    payment_method: null,
    payment_type: null,
    card: null,
    authorization: null,
    lote: null,
    cupon: null,
    comercio: null,
    terminal: null,
    pos_id: null,
    store_ext_id: null,
    payer: null,
    fees: [],
    timeline: [],
  };
}

/**
 * `estimateNet: false` (PAY-11): el neto queda null si el procesador no lo
 * informa ni informa comisiones (nunca se estima un neto = bruto).
 */
function finish(d: ProcessorPaymentData, opts: { estimateNet?: boolean } = {}): ProcessorPaymentData {
  const estimate = opts.estimateNet ?? true;
  d.fee_total = round2(d.fees.filter((f) => f.kind !== "tax").reduce((a, f) => a + f.amount, 0));
  d.taxes_total = round2(d.fees.filter((f) => f.kind === "tax").reduce((a, f) => a + f.amount, 0));
  if (d.net == null && d.gross != null && (d.fees.length > 0 || (estimate && d.status === "approved"))) {
    d.net = round2(d.gross - d.refunded - d.fee_total - d.taxes_total);
  }
  d.status_label = statusLabel(d.status);
  d.timeline = d.timeline
    .filter((e) => e.at)
    .sort((a, b) => a.at.localeCompare(b.at));
  return d;
}

// ── Mercado Pago (GET /v1/payments/{id} y /v1/payments/search) ───────────────

const MP_FEE_LABEL: Record<string, string> = {
  mercadopago_fee: "Comisión de Mercado Pago",
  financing_fee: "Costo de financiación (cuotas)",
  application_fee: "Comisión de la aplicación",
  shipping_fee: "Envío",
  coupon_fee: "Cupón de descuento",
  discount_fee: "Descuento",
};

/** Comisiones e impuestos a cargo del vendedor (charges_details o fee_details). */
export function mpFees(p: Obj): ProcessorFee[] {
  const out: ProcessorFee[] = [];
  const charges = arr(p.charges_details);
  if (charges.length > 0) {
    for (const c of charges.map(obj)) {
      if (!c) continue;
      const accounts = obj(c.accounts);
      // Sólo lo que paga el cobrador (el vendedor), no el comprador.
      if (accounts && str(accounts.from) && str(accounts.from) !== "collector") continue;
      const amounts = obj(c.amounts);
      const original = num(amounts?.original) ?? num(c.amount) ?? 0;
      const refunded = num(amounts?.refunded) ?? 0;
      const amount = round2(original - refunded);
      if (amount === 0) continue;
      const type = (str(c.type) ?? "").toLowerCase();
      const name = str(c.name) ?? type;
      const kind: ProcessorFeeKind =
        type === "tax" ? "tax" : /financ/i.test(name) ? "financing" : type === "fee" ? "fee" : "other";
      out.push({ label: mpChargeLabel(name, kind), amount, kind, ...(kind === "tax" && name ? { code: name } : {}) });
    }
    return out;
  }
  for (const f of arr(p.fee_details).map(obj)) {
    if (!f) continue;
    const payer = str(f.fee_payer);
    if (payer && payer !== "collector") continue;
    const amount = num(f.amount) ?? 0;
    if (amount === 0) continue;
    const type = str(f.type) ?? "fee";
    out.push({
      label: MP_FEE_LABEL[type] ?? type,
      amount: round2(amount),
      kind: type === "financing_fee" ? "financing" : "fee",
    });
  }
  // Impuestos informados aparte (retenciones de IIBB, etc.).
  const taxes = num(p.taxes_amount);
  if (taxes && taxes > 0) out.push({ label: "Impuestos y retenciones", amount: round2(taxes), kind: "tax" });
  return out;
}

function mpChargeLabel(name: string, kind: ProcessorFeeKind): string {
  const n = name.toLowerCase();
  if (n.includes("mercadopago_fee") || n === "mp_fee" || n.includes("meli_fee")) return "Comisión de Mercado Pago";
  if (n.includes("financing")) return "Costo de financiación (cuotas)";
  if (n.includes("iibb") || n.includes("ingresos_brutos")) return "Retención de Ingresos Brutos";
  if (n.includes("iva")) return "IVA sobre la comisión";
  if (n.includes("ganancias")) return "Retención de Ganancias";
  if (n.includes("debitos_creditos") || n.includes("ley_25413") || n.includes("impuesto_cheque")) {
    return "Impuesto a los débitos y créditos";
  }
  if (kind === "tax") return `Impuesto (${name})`;
  return name.replace(/_/g, " ");
}

export function normalizeMpPayment(raw: unknown, now: Date = new Date()): ProcessorPaymentData {
  const d = empty("mercadopago");
  const p = obj(raw);
  if (!p) return d;
  d.external_id = str(p.id);
  d.order_id = str(obj(p.order)?.id);
  d.external_reference = str(p.external_reference);
  d.status = (str(p.status) ?? "unknown").toLowerCase();
  d.status_detail = str(p.status_detail);
  d.operation_at = isoOrNull(p.date_created);
  d.approved_at = isoOrNull(p.date_approved);
  d.release_date = isoOrNull(p.money_release_date);
  const relStatus = (str(p.money_release_status) ?? "").toLowerCase();
  d.released =
    relStatus === "released"
      ? true
      : relStatus === "pending" || relStatus === "rejected"
        ? false
        : d.release_date
          ? Date.parse(d.release_date) <= now.getTime()
          : null;
  d.gross = num(p.transaction_amount);
  d.refunded = round2(num(p.transaction_amount_refunded) ?? 0);
  d.currency = str(p.currency_id);
  d.installments = num(p.installments);
  const td = obj(p.transaction_details);
  d.installment_amount = num(td?.installment_amount);
  d.payment_method = str(p.payment_method_id);
  d.payment_type = str(p.payment_type_id);
  const card = obj(p.card);
  const holder = obj(card?.cardholder);
  if (card && (card.last_four_digits || card.first_six_digits)) {
    d.card = {
      brand: brandLabel(p.payment_method_id),
      last4: last4Of(card.last_four_digits),
      first6: str(card.first_six_digits),
      holder: str(holder?.name),
    };
  }
  d.authorization = str(p.authorization_code);
  d.pos_id = str(p.pos_id);
  d.store_ext_id = str(p.store_id);
  const poi = obj(p.point_of_interaction);
  const device = obj(obj(poi?.transaction_data)?.device) ?? obj(poi?.device);
  d.terminal = str(device?.serial_number) ?? str(obj(p.metadata)?.terminal_id) ?? null;
  const payer = obj(p.payer);
  const ident = obj(payer?.identification);
  if (payer && (payer.email || payer.first_name || ident?.number)) {
    d.payer = {
      email: str(payer.email),
      name: [str(payer.first_name), str(payer.last_name)].filter(Boolean).join(" ") || null,
      doc: ident?.number ? `${str(ident.type) ?? "Doc"} ${str(ident.number)}` : null,
    };
  }
  d.fees = mpFees(p);
  const netReceived = num(td?.net_received_amount);
  // MP informa 0 en pagos que no son aprobados; ahí se calcula.
  d.net = netReceived && netReceived > 0 ? round2(netReceived) : null;
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: "Creado en el procesador" });
  if (d.approved_at) d.timeline.push({ at: d.approved_at, label: "Aprobado" });
  for (const r of arr(p.refunds).map(obj)) {
    const at = isoOrNull(r?.date_created);
    if (at) d.timeline.push({ at, label: `Devolución de ${num(r?.amount) ?? ""}`.trim() });
  }
  if (d.release_date) {
    d.timeline.push({
      at: d.release_date,
      label: d.released ? "Dinero acreditado" : "Acreditación prevista",
    });
  }
  const last = isoOrNull(p.date_last_updated);
  if (last && d.status !== "approved") d.timeline.push({ at: last, label: statusLabel(d.status) });
  return finish(d);
}

// ── Payway (GET /api/v2/payments/{id}) ───────────────────────────────────────
// Montos en centavos. La API de pagos no informa aranceles ni fecha de
// acreditación: esos datos llegan con la liquidación (importación de archivo).

export function normalizePaywayPayment(raw: unknown): ProcessorPaymentData {
  const d = empty("payway");
  const p = obj(raw);
  if (!p) return d;
  const sd = obj(p.status_details);
  d.external_id = str(p.id);
  d.external_reference = str(p.site_transaction_id);
  d.status = (str(p.status) ?? "unknown").toLowerCase();
  d.status_detail = str(obj(obj(sd?.error)?.reason)?.description);
  d.operation_at = isoOrNull(p.date);
  if (d.status === "approved" || d.status === "accredited") d.approved_at = d.operation_at;
  const cents = num(p.amount);
  d.gross = cents != null ? round2(cents / 100) : null;
  d.currency = str(p.currency)?.toUpperCase() ?? null;
  d.installments = num(p.installments);
  d.payment_type = str(p.payment_type);
  d.payment_method = str(p.card_brand) ?? str(p.payment_method_id);
  const cardData = obj(p.card_data);
  const last4 = last4Of(cardData?.card_number) ?? last4Of(p.last_four_digits);
  d.card = {
    brand: brandLabel(p.card_brand),
    last4,
    first6: str(p.bin),
    holder: str(obj(cardData?.card_holder)?.name) ?? null,
  };
  d.authorization = str(sd?.card_authorization_code);
  d.cupon = str(sd?.ticket);
  const est = str(p.establishment_name);
  d.comercio = est && /^\d+$/.test(est) ? est : null;
  d.store_ext_id = str(p.site_id);
  const refunds = arr(p.refunds)
    .map(obj)
    .reduce((a, r) => a + (num(r?.amount) ?? 0), 0);
  d.refunded = refunds > 0 ? round2(refunds / 100) : d.status === "annulled" && d.gross ? d.gross : 0;
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: statusLabel(d.status) });
  return finish(d);
}

// ── Nave (GET /integrations/payments/{id}) ───────────────────────────────────

export function normalizeNavePayment(raw: unknown): ProcessorPaymentData {
  const d = empty("nave");
  const p = obj(raw);
  if (!p) return d;
  const st = obj(p.status);
  const status = (str(st?.name) ?? str(p.status) ?? "unknown").toLowerCase();
  d.status = status;
  d.status_detail = str(st?.reason_name);
  d.external_id = str(p.id);
  d.external_reference = str(p.external_payment_id);
  d.order_id = str(obj(p.payment_request)?.id);
  d.operation_at = isoOrNull(p.created_at) ?? isoOrNull(p.creation_date);
  if (status === "approved") d.approved_at = isoOrNull(st?.date) ?? d.operation_at;
  const amount = obj(p.amount);
  d.gross = num(amount?.value) ?? num(p.amount) ?? num(obj(p.transactions)?.amount);
  d.currency = str(amount?.currency);
  const pm = obj(p.payment_method);
  d.payment_type = str(pm?.card_type)?.toLowerCase() ?? str(pm?.type);
  d.payment_method = str(pm?.brand) ?? str(pm?.name);
  d.installments = num(pm?.installments) ?? num(p.installments);
  if (pm && (pm.last_four_digits || pm.card_last_four || pm.brand)) {
    d.card = {
      brand: brandLabel(pm.brand),
      last4: last4Of(pm.last_four_digits ?? pm.card_last_four),
      first6: str(pm.bin),
      holder: null,
    };
  }
  d.authorization = str(pm?.authorization_code) ?? str(p.authorization_code);
  d.lote = str(pm?.batch_number) ?? str(p.batch_number);
  d.cupon = str(pm?.ticket_number) ?? str(p.ticket_number);
  d.terminal = str(obj(p.point_of_sale)?.terminal_id) ?? str(p.terminal_id);
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: "Creado en el procesador" });
  if (d.approved_at) d.timeline.push({ at: d.approved_at, label: "Aprobado" });
  return finish(d);
}

// ── GO Cuotas (GET /api_redirect/v1/orders/{id}) ─────────────────────────────

export function normalizeGoCuotasOrder(raw: unknown): ProcessorPaymentData {
  const d = empty("gocuotas");
  const o = obj(raw);
  if (!o) return d;
  d.external_id = str(o.id);
  d.order_id = str(o.id);
  d.external_reference = str(o.order_reference_id);
  const status = (str(o.status) ?? "unknown").toLowerCase();
  d.status = status === "delivered" || status === "approved" ? "approved" : status;
  d.status_detail = str(o.status);
  d.operation_at = isoOrNull(o.created_at);
  d.approved_at = isoOrNull(o.delivered_at) ?? (d.status === "approved" ? d.operation_at : null);
  const cents = num(o.amount_in_cents);
  d.gross = cents != null ? round2(cents / 100) : num(o.amount);
  d.installments = num(o.number_of_installments) ?? num(o.installments);
  d.payment_type = "credit";
  d.payment_method = "gocuotas";
  const card = obj(o.card);
  if (card) d.card = { brand: brandLabel(card.brand), last4: last4Of(card.last_four ?? card.last4), first6: null, holder: null };
  const customer = obj(o.customer);
  if (customer) d.payer = { email: str(customer.email), name: str(customer.name), doc: str(customer.dni) };
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: "Orden creada" });
  if (d.approved_at) d.timeline.push({ at: d.approved_at, label: "Aprobada" });
  return finish(d);
}

// ── Clover (GET /v3/merchants/{mId}/payments/{id}?expand=tender,cardTransaction)

export function normalizeCloverPayment(raw: unknown): ProcessorPaymentData {
  const d = empty("fiserv");
  const wrap = obj(raw);
  const p = obj(wrap?.payment) ?? wrap;
  if (!p) return d;
  d.external_id = str(p.id);
  d.external_reference = str(p.externalPaymentId);
  const result = (str(p.result) ?? "unknown").toUpperCase();
  d.status = result === "SUCCESS" ? "approved" : result === "VOIDED" ? "voided" : result === "FAIL" ? "rejected" : result.toLowerCase();
  d.operation_at = typeof p.createdTime === "number" ? new Date(p.createdTime).toISOString() : isoOrNull(p.createdTime);
  if (d.status === "approved") d.approved_at = d.operation_at;
  const cents = num(p.amount);
  d.gross = cents != null ? round2(cents / 100) : null;
  const tip = num(p.tipAmount);
  if (tip && d.gross != null) d.gross = round2(d.gross + tip / 100);
  const ct = obj(p.cardTransaction);
  if (ct) {
    d.card = { brand: brandLabel(ct.cardType), last4: last4Of(ct.last4), first6: str(ct.first6), holder: str(ct.cardholderName) };
    d.authorization = str(ct.authCode);
    d.payment_type = str(ct.type)?.toLowerCase() ?? null;
    const extra = obj(ct.extra);
    d.lote = str(extra?.batchNumber) ?? null;
    d.cupon = str(ct.referenceId) ?? null;
  }
  d.payment_method = str(obj(p.tender)?.label);
  d.terminal = str(obj(p.device)?.id);
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: statusLabel(d.status) });
  return finish(d);
}

// ── Getnet (GET /api/v2/orders/{id}) ─────────────────────────────────────────

// Web Checkout (ADR-065): GET /payment-intent/{id}. Montos en centavos; la
// tarjeta sale del intento aprobado de records[].
function normalizeGetnetIntent(root: Record<string, unknown>): ProcessorPaymentData {
  const d = empty("getnet");
  d.external_id = str(root.payment_intent_id);
  d.order_id = str(root.order_id) ?? d.external_id;
  const status = (str(root.status) ?? "unknown").toLowerCase();
  d.status = status === "paid" ? "approved" : status;
  d.status_detail = str(root.status);
  const pay = obj(root.payment);
  const cents = num(pay?.amount);
  d.gross = cents === null ? null : cents / 100;
  d.currency = str(pay?.currency);
  const ok = arr(root.records)
    .map((r) => obj(obj(r)?.payment))
    .filter((p): p is Record<string, unknown> => Boolean(p))
    .find((p) => ["authorized", "approved"].includes((str(obj(p.result)?.status) ?? "").toLowerCase()));
  const src = ok ?? pay;
  if (src) {
    d.installments = num(obj(src.installment)?.number);
    d.payment_method = str(src.method);
    d.authorization = str(obj(src.result)?.authorization_code);
    d.operation_at = isoOrNull(obj(src.result)?.transaction_datetime);
    d.card = src.last_four_digits
      ? { brand: brandLabel(src.brand), last4: last4Of(src.last_four_digits), first6: null, holder: null }
      : null;
  }
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: statusLabel(d.status) });
  return finish(d);
}

// Checkout API (ADR-069): GET /dpm/hub-payment-info/v1/payments/info/{id}.
// Estados en mayúscula (APPROVED, DENIED…); montos en centavos.
function normalizeGetnetApiPayment(root: Record<string, unknown>): ProcessorPaymentData {
  const d = empty("getnet");
  d.external_id = str(root.payment_id);
  d.order_id = str(root.order_id) ?? d.external_id;
  const status = (str(root.status) ?? "unknown").toUpperCase();
  d.status = ["APPROVED", "CAPTURED", "PAID"].includes(status)
    ? "approved"
    : status === "DENIED"
      ? "rejected"
      : status.toLowerCase();
  d.status_detail = str(root.status);
  const pay = obj(root.payment);
  const cents = num(pay?.amount) ?? num(root.amount);
  d.gross = cents === null ? null : round2(cents / 100);
  d.currency = str(root.currency) ?? str(pay?.currency);
  d.installments = num(pay?.number_installments);
  d.payment_method = str(pay?.payment_method) ?? str(root.payment_method);
  d.authorization = str(root.authorization_code);
  const brand = str(root.brand) ?? str(obj(pay?.card)?.brand);
  d.card = brand ? { brand: brandLabel(brand), last4: null, first6: null, holder: null } : null;
  d.operation_at = isoOrNull(root.authorized_at) ?? isoOrNull(root.received_at);
  if (d.status === "approved") d.approved_at = d.operation_at;
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: statusLabel(d.status) });
  return finish(d);
}

export function normalizeGetnetOrder(raw: unknown): ProcessorPaymentData {
  const d = empty("getnet");
  const root = obj(raw);
  if (root && str(root.payment_intent_id)) return normalizeGetnetIntent(root);
  if (root && str(root.payment_id) && !obj(root.data)) return normalizeGetnetApiPayment(root);
  const o = obj(root?.data) ?? root;
  if (!o) return d;
  const attrs = obj(o.attributes) ?? o;
  d.external_id = str(o.id) ?? str(attrs.uuid);
  d.order_id = d.external_id;
  d.external_reference = str(attrs.external_reference) ?? str(attrs.reference);
  const status = (str(attrs.status) ?? "unknown").toLowerCase();
  d.status = ["paid", "approved", "success"].includes(status) ? "approved" : status;
  d.status_detail = str(attrs.status);
  d.operation_at = isoOrNull(attrs.created_at) ?? isoOrNull(attrs.createdAt);
  const amount = obj(attrs.amount);
  d.gross = num(amount?.value) ?? num(attrs.amount);
  d.currency = str(amount?.currency) ?? str(attrs.currency);
  const payment = obj(arr(attrs.payments)[0]) ?? obj(attrs.payment);
  if (payment) {
    d.installments = num(payment.installments);
    d.payment_method = str(payment.brand) ?? str(payment.payment_method);
    d.authorization = str(payment.authorization_code);
    d.card = payment.last_four ? { brand: brandLabel(payment.brand), last4: last4Of(payment.last_four), first6: null, holder: null } : null;
  }
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: "Orden creada" });
  return finish(d);
}

// ── PAY-11: medios que faltaban ──────────────────────────────────────────────
// Sólo leen campos que ya leen las Edge de cobro o que figuran en la doc
// pública citada en los fixtures de contrato (tests/fixtures/payments/). Lo que
// el proveedor no informa queda null: nunca se estima (sin neto = bruto). De la
// tarjeta sólo se guardan la marca y los últimos 4 (sin BIN, PAN ni titular) y
// no se guarda el pagador.

const upper = (v: unknown) => (str(v) ?? "").toUpperCase();

/** Fecha que puede venir como ISO o como epoch en milisegundos. */
function dateOrNull(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return new Date(v).toISOString();
  return isoOrNull(v);
}

function onlyBrandAndLast4(brand: unknown, last4Source: unknown): ProcessorPaymentData["card"] {
  const b = brandLabel(brand);
  const l4 = last4Of(last4Source);
  return b || l4 ? { brand: b, last4: l4, first6: null, holder: null } : null;
}

// Mobbex: GET /p/operations/{uid} → data.transaction.payment; webhook →
// data.payment; listado por reference → docs[] planos (status string, uid).
// Códigos 200/300/301 aprobado; 0-3, 100 y 210 en curso; el resto rechazado
// (mismo criterio que _shared/mobbex.ts). `requestedTotal` es lo que pidió el
// checkout; `total` puede sumar la financiación que paga el comprador.
const MOBBEX_APPROVED = new Set([200, 300, 301]);
const MOBBEX_PENDING = new Set([0, 1, 2, 3, 100, 210]);

function pickMobbexOperation(raw: unknown): Obj | null {
  const root = obj(raw);
  if (!root) return null;
  const data = obj(root.data) ?? root;
  const docs = arr(data.docs).map(obj).filter((o): o is Obj => o !== null);
  if (docs.length > 0) {
    const code = (o: Obj) => num(obj(o.status)?.code ?? o.status);
    return docs.find((o) => MOBBEX_APPROVED.has(code(o) ?? -1)) ?? docs[0] ?? null;
  }
  const tx = obj(data.transaction);
  for (const c of [obj(tx?.payment), obj(data.payment), data]) {
    if (c && (c.status !== undefined || c.total !== undefined || c.reference !== undefined)) return c;
  }
  return null;
}

export function normalizeMobbexOperation(raw: unknown): ProcessorPaymentData {
  const d = empty("mobbex");
  const op = pickMobbexOperation(raw);
  if (!op) return d;
  const st = obj(op.status);
  const code = num(st?.code ?? op.status);
  d.external_id = str(op.id) ?? str(op.uid);
  d.external_reference = str(op.reference) ?? str(obj(op.checkout)?.reference);
  d.status =
    code === null ? "unknown" : MOBBEX_APPROVED.has(code) ? "approved" : MOBBEX_PENDING.has(code) ? "pending" : "rejected";
  d.status_detail = str(st?.text);
  d.gross = num(op.requestedTotal) ?? num(op.total);
  d.payment_method = "mobbex";
  return finish(d, { estimateNet: false });
}

// MODO: GET /ecommerce/payment-intention/{id} → { id, status, price,
// externalIntentionId }. Sólo estado y monto: MODO no informa comisión, cuotas
// ni tarjeta en la intención.
export function normalizeModoIntention(raw: unknown): ProcessorPaymentData {
  const d = empty("modo");
  const outer = obj(raw);
  const o = obj(outer?.data) ?? outer;
  if (!o) return d;
  const s = upper(o.status);
  d.external_id = str(o.id);
  d.external_reference = str(o.externalIntentionId) ?? str(o.external_intention_id);
  d.status =
    s === "ACCEPTED"
      ? "approved"
      : s === "REJECTED"
        ? "rejected"
        : s === "CANCELLED" || s === "CANCELED"
          ? "cancelled"
          : s === "EXPIRED"
            ? "expired"
            : s
              ? "pending"
              : "unknown";
  d.status_detail = str(o.status);
  d.gross = num(o.price);
  d.payment_method = "modo";
  return finish(d, { estimateNet: false });
}

// Pagos360: GET /payment-request/{id} → { id, state, first_total,
// external_reference, created_at, request_result[] { state, amount, paid_at } }.
// La solicitud no informa comisión ni acreditación.
export function normalizePagos360Request(raw: unknown): ProcessorPaymentData {
  const d = empty("pagos360");
  const p = obj(raw);
  if (!p) return d;
  const state = (str(p.state) ?? "").toLowerCase();
  d.external_id = str(p.id);
  d.external_reference = str(p.external_reference);
  d.status =
    state === "paid"
      ? "approved"
      : state === "reverted"
        ? "refunded"
        : state === "canceled" || state === "cancelled"
          ? "cancelled"
          : state === "expired"
            ? "expired"
            : state
              ? "pending"
              : "unknown";
  d.status_detail = str(p.state);
  d.operation_at = isoOrNull(p.created_at);
  const paid = arr(p.request_result)
    .map(obj)
    .find((r) => (str(r?.state) ?? "").toLowerCase() === "paid");
  d.gross = num(p.first_total) ?? num(paid?.amount);
  if (d.status === "approved") d.approved_at = isoOrNull(paid?.paid_at);
  if (d.status === "refunded" && d.gross != null) d.refunded = d.gross;
  d.payment_method = "pagos360";
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: "Solicitud creada" });
  if (d.approved_at) d.timeline.push({ at: d.approved_at, label: "Pagada" });
  return finish(d, { estimateNet: false });
}

// Ualá Bis: GET /orders/{uuid} (API Cobros Online v2, docs/44-uala-bis.md).
// commissions[] { amount, type } y taxes[] { held_tax, type } sólo traen valor
// en APPROVED (la doc lo aclara): en otro estado no se leen. customer.card
// { issuer, pan enmascarado, installments { number, value_per_installment } }:
// de la tarjeta sólo la marca y los últimos 4; el titular no se guarda.
export function normalizeUalaOrder(raw: unknown): ProcessorPaymentData {
  const d = empty("ualabis");
  const o = obj(raw);
  if (!o) return d;
  const s = upper(o.status);
  d.external_id = str(o.uuid);
  d.order_id = str(o.uuid);
  d.external_reference = str(o.external_reference);
  d.status =
    s === "APPROVED" || s === "PROCESSED" || s === "PROCCESED"
      ? "approved"
      : s === "REJECTED"
        ? "rejected"
        : s === "REFUNDED"
          ? "refunded"
          : s
            ? "pending"
            : "unknown";
  d.status_detail = str(o.status);
  d.operation_at = isoOrNull(o.created_date);
  d.gross = num(o.amount);
  d.currency = "ARS";
  if (d.status === "refunded" && d.gross != null) d.refunded = d.gross;
  const card = obj(obj(o.customer)?.card);
  if (card) {
    d.card = onlyBrandAndLast4(card.issuer, card.pan);
    const inst = obj(card.installments);
    d.installments = num(inst?.number);
    d.installment_amount = num(inst?.value_per_installment);
  }
  d.payment_method = "ualabis";
  if (s === "APPROVED") {
    for (const c of arr(o.commissions).map(obj)) {
      const amount = num(c?.amount);
      if (!amount) continue;
      const type = str(c?.type);
      d.fees.push({ label: type ? `Comisión de Ualá Bis (${type})` : "Comisión de Ualá Bis", amount: round2(amount), kind: "fee" });
    }
    for (const t of arr(o.taxes).map(obj)) {
      const amount = num(t?.held_tax);
      if (!amount) continue;
      const type = str(t?.type);
      d.fees.push({ label: type ? `Impuesto (${type})` : "Impuestos y retenciones", amount: round2(amount), kind: "tax", ...(type ? { code: type } : {}) });
    }
  }
  for (const c of arr(o.changelog).map(obj)) {
    const at = isoOrNull(c?.updated_date);
    const next = str(c?.new_status);
    if (!at || !next) continue;
    const mapped = normalizeUalaOrder({ status: next }).status;
    d.timeline.push({ at, label: statusLabel(mapped) });
    if (mapped === "approved" && !d.approved_at) d.approved_at = at;
  }
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: "Orden creada" });
  return finish(d, { estimateNet: false });
}

// Viumi: GET /api/v2/orders/{uuid} → data.attributes { uuid, orderNumber,
// status, price { amount (centavos) }, items[], payment { id, status },
// payments[] } (docs/47-viumi.md). La orden no informa comisión, tarjeta ni
// cuotas a la vista.
export function normalizeViumiOrder(raw: unknown): ProcessorPaymentData {
  const d = empty("viumi");
  const root = obj(raw);
  if (!root) return d;
  const data = obj(root.data) ?? root;
  const a = obj(data.attributes) ?? data;
  const PAID = new Set(["APPROVED", "PROCESSED"]);
  const pays = [obj(a.payment), ...arr(a.payments).map(obj)].filter((p): p is Obj => p !== null);
  const paid = pays.find((p) => PAID.has(upper(p.status)));
  const s = upper(a.status);
  d.order_id = str(a.uuid) ?? str(data.id);
  d.external_id = str(paid?.id) ?? d.order_id;
  d.status = paid
    ? "approved"
    : ["REJECTED", "DECLINED", "FAILED"].includes(s)
      ? "rejected"
      : ["CANCELLED", "CANCELED"].includes(s)
        ? "cancelled"
        : s === "EXPIRED"
          ? "expired"
          : s
            ? "pending"
            : "unknown";
  d.status_detail = str(a.status);
  const price = obj(a.price);
  let cents = num(price?.amount);
  if (cents === null) {
    const items = arr(a.items).map(obj);
    if (items.length > 0 && items.every(Boolean)) {
      let total = 0;
      for (const it of items as Obj[]) {
        const unit = num(obj(it.unitPrice)?.amount);
        const q = num(it.quantity) ?? 1;
        if (unit === null) {
          total = NaN;
          break;
        }
        total += unit * q;
      }
      cents = Number.isFinite(total) ? total : null;
    }
  }
  d.gross = cents === null ? null : round2(cents / 100);
  d.currency = str(price?.currency) === "032" ? "ARS" : null;
  d.payment_method = "viumi";
  return finish(d, { estimateNet: false });
}

// Talo: GET /payments/{id} → data { id, external_id, payment_status,
// price { amount, currency }, creation_timestamp, transaction_fields
// { total_paid, total_refunded, commission_amount, credited_amount } }
// (docs/48-talo.md). Transferencia: sin tarjeta ni cuotas. El CVU y el
// emisor no se guardan.
export function normalizeTaloPayment(raw: unknown): ProcessorPaymentData {
  const d = empty("talo");
  const root = obj(raw);
  const p = obj(root?.data) ?? root;
  if (!p) return d;
  const s = upper(p.payment_status);
  d.external_id = str(p.id);
  d.external_reference = str(p.external_id);
  d.status =
    s === "SUCCESS" || s === "OVERPAID"
      ? "approved"
      : s === "EXPIRED"
        ? "expired"
        : s === "REJECTED" || s === "FAILED"
          ? "rejected"
          : s
            ? "pending"
            : "unknown";
  d.status_detail = str(p.payment_status);
  d.operation_at = isoOrNull(p.creation_timestamp);
  const price = obj(p.price);
  d.gross = num(price?.amount);
  d.currency = str(price?.currency)?.toUpperCase() ?? null;
  const tf = obj(p.transaction_fields);
  const refunded = num(obj(tf?.total_refunded)?.amount);
  if (refunded && refunded > 0) d.refunded = round2(refunded);
  const commission = num(tf?.commission_amount);
  if (commission && commission > 0) d.fees.push({ label: "Comisión de Talo", amount: round2(commission), kind: "fee" });
  const credited = num(tf?.credited_amount);
  if (credited != null && credited > 0) d.net = round2(credited);
  d.payment_type = "bank_transfer";
  d.payment_method = "talo";
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: "Pago creado" });
  for (const r of arr(p.refunds).map(obj)) {
    const at = isoOrNull(r?.creation_timestamp);
    if (at) d.timeline.push({ at, label: `Devolución (${(str(r?.refund_status) ?? "").toLowerCase() || "en curso"})` });
  }
  return finish(d, { estimateNet: false });
}

// dLocal Go: GET /v1/payments/{id} → { id, order_id, amount, currency,
// balance_amount, balance_fee, balance_currency, payment_method_type,
// created_date, approved_date, status, status_detail, card { issuer,
// last_four } } (docs/49-dlocal-go.md). Comisión y neto sólo si el saldo es en
// la misma moneda del cobro. El pagador y el BIN no se guardan.
export function normalizeDlocalPayment(raw: unknown): ProcessorPaymentData {
  const d = empty("dlocalgo");
  const p = obj(raw);
  if (!p) return d;
  const s = upper(p.status);
  d.external_id = str(p.id);
  d.external_reference = str(p.order_id);
  d.status =
    s === "PAID"
      ? "approved"
      : s === "REJECTED"
        ? "rejected"
        : s === "CANCELLED" || s === "CANCELED"
          ? "cancelled"
          : s === "EXPIRED"
            ? "expired"
            : s
              ? "pending"
              : "unknown";
  d.status_detail = str(p.status_detail);
  d.operation_at = isoOrNull(p.created_date);
  d.approved_at = d.status === "approved" ? isoOrNull(p.approved_date) : null;
  d.gross = num(p.amount);
  d.currency = str(p.currency)?.toUpperCase() ?? null;
  const balCur = str(p.balance_currency)?.toUpperCase() ?? null;
  if (balCur && balCur === d.currency) {
    const fee = num(p.balance_fee);
    if (fee && fee > 0) d.fees.push({ label: "Comisión de dLocal Go", amount: round2(fee), kind: "fee" });
    const bal = num(p.balance_amount);
    if (bal != null && bal > 0) d.net = round2(bal);
  }
  d.payment_type = str(p.payment_method_type)?.toLowerCase() ?? null;
  d.payment_method = "dlocalgo";
  const card = obj(p.card);
  if (card) d.card = onlyBrandAndLast4(card.issuer, card.last_four);
  if (d.operation_at) d.timeline.push({ at: d.operation_at, label: "Pago creado" });
  if (d.approved_at) d.timeline.push({ at: d.approved_at, label: "Aprobado" });
  return finish(d, { estimateNet: false });
}

// Directo: get_order_status / get_by_notification → { status (Success |
// Cancel | Pending), merchantOrderId, installments, installmentAmount, amount
// (capital del crédito), creditNumber } (sin importar mayúsculas, igual que
// _shared/directo.ts). Es un crédito al consumo: sin tarjeta ni comisión.
function pickCi(o: Obj, name: string): unknown {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(o)) if (k.toLowerCase() === want) return v;
  return undefined;
}

export function normalizeDirectoOrder(raw: unknown): ProcessorPaymentData {
  const d = empty("directo");
  const o = obj(raw);
  if (!o) return d;
  const s = (str(pickCi(o, "status")) ?? "").toLowerCase();
  d.order_id = str(pickCi(o, "merchantOrderId"));
  d.external_id = str(pickCi(o, "creditNumber")) ?? d.order_id;
  d.status = s === "success" ? "approved" : s === "cancel" ? "cancelled" : s ? "pending" : "unknown";
  d.status_detail = str(pickCi(o, "status"));
  d.gross = num(pickCi(o, "amount"));
  d.installments = num(pickCi(o, "installments"));
  d.installment_amount = num(pickCi(o, "installmentAmount"));
  d.payment_type = "credit";
  d.payment_method = "directo";
  return finish(d, { estimateNet: false });
}

// Claves del crudo que no se guardan en la foto (PAY-11): número de tarjeta
// (aun enmascarado), BIN, titular, pagador y datos de la cuenta de origen.
const RAW_DROP_KEYS = new Set(
  [
    "pan",
    "card_number",
    "bin",
    "first_six_digits",
    "holder_name",
    "cardholder",
    "cardholdername",
    "customer_name",
    "payer",
    "payer_name",
    "first_name",
    "last_name",
    "email",
    "document",
    "document_type",
    "identification",
    "dni",
    "cuit",
    "sender",
    "sendercuit",
    "sendertitular",
    "sender_address",
    "recipient",
    "recipientcuit",
    "recipienttitular",
    "address",
    "cvu",
  ].map((k) => k.toLowerCase()),
);

/** Copia del crudo sin datos de tarjeta ni del titular (para la foto). */
export function scrubProcessorRaw(raw: unknown, depth = 0, inCustomer = false): unknown {
  if (depth > 12) return null;
  if (Array.isArray(raw)) return raw.map((v) => scrubProcessorRaw(v, depth + 1));
  if (!isObj(raw)) return raw;
  const out: Obj = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.toLowerCase();
    if (RAW_DROP_KEYS.has(key)) continue;
    // Ualá Bis: customer { name, card }: el nombre es el del titular.
    if (inCustomer && key === "name") continue;
    out[k] = scrubProcessorRaw(v, depth + 1, key === "customer");
  }
  return out;
}

/** Normalizador por proveedor (provider_key de mp_payment_intents). */
export function normalizeProcessorPayment(providerKey: string, raw: unknown, now: Date = new Date()): ProcessorPaymentData {
  switch (providerKey) {
    case "mercadopago":
    case "mercadopago_point":
      return { ...normalizeMpPayment(raw, now), provider: providerKey };
    case "payway":
    case "payway_point":
      return { ...normalizePaywayPayment(raw), provider: providerKey };
    case "nave":
    case "nave_point":
      return { ...normalizeNavePayment(raw), provider: providerKey };
    case "gocuotas":
      return normalizeGoCuotasOrder(raw);
    case "fiserv_point":
    case "fiserv":
      return { ...normalizeCloverPayment(raw), provider: providerKey };
    case "getnet":
      return normalizeGetnetOrder(raw);
    case "mobbex":
      return normalizeMobbexOperation(raw);
    case "modo":
      return normalizeModoIntention(raw);
    case "pagos360":
      return normalizePagos360Request(raw);
    case "ualabis":
      return normalizeUalaOrder(raw);
    case "viumi":
      return normalizeViumiOrder(raw);
    case "talo":
      return normalizeTaloPayment(raw);
    case "dlocalgo":
      return normalizeDlocalPayment(raw);
    case "directo":
      return normalizeDirectoOrder(raw);
    default:
      return empty(providerKey);
  }
}

// ── Línea de liquidación desde un pago de Mercado Pago ───────────────────────

export interface SettlementLineInput {
  provider_key: string;
  line_key: string;
  external_id: string | null;
  order_id: string | null;
  external_reference: string | null;
  kind: "payment" | "refund" | "chargeback" | "other";
  status: string;
  operation_at: string;
  release_date: string | null;
  released: boolean;
  gross: number;
  fee: number;
  taxes: number;
  net: number;
  refunded: number;
  currency: string | null;
  payment_method: string | null;
  payment_type: string | null;
  card_brand: string | null;
  last4: string | null;
  installments: number | null;
  lote: string | null;
  cupon: string | null;
  autorizacion: string | null;
  comercio: string | null;
  terminal: string | null;
  pos_id: string | null;
  store_ext_id: string | null;
  description: string | null;
  payer: string | null;
  fee_detail: ProcessorFee[];
}

/** Estados de MP que son plata real (los demás no se importan a la conciliación). */
export const MP_SETTLEMENT_STATUSES = new Set([
  "approved",
  "authorized",
  "refunded",
  "charged_back",
  "in_mediation",
  "partially_refunded",
]);

/** Línea de liquidación de un pago de MP, o null si no movió plata. */
export function mpSettlementLine(raw: unknown, now: Date = new Date()): SettlementLineInput | null {
  const p = obj(raw);
  if (!p) return null;
  const n = normalizeMpPayment(p, now);
  if (!n.external_id || !MP_SETTLEMENT_STATUSES.has(n.status) || n.gross == null || !n.operation_at) return null;
  // Transferencias salientes, retiros y cargas de saldo no son ventas.
  const op = (str(p.operation_type) ?? "").toLowerCase();
  if (["money_transfer", "account_fund", "payout", "withdrawal", "cellphone_recharge"].includes(op)) return null;
  const gross = round2(n.gross);
  const fee = n.fee_total;
  const taxes = n.taxes_total;
  const net = n.net != null ? n.net : round2(gross - n.refunded - fee - taxes);
  return {
    provider_key: "mercadopago",
    line_key: `mp:${n.external_id}`,
    external_id: n.external_id,
    order_id: n.order_id,
    external_reference: n.external_reference,
    kind: n.status === "charged_back" ? "chargeback" : "payment",
    status: n.status,
    operation_at: n.approved_at ?? n.operation_at,
    release_date: n.release_date,
    released: n.released === true,
    gross,
    fee,
    taxes,
    net,
    refunded: n.refunded,
    currency: n.currency,
    payment_method: n.payment_method,
    payment_type: n.payment_type,
    card_brand: n.card?.brand ?? brandLabel(n.payment_method),
    last4: n.card?.last4 ?? null,
    installments: n.installments,
    lote: null,
    cupon: null,
    autorizacion: n.authorization,
    comercio: null,
    terminal: n.terminal,
    pos_id: n.pos_id,
    store_ext_id: n.store_ext_id,
    description: str(p.description),
    payer: n.payer?.email ?? n.payer?.name ?? null,
    fee_detail: n.fees,
  };
}

// ── Línea de liquidación desde una orden de Ualá Bis (PAY-19) ────────────────
//
// GET /orders (listado, docs/44-uala-bis.md §2): sólo entran las órdenes que
// movieron plata y ya están cerradas: APPROVED (pagada y desembolsada en la
// cuenta Ualá) y REFUNDED (devuelta). PENDING, PROCESSED (desembolso
// pendiente, sin comisiones informadas) y REJECTED no se importan; cuando una
// PROCESSED pasa a APPROVED entra en la sincronización siguiente.
// line_key = uuid de la orden: el upsert por (tenant, provider, line_key) hace
// que repetir la sincronización no duplique. Comisión = commissions[].amount,
// impuestos (IVA y retenciones) = taxes[].held_tax, neto = bruto − ambos. El
// bruto se lee en pesos como normalizeUalaOrder (INFERIDO, docs/44 §4). Sin
// titular ni pagador (ADR-285).
export const UALA_SETTLEMENT_STATUSES = new Set(["APPROVED", "REFUNDED"]);

export function ualaSettlementLine(raw: unknown): SettlementLineInput | null {
  const o = obj(raw);
  if (!o) return null;
  const s = upper(o.status);
  if (!UALA_SETTLEMENT_STATUSES.has(s)) return null;
  const n = normalizeUalaOrder(o);
  if (!n.external_id || n.gross == null || !n.operation_at) return null;
  const gross = round2(n.gross);
  const refunded = s === "REFUNDED" ? gross : 0;
  const fee = s === "APPROVED" ? n.fee_total : 0;
  const taxes = s === "APPROVED" ? n.taxes_total : 0;
  const net = round2(gross - refunded - fee - taxes);
  let releasedAt: string | null = null;
  for (const c of arr(o.changelog).map(obj)) {
    if (upper(c?.new_status) === "APPROVED") releasedAt = isoOrNull(c?.updated_date) ?? releasedAt;
  }
  return {
    provider_key: "ualabis",
    line_key: n.external_id,
    external_id: n.external_id,
    order_id: n.order_id,
    external_reference: n.external_reference,
    kind: "payment",
    status: s === "REFUNDED" ? "refunded" : "approved",
    operation_at: n.approved_at ?? n.operation_at,
    release_date: s === "APPROVED" ? (releasedAt ?? isoOrNull(o.updated_date)) : null,
    released: true,
    gross,
    fee,
    taxes,
    net,
    refunded,
    currency: "ARS",
    payment_method: "ualabis",
    payment_type: null,
    card_brand: n.card?.brand ?? null,
    last4: n.card?.last4 ?? null,
    installments: n.installments,
    lote: null,
    cupon: null,
    autorizacion: null,
    comercio: null,
    terminal: null,
    pos_id: null,
    store_ext_id: null,
    description: null,
    payer: null,
    fee_detail: s === "APPROVED" ? n.fees : [],
  };
}
