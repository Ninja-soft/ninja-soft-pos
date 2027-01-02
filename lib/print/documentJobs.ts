// Tickets de venta, cierre Z y devolución por la cola ESC/POS (HW-03 · ADR-101).
// PURO: arma las líneas de cada documento, decide si sale por ESC/POS o por el
// navegador y arma el trabajo de la cola (bytes con copias, corte, densidad y
// pulso de cajón del perfil).
//
// Sale por ESC/POS sólo si el perfil del documento dice `output: "escpos"` y
// hay una impresora registrada que no es "del navegador". En cualquier otro
// caso (el default de todos los perfiles) se imprime como siempre, con el
// diálogo del navegador.

import { encodeTicket, type EscposOptions, type PaperWidth, type TicketLine } from "./escpos";
import { paperOf, type PrintTarget } from "./printers";
import type { PrintProfile } from "./profiles";
import { toBase64, type PrintDocKind, type PrintJob } from "./queue";
import { PAYMENT_METHOD_LABELS } from "@/lib/utils/paymentMethods";
import { dispatchLabel } from "@/lib/purchases/lotDispatch";

/** Importe en pesos con el formato del ticket ("$ 1.250,50"). */
export function money(n: number | null | undefined): string {
  const v = Number(n) || 0;
  const s = Math.abs(v).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${v < 0 ? "-" : ""}$ ${s}`;
}

function stamp(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function qty(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/\.?0+$/, "");
}

const methodLabel = (m: string) => PAYMENT_METHOD_LABELS[m] ?? m;

function header(business: string, extra: (string | null | undefined)[]): TicketLine[] {
  const out: TicketLine[] = [
    { kind: "text", text: business || "NinjaSoft POS", align: "center", bold: true, double: true },
  ];
  for (const e of extra) if (e) out.push({ kind: "text", text: e, align: "center" });
  return out;
}

// ── Venta ────────────────────────────────────────────────────────────────────

export interface SaleTicketInput {
  business: string;
  legalName?: string | null;
  cuit?: string | null;
  address?: string | null;
  numberLabel: string;
  createdAt: string;
  location?: { branch: string | null; register: string | null } | null;
  items: {
    product_name: string;
    quantity: number;
    unit_price: number;
    subtotal: number;
    /** FIS-019 · ADR-316: n° de despacho de los lotes del renglón. */
    dispatch_numbers?: string[] | null;
  }[];
  subtotal: number;
  discountTotal: number;
  total: number;
  promotions?: { label: string; amount: number; kind: "discount" | "gift" }[];
  perceptions?: { name: string; amount: number }[];
  payments: { method: string; amount: number }[];
  customerName?: string | null;
  fiscal?: {
    cbteLabel: string;
    numero: string | null;
    cae: string | null;
    caeVto: string | null;
    emissionType: "CAE" | "CAEA";
    homologacion: boolean;
  } | null;
  voided?: boolean;
  footer?: string | null;
}

export function saleTicketLines(s: SaleTicketInput): TicketLine[] {
  const lines: TicketLine[] = header(s.business, [
    s.legalName && s.legalName !== s.business ? s.legalName : null,
    s.cuit ? `CUIT ${s.cuit}` : null,
    s.address,
  ]);
  lines.push({ kind: "rule" });
  if (s.fiscal?.numero) {
    lines.push({ kind: "text", text: `${s.fiscal.cbteLabel} N° ${s.fiscal.numero}`, align: "center", bold: true });
  } else {
    lines.push({ kind: "text", text: "Comprobante no válido como factura", align: "center" });
  }
  lines.push({ kind: "pair", left: `Venta ${s.numberLabel}`, right: stamp(s.createdAt) });
  if (s.location?.branch || s.location?.register) {
    lines.push({ kind: "text", text: [s.location.branch, s.location.register].filter(Boolean).join(" · ") });
  }
  if (s.customerName) lines.push({ kind: "text", text: `Cliente: ${s.customerName}` });
  if (s.voided) lines.push({ kind: "text", text: "ANULADA", align: "center", bold: true });
  lines.push({ kind: "rule" });
  for (const it of s.items) {
    const q = Number(it.quantity) || 0;
    lines.push({ kind: "pair", left: `${qty(q)} x ${it.product_name}`, right: money(it.subtotal) });
    if (q !== 1) lines.push({ kind: "text", text: `  ${money(it.unit_price)} c/u` });
    const dispatch = dispatchLabel(it.dispatch_numbers);
    if (dispatch) lines.push({ kind: "text", text: `  ${dispatch}` });
  }
  lines.push({ kind: "rule" });
  if (s.discountTotal > 0 || (s.promotions?.length ?? 0) > 0 || (s.perceptions?.length ?? 0) > 0) {
    lines.push({ kind: "pair", left: "Subtotal", right: money(s.subtotal) });
  }
  for (const p of s.promotions ?? []) {
    if (p.amount > 0) lines.push({ kind: "pair", left: p.label, right: money(-p.amount) });
  }
  const promoTotal = (s.promotions ?? []).reduce((a, p) => a + (p.amount > 0 ? p.amount : 0), 0);
  const otherDiscount = Math.round((s.discountTotal - promoTotal) * 100) / 100;
  if (otherDiscount > 0.009) lines.push({ kind: "pair", left: "Descuento", right: money(-otherDiscount) });
  for (const p of s.perceptions ?? []) lines.push({ kind: "pair", left: p.name, right: money(p.amount) });
  lines.push({ kind: "rule", char: "=" });
  lines.push({ kind: "pair", left: "TOTAL", right: money(s.total), bold: true });
  for (const p of s.payments) lines.push({ kind: "pair", left: methodLabel(p.method), right: money(p.amount) });
  if (s.fiscal?.cae) {
    lines.push({ kind: "rule" });
    lines.push({ kind: "pair", left: s.fiscal.emissionType, right: s.fiscal.cae });
    if (s.fiscal.caeVto) lines.push({ kind: "pair", left: "Vto.", right: s.fiscal.caeVto });
    if (s.fiscal.homologacion) lines.push({ kind: "text", text: "HOMOLOGACIÓN: sin validez fiscal", align: "center" });
  }
  lines.push({ kind: "feed", lines: 1 });
  lines.push({ kind: "text", text: s.footer || "¡Gracias por su compra!", align: "center" });
  return lines;
}

// ── Cierre Z ─────────────────────────────────────────────────────────────────

export interface ZReportInput {
  business: string;
  where?: string | null;
  shiftId: string;
  openedAt?: string | null;
  printedAt: Date;
  opening: number;
  salesTotal: number;
  income: number;
  expense: number;
  cashExpected: number;
  byMethod: Record<string, number>;
}

export function zReportLines(z: ZReportInput): TicketLine[] {
  const lines: TicketLine[] = header(z.business, [z.where]);
  lines.push({ kind: "text", text: "REPORTE Z", align: "center", bold: true });
  lines.push({ kind: "rule" });
  lines.push({ kind: "pair", left: "Turno", right: z.shiftId.slice(0, 8) });
  if (z.openedAt) lines.push({ kind: "pair", left: "Apertura", right: stamp(z.openedAt) });
  lines.push({ kind: "pair", left: "Impreso", right: stamp(z.printedAt) });
  lines.push({ kind: "rule" });
  lines.push({ kind: "pair", left: "Fondo inicial", right: money(z.opening) });
  lines.push({ kind: "pair", left: "Ventas netas", right: money(z.salesTotal) });
  lines.push({ kind: "pair", left: "Ingresos manuales", right: money(z.income) });
  lines.push({ kind: "pair", left: "Egresos manuales", right: money(-z.expense) });
  lines.push({ kind: "rule", char: "=" });
  lines.push({ kind: "pair", left: "EFECTIVO ESPERADO", right: money(z.cashExpected), bold: true });
  const methods = Object.entries(z.byMethod);
  if (methods.length > 0) {
    lines.push({ kind: "rule" });
    lines.push({ kind: "text", text: "Ventas por medio de pago", bold: true });
    for (const [m, v] of methods) lines.push({ kind: "pair", left: methodLabel(m), right: money(v) });
  }
  return lines;
}

// ── Devolución ───────────────────────────────────────────────────────────────

export interface ReturnTicketInput {
  business: string;
  number: number;
  createdAt: string;
  items: { name: string; qty: number; subtotal: number }[];
  total: number;
  /** Cómo se reintegró: "Efectivo", "Vale (saldo a favor)", "Mercado Pago"... */
  refundLabel: string;
  reasonLabel?: string | null;
  customerName?: string | null;
  /** Nota de crédito de ARCA, si la hubo. */
  fiscal?: { cbteLabel: string; numero: string | null; cae: string | null } | null;
  voucher?: { code: string; expiresAt: string | null } | null;
}

export function returnTicketLines(r: ReturnTicketInput): TicketLine[] {
  const lines: TicketLine[] = header(r.business, []);
  lines.push({ kind: "rule" });
  lines.push({
    kind: "text",
    text: r.fiscal?.numero ? `${r.fiscal.cbteLabel} N° ${r.fiscal.numero}` : "DEVOLUCIÓN",
    align: "center",
    bold: true,
  });
  lines.push({ kind: "pair", left: `Devolución #${r.number}`, right: stamp(r.createdAt) });
  if (r.customerName) lines.push({ kind: "text", text: `Cliente: ${r.customerName}` });
  if (r.reasonLabel) lines.push({ kind: "text", text: `Motivo: ${r.reasonLabel}` });
  lines.push({ kind: "rule" });
  for (const it of r.items) lines.push({ kind: "pair", left: `${qty(it.qty)} x ${it.name}`, right: money(it.subtotal) });
  lines.push({ kind: "rule", char: "=" });
  lines.push({ kind: "pair", left: "TOTAL DEVUELTO", right: money(r.total), bold: true });
  lines.push({ kind: "pair", left: "Reintegro", right: r.refundLabel });
  if (r.fiscal?.cae) lines.push({ kind: "pair", left: "CAE", right: r.fiscal.cae });
  if (r.voucher) {
    lines.push({ kind: "rule" });
    lines.push({ kind: "text", text: "VALE · SALDO A FAVOR", align: "center", bold: true });
    lines.push({ kind: "text", text: r.voucher.code, align: "center", bold: true, double: true });
    lines.push({
      kind: "text",
      text: r.voucher.expiresAt ? `Vence el ${stamp(r.voucher.expiresAt).slice(0, 10)}` : "Sin vencimiento",
      align: "center",
    });
    lines.push({ kind: "text", text: "Canjeable en el POS por su código.", align: "center" });
  }
  return lines;
}

