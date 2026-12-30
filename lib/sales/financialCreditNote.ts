// =============================================================================
// Nota de crédito financiera (PLT-53 · H168, ADR-254). PURO.
//
// Una NC por importe libre o por un % de la factura, con o sin factura
// asociada, que no mueve stock: acredita en la cuenta corriente del cliente y
// encola el comprobante fiscal. La base decide (financial_credit_note_create
// en 20270207270000_plt53_nc_financiera.sql); esto es el ESPEJO para la
// pantalla y los tests:
//   · resolveCreditAmount: importe o % (uno solo), redondeo a centavos y tope
//     en lo que la factura todavía no tiene acreditado.
//   · prorateTaxLines: espejo de _fcn_tax_lines. Reparte el importe entre las
//     bases, el IVA y los tributos de la factura por resto mayor en centavos
//     (siempre cierra en el importe). Sin factura, o factura sin desglose,
//     usa la alícuota general del negocio (letra C: sin IVA discriminado).
// =============================================================================

export interface CreditTaxLine {
  kind: string; // iva | internos | perception
  tax: string;
  rate_code: string | null;
  rate: number | null;
  base: number;
  amount: number;
  arca_id: number | null;
  jurisdiction?: string | null;
  name?: string | null;
}

export type CreditAmountResult =
  | { ok: true; amount: number }
  | { ok: false; code: "amount_or_pct" | "invalid_amount" | "invalid_pct" | "pct_requires_sale" | "amount_exceeds_balance" };

const cents = (v: number | string | null | undefined) => Math.round(Number(v ?? 0) * 100);
const pesos = (c: number) => Math.round(c) / 100;

/**
 * Importe de la NC. Con factura, el % es sobre su total y el tope es lo que
 * le queda sin acreditar (total menos devoluciones y NC previas).
 */
export function resolveCreditAmount(input: {
  amount?: number | null;
  pct?: number | null;
  saleTotal?: number | null;
  remaining?: number | null;
}): CreditAmountResult {
  const hasAmount = input.amount != null && Number.isFinite(Number(input.amount));
  const hasPct = input.pct != null && Number.isFinite(Number(input.pct));
  if (hasAmount === hasPct) return { ok: false, code: "amount_or_pct" };
  let c: number;
  if (hasPct) {
    if (input.saleTotal == null) return { ok: false, code: "pct_requires_sale" };
    const pct = Number(input.pct);
    if (!(pct > 0 && pct <= 100)) return { ok: false, code: "invalid_pct" };
    c = Math.round((cents(input.saleTotal) * pct) / 100);
  } else {
    c = cents(input.amount);
  }
  if (c <= 0) return { ok: false, code: "invalid_amount" };
  if (input.remaining != null && c > cents(input.remaining)) return { ok: false, code: "amount_exceeds_balance" };
  return { ok: true, amount: pesos(c) };
}

/** Reparte target (centavos) según pesos (centavos) por resto mayor. */
function allocate(target: number, weights: number[]): number[] {
  const ws = weights.map((w) => Math.max(w, 0));
  const sum = ws.reduce((a, w) => a + w, 0);
  if (sum <= 0 || target <= 0) return ws.map(() => 0);
  const floors = ws.map((w) => Math.floor((target * w) / sum));
  const fracs = ws.map((w, i) => ({ i, r: (target * w) / sum - (floors[i] as number) }));
  let left = target - floors.reduce((a, x) => a + x, 0);
  fracs.sort((a, b) => b.r - a.r || a.i - b.i);
  for (const f of fracs) {
    if (left <= 0) break;
    floors[f.i] = (floors[f.i] as number) + 1;
    left--;
  }
  return floors;
}

/**
 * Desglose de la NC con las alícuotas de la factura (espejo de _fcn_tax_lines
 * con factura). Componentes: base de cada línea de IVA, importe de cada línea
 * y lo que el desglose no explica (resto, va a la base de la primera línea de
 * IVA). La base de una percepción se escala sólo como dato.
 */
export function prorateTaxLines(saleTotal: number, lines: CreditTaxLine[], amount: number): CreditTaxLine[] {
  const totalC = cents(saleTotal);
  const target = cents(amount);
  if (totalC <= 0 || lines.length === 0) return [];
  const weights: number[] = [];
  const slots: { line: number; part: "base" | "amount" }[] = [];
  let explained = 0;
  lines.forEach((l, i) => {
    if (l.kind === "iva") {
      weights.push(cents(l.base));
      slots.push({ line: i, part: "base" });
      explained += cents(l.base);
    }
    weights.push(cents(l.amount));
    slots.push({ line: i, part: "amount" });
    explained += cents(l.amount);
  });
  weights.push(Math.max(totalC - explained, 0));
  const parts = allocate(target, weights);
  const out = lines.map((l) => ({ ...l, base: l.kind === "iva" ? 0 : pesos(Math.round((cents(l.base) * target) / totalC)), amount: 0 }));
  const outC = lines.map(() => ({ base: 0, amount: 0 }));
  slots.forEach((s, k) => {
    outC[s.line]![s.part] = parts[k] as number;
  });
  const rest = parts[parts.length - 1] as number;
  const firstIva = lines.findIndex((l) => l.kind === "iva");
  if (rest > 0 && firstIva >= 0) outC[firstIva]!.base += rest;
  return out.map((l, i) => ({
    ...l,
    base: l.kind === "iva" ? pesos(outC[i]!.base) : l.base,
    amount: pesos(outC[i]!.amount),
  }));
}

/** Desglose sin factura (o factura sin desglose): alícuota general del negocio. */
export function generalRateLines(
  amount: number,
  rate: { code: string; rate: number; arca_id: number; kind: string },
  letter: string | null,
): CreditTaxLine[] {
  if (letter === "C") return [];
  const target = cents(amount);
  const r = Number(rate.rate) || 0;
  const base = rate.kind === "gravado" && r > 0 ? Math.round(target / (1 + r / 100)) : target;
  return [
    { kind: "iva", tax: "iva", rate_code: rate.code, rate: r, base: pesos(base), amount: pesos(target - base), arca_id: rate.arca_id, name: null },
  ];
}

/** ¿El desglose cierra en el importe? (bases de IVA + importes = total) */
export function creditLinesClose(lines: CreditTaxLine[], amount: number): boolean {
  if (lines.length === 0) return true;
  const sum = lines.reduce((a, l) => a + (l.kind === "iva" ? cents(l.base) : 0) + cents(l.amount), 0);
  return sum === cents(amount);
}

const MESSAGES: Record<string, string> = {
  amount_or_pct: "Indicá un importe o un porcentaje (uno solo).",
  invalid_amount: "El importe tiene que ser mayor a cero.",
  invalid_pct: "El porcentaje tiene que estar entre 0 y 100.",
  pct_requires_sale: "El porcentaje se calcula sobre una factura: elegí la venta.",
  amount_exceeds_balance: "El importe supera lo que la factura todavía no tiene acreditado.",
  reason_required: "Escribí el motivo de la nota de crédito.",
  customer_not_found: "No encontramos al cliente.",
  customer_mismatch: "La venta es de otro cliente.",
  sale_not_found: "No encontramos la venta, o está anulada.",
  customer_without_account: "Sin factura asociada, la nota de crédito sólo se puede hacer a un cliente con cuenta corriente.",
  idempotency_conflict: "Esa nota de crédito ya se registró con otros datos. Volvé a abrir la pantalla.",
  sale_has_credit_notes: "La venta tiene notas de crédito por importe: no se puede anular. Hacé una devolución o una nota de crédito por el resto.",
  return_exceeds_credit_balance: "La devolución supera lo que la factura todavía no tiene acreditado (hay notas de crédito por importe).",
  forbidden_capability: "No tenés permiso para hacer notas de crédito por importe.",
  "feature_not_in_plan: cuenta_corriente": "La nota de crédito por importe necesita la cuenta corriente en tu plan.",
};

/** Mensaje para la persona a partir del error de la RPC. */
export function financialCreditErrorMessage(e: unknown): string {
  const msg = String((e as { message?: string } | null)?.message ?? e ?? "");
  for (const [k, v] of Object.entries(MESSAGES)) if (msg.includes(k)) return v;
  if (msg.includes("supervisor_")) return "Hace falta la autorización de un supervisor.";
  return "No se pudo registrar la nota de crédito.";
}