// ── Del documento al trabajo de la cola ──────────────────────────────────────

/** Impresora ESC/POS del documento o null (sale por el navegador, como siempre). */
export function escposPrinterFor(target: PrintTarget | null | undefined): string | null {
  if (!target || target.profile.output !== "escpos") return null;
  const p = target.printer;
  if (!p || p.connection === "browser" || p.kind === "a4") return null;
  return p.id;
}

/** Opciones ESC/POS del perfil: papel del rollo, corte, densidad y cajón. */
export function escposOptionsFor(profile: PrintProfile, paper: PaperWidth): Partial<EscposOptions> {
  return {
    paper,
    cut: profile.cut,
    density: profile.density,
    drawer: profile.openDrawer ? { pin: 2, onMs: 100, offMs: 100 } : null,
  };
}

export type EscposJobInput = Pick<PrintJob, "doc" | "label" | "printerId" | "payload">;

/**
 * Trabajo de la cola de un documento: un solo trabajo con las N copias del
 * perfil seguidas (cada una con su corte). El cajón se abre una sola vez, con
 * la primera copia.
 */
export function buildEscposJob(input: {
  doc: PrintDocKind;
  label: string;
  lines: TicketLine[];
  target: PrintTarget;
}): EscposJobInput | null {
  const printerId = escposPrinterFor(input.target);
  if (!printerId) return null;
  const profile = input.target.profile;
  const kind = input.target.printer!.kind;
  const paper: PaperWidth = paperOf(kind) === "58" ? 58 : 80;
  const opts = escposOptionsFor(profile, paper);
  const copies = Math.max(1, Math.min(20, Math.trunc(profile.copies) || 1));
  const parts: Uint8Array[] = [];
  for (let i = 0; i < copies; i++) {
    parts.push(encodeTicket(input.lines, i === 0 ? opts : { ...opts, drawer: null }));
  }
  const size = parts.reduce((a, p) => a + p.length, 0);
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return {
    doc: input.doc,
    label: copies > 1 ? `${input.label} (${copies} copias)` : input.label,
    printerId,
    payload: toBase64(bytes),
  };
}

/** Datos de una venta del comprobante (motor ADR-112) a la entrada del ticket ESC/POS. */
export function saleInputFromTicket(
  t: {
    sale: {
      numberLabel: string;
      created_at: string;
      subtotal: number;
      discount_total: number;
      total: number;
      status: string;
      perceptions?: { name: string; amount: number }[];
      fiscal?: SaleTicketInput["fiscal"];
      promotions?: { label: string; kind: "discount" | "gift"; amount: number }[];
    };
    items: SaleTicketInput["items"];
    payments: { method: string; amount: number }[];
    customer?: { name: string } | null;
    brand: { legal_name: string | null; cuit: string | null; address: string | null; ticket_footer: string | null } | null;
    location?: SaleTicketInput["location"];
  },
  business: string,
): SaleTicketInput {
  return {
    business,
    legalName: t.brand?.legal_name ?? null,
    cuit: t.brand?.cuit ?? null,
    address: t.brand?.address ?? null,
    numberLabel: t.sale.numberLabel,
    createdAt: t.sale.created_at,
    location: t.location ?? null,
    items: t.items,
    subtotal: Number(t.sale.subtotal) || 0,
    discountTotal: Number(t.sale.discount_total) || 0,
    total: Number(t.sale.total) || 0,
    promotions: t.sale.promotions,
    perceptions: t.sale.perceptions,
    payments: t.payments.map((p) => ({ method: p.method, amount: Number(p.amount) || 0 })),
    customerName: t.customer?.name ?? null,
    fiscal: t.sale.fiscal ?? null,
    voided: t.sale.status === "voided",
    footer: t.brand?.ticket_footer ?? null,
  };
}
