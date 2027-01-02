// =============================================================================
// Tipo de comprobante, concepto, fecha e importes del WSFEv1 (ADR-072). PURO.
//
//   · cbteTipoFor(letra, clase): espejo de arca_cbte_tipo (SQL). Códigos de
//     FEParamGetTiposCbte: 1/2/3 A, 6/7/8 B, 11/12/13 C, 51/52/53 M, 19/20/21 E.
//   · inferLetter: espejo de cbte_letter_infer (SQL) y de lib/tax/comprobante
//     (RG 1415, orientativo).
//   · breakdownFromSnapshot: importes de la venta (ImpNeto, ImpIVA, ImpOpEx,
//     ImpTotConc, ImpTrib, AlicIva y Tributos) desde el desglose del motor de
//     impuestos (sale_tax_lines, ADR-068). Notas de crédito: proporcional al
//     total acreditado, en centavos por resto mayor (siempre cierra). Notas
//     de débito (FIS-012): debitBreakdown, con la proporción de la factura.
// =============================================================================

export type Letter = "A" | "B" | "C" | "M" | "E";
export type CbteKind = "factura" | "nd" | "nc";

const TIPOS: Record<Letter, Record<CbteKind, number>> = {
  A: { factura: 1, nd: 2, nc: 3 },
  B: { factura: 6, nd: 7, nc: 8 },
  C: { factura: 11, nd: 12, nc: 13 },
  M: { factura: 51, nd: 52, nc: 53 },
  E: { factura: 19, nd: 20, nc: 21 },
};

export function cbteTipoFor(letter: string | null | undefined, kind: CbteKind): number | null {
  if (!letter || !(letter in TIPOS)) return null;
  return TIPOS[letter as Letter][kind];
}

export const CBTE_LABEL: Record<number, string> = {
  1: "Factura A", 2: "Nota de débito A", 3: "Nota de crédito A",
  6: "Factura B", 7: "Nota de débito B", 8: "Nota de crédito B",
  11: "Factura C", 12: "Nota de débito C", 13: "Nota de crédito C",
  51: "Factura M", 52: "Nota de débito M", 53: "Nota de crédito M",
  19: "Factura E", 20: "Nota de débito E", 21: "Nota de crédito E",
  // FIS-015: FCE MiPyME (la leyenda va en el nombre: ticket, PDF y monitor).
  201: "Factura de Crédito Electrónica MiPyMEs (FCE) A",
  202: "Nota de débito electrónica MiPyMEs (FCE) A",
  203: "Nota de crédito electrónica MiPyMEs (FCE) A",
  206: "Factura de Crédito Electrónica MiPyMEs (FCE) B",
  207: "Nota de débito electrónica MiPyMEs (FCE) B",
  208: "Nota de crédito electrónica MiPyMEs (FCE) B",
  211: "Factura de Crédito Electrónica MiPyMEs (FCE) C",
  212: "Nota de débito electrónica MiPyMEs (FCE) C",
  213: "Nota de crédito electrónica MiPyMEs (FCE) C",
};

export function letterOfTipo(tipo: number): Letter | null {
  for (const [l, m] of Object.entries(TIPOS)) if (Object.values(m).includes(tipo)) return l as Letter;
  // FIS-015: FCE MiPyME (201 a 213).
  for (const [l, m] of Object.entries(FCE_TIPOS)) if (Object.values(m).includes(tipo)) return l as Letter;
  return null;
}

// ---------------------------------------------------------------------------
// FIS-015 · FCE MiPyME (Ley 27.440, RG 4367). Espejo de arca_fce_cbte_tipo y
// _arca_fce_applies (SQL, migración 20270213130000). Códigos de
// FEParamGetTiposCbte: 201/202/203 A, 206/207/208 B, 211/212/213 C.
// ---------------------------------------------------------------------------
export type FceLetter = "A" | "B" | "C";

export const FCE_TIPOS: Record<FceLetter, Record<CbteKind, number>> = {
  A: { factura: 201, nd: 202, nc: 203 },
  B: { factura: 206, nd: 207, nc: 208 },
  C: { factura: 211, nd: 212, nc: 213 },
};

/** Leyenda que imprimen el ticket y el PDF de una FCE. */
export const FCE_LEGEND = "Factura de Crédito Electrónica MiPyMEs (FCE)";

export function fceTipoFor(letter: string | null | undefined, kind: CbteKind): number | null {
  if (!letter || !(letter in FCE_TIPOS)) return null;
  return FCE_TIPOS[letter as FceLetter][kind];
}

export function isFceTipo(tipo: number | null | undefined): boolean {
  return tipo != null && Object.values(FCE_TIPOS).some((m) => Object.values(m).includes(tipo));
}

/** Factura FCE (201/206/211): lleva CBU, transferencia y vencimiento del pago. */
export function isFceFactura(tipo: number | null | undefined): boolean {
  return tipo === 201 || tipo === 206 || tipo === 211;
}

export interface FceInput {
  /** Flag de rollout `arca_fce` del negocio (override → default → false). */
  flag: boolean;
  /** arca_settings.fce_enabled: el emisor es MiPyME y emite FCE. */
  enabled: boolean;
  cbu: string | null | undefined;
  letter: string | null | undefined;
  /** DocTipo del receptor (80 = CUIT). */
  docTipo: number | null | undefined;
  /** customers.fce_obligado. */
  obligado: boolean;
  amount: number;
  /** fce_min_amount vigente (0 o null = sin configurar). */
  min: number | null | undefined;
}

/** ¿La factura sale como FCE? Espejo de _arca_fce_applies. */
export function fceApplies(i: FceInput): boolean {
  return (
    i.flag &&
    i.enabled &&
    /^\d{22}$/.test(i.cbu ?? "") &&
    (i.letter === "A" || i.letter === "B" || i.letter === "C") &&
    i.docTipo === 80 &&
    i.obligado &&
    (i.min ?? 0) > 0 &&
    i.amount >= (i.min ?? 0)
  );
}

/**
 * Tipo del comprobante (espejo del trigger fiscal_documents_fce): la factura
 * es FCE si fceApplies; una NC/ND sigue a su factura asociada (FCE → FCE,
 * aunque el flag se haya apagado después).
 */
export function decideCbteTipo(
  kind: CbteKind,
  letter: string | null | undefined,
  o: { fce?: FceInput | null; assocFce?: boolean },
): number | null {
  if (kind === "factura") return o.fce && fceApplies(o.fce) ? fceTipoFor(letter, "factura") : cbteTipoFor(letter, "factura");
  return o.assocFce ? fceTipoFor(letter, kind) : cbteTipoFor(letter, kind);
}

/** CBU (BCRA): 22 dígitos y los dos dígitos verificadores. Espejo de _cbu_valid. */
export function cbuValid(cbu: string | null | undefined): boolean {
  const s = String(cbu ?? "");
  if (!/^\d{22}$/.test(s)) return false;
  const d = [...s].map(Number);
  const check = (digits: number[], w: number[]) => (10 - (digits.reduce((t, x, i) => t + x * w[i]!, 0) % 10)) % 10;
  return check(d.slice(0, 7), [7, 1, 3, 9, 7, 1, 3]) === d[7] && check(d.slice(8, 21), [3, 9, 7, 1, 3, 9, 7, 1, 3, 9, 7, 1, 3]) === d[21];
}

/** El emisor discrimina IVA (responsable inscripto o sin configurar). */
function discriminates(cond: string | null | undefined): boolean {
  return !cond || cond === "responsable_inscripto";
}

export function inferLetter(
  emitter: string | null | undefined,
  receptor: string | null | undefined,
  issuesM = false,
): Letter | null {
  if (!emitter) return null;
  const rec = receptor || "consumidor_final";
  if (rec === "exterior") return "E";
  if (!discriminates(emitter)) return "C";
  if (rec === "responsable_inscripto" || rec === "monotributo" || rec === "monotributo_social") {
    return issuesM ? "M" : "A";
  }
  return "B";
}

/** Concepto: 1 productos, 2 servicios, 3 productos y servicios. */
export function conceptoFor(hasGoods: boolean, hasServices: boolean): 1 | 2 | 3 {
  if (hasServices && hasGoods) return 3;
  if (hasServices) return 2;
  return 1;
}

// ---------------------------------------------------------------------------
// Fechas (AAAAMMDD, en hora de Argentina)
// ---------------------------------------------------------------------------
export function arDate(d: Date | string): string {
  const t = new Date(new Date(d).getTime() - 3 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}`;
}

export function ymdToIso(ymd: string | null | undefined): string | null {
  if (!ymd || !/^\d{8}$/.test(ymd)) return null;
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

export function isoToYmd(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[1]}${m[2]}${m[3]}` : null;
}

function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  d.setUTCDate(d.getUTCDate() + days);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

/**
 * Fechas de un comprobante de servicios (concepto 2 o 3, ADR-116): período
 * del servicio y vencimiento del pago de la venta, en AAAAMMDD. Sin datos
 * (ventas anteriores o sin p_service) van la fecha del comprobante, como
 * antes. ARCA rechaza un vencimiento anterior al comprobante: se corre a esa
 * fecha. Hasta nunca queda antes que desde.
 */
export function serviceDates(
  sale: { service_from?: string | null; service_to?: string | null; payment_due?: string | null },
  cbteFch: string,
  /** FIS-001: la fecha del comprobante no es la de la venta (quedó acotada). */
  dateAdjusted = false,
): { desde: string; hasta: string; vto: string } {
  let desde = isoToYmd(sale.service_from) ?? cbteFch;
  // Con la fecha acotada (p. ej. venta offline con reloj adelantado), el
  // período no puede empezar después del comprobante.
  if (dateAdjusted && desde > cbteFch) desde = cbteFch;
  let hasta = isoToYmd(sale.service_to) ?? (desde > cbteFch ? desde : cbteFch);
  if (hasta < desde) hasta = desde;
  let vto = isoToYmd(sale.payment_due) ?? cbteFch;
  if (vto < cbteFch) vto = cbteFch;
  return { desde, hasta, vto };
}

/**
 * FIS-015: vencimiento del pago de una factura FCE (FchVtoPago, AAAAMMDD): el
 * de la venta si lo tiene y no es anterior al comprobante; si no, la fecha del
 * comprobante más los días del negocio (arca_settings.fce_payment_days).
 */
export function fceVtoPago(paymentDue: string | null | undefined, cbteFch: string, days: number | null | undefined): string {
  const due = isoToYmd(paymentDue);
  if (due && due >= cbteFch) return due;
  return addDaysYmd(cbteFch, Math.max(0, Math.trunc(Number(days ?? 30)) || 0));
}

/** Datos de la FCE congelados en el comprobante (fiscal_documents.fce_*). */
export interface FceDoc {
  fce?: boolean | null;
  cbte_tipo?: number | null;
  fce_cbu?: string | null;
  fce_alias?: string | null;
  fce_transfer?: string | null;
  fce_anulacion?: boolean | null;
}

/**
 * FIS-015: Opcionales del WSFEv1 para una FCE ("Manuales para el
 * desarrollador · Facturación Electrónica RG 4291 · Proyecto FE v4.0",
 * validaciones 10162 a 10175 y 10214 a 10216):
 *   factura 201/206/211 → 2101 CBU del emisor (obligatorio, 10168), 2102
 *                          alias (si hay, 10166) y 27 transferencia SCA o
 *                          ADC (obligatorio, 10216); nunca 22 (10171);
 *   NC/ND FCE           → sólo 22 anulación S / N (obligatorio, 10173; sin
 *                          CBU, alias ni transferencia, 10172). "S" sólo si
 *                          el comprador rechazó la FCE (10154).
 * Comprobante común → [].
 */
export function fceOpcionales(d: FceDoc): { Id: string; Valor: string }[] {
  if (!d.fce || !isFceTipo(d.cbte_tipo)) return [];
  if (isFceFactura(d.cbte_tipo)) {
    const out = [{ Id: "2101", Valor: String(d.fce_cbu ?? "") }];
    if (d.fce_alias) out.push({ Id: "2102", Valor: d.fce_alias });
    out.push({ Id: "27", Valor: d.fce_transfer === "ADC" ? "ADC" : "SCA" });
    return out;
  }
  return [{ Id: "22", Valor: d.fce_anulacion ? "S" : "N" }];
}

/**
 * Fecha del comprobante: la de la venta, salvo que quede fuera de la ventana
 * que acepta ARCA (hasta 5 días antes para productos y 10 para servicios) o
 * sea anterior al último autorizado de la serie (la numeración tiene que ir
 * con fechas no decrecientes). Nunca en el futuro.
 *
 * Fuente de la ventana: ADR-072 (docs/17-decision-log.md, punto 3), sin cita
 * del manual del desarrollador de WSFE (no está en el repo). Que el borde sea
 * inclusivo (hoy-5 y hoy-10 aceptados) queda a confirmar en homologación
 * (FIS-018).
 */
export function pickCbteDate(
  saleDate: string,
  today: string,
  lastAuthorized: string | null,
  concepto: number,
): string {
  const floor = addDaysYmd(today, concepto === 1 ? -5 : -10);
  let d = saleDate;
  if (d > today) d = today;
  if (d < floor) d = floor;
  if (lastAuthorized && d < lastAuthorized) d = lastAuthorized > today ? today : lastAuthorized;
  return d;
}

// ---------------------------------------------------------------------------
// Importes
// ---------------------------------------------------------------------------
export interface TaxLine {
  kind: string; // iva | internos | perception
  tax: string;
  rate_code: string | null;
  rate: number | string | null;
  base: number | string;
  amount: number | string;
  arca_id: number | null;
  jurisdiction?: string | null;
  name?: string | null;
}

export interface AlicIva {
  Id: number;
  BaseImp: number;
  Importe: number;
}

export interface Tributo {
  Id: number;
  Desc: string;
  BaseImp: number;
  Alic: number;
  Importe: number;
}

export interface Breakdown {
  ImpTotal: number;
  ImpTotConc: number;
  ImpNeto: number;
  ImpOpEx: number;
  ImpTrib: number;
  ImpIVA: number;
  Iva: AlicIva[];
  Tributos: Tributo[];
}

const cents = (v: number | string | null | undefined) => Math.round(Number(v ?? 0) * 100);
const pesos = (c: number) => Math.round(c) / 100;

/** Tributo de ARCA para una percepción sin id (FEParamGetTiposTributos). */
export function tributoIdFor(l: Pick<TaxLine, "kind" | "tax" | "arca_id">): number {
  if (l.arca_id && l.arca_id > 0) return l.arca_id;
  if (l.kind === "internos") return 4;
  if (l.tax === "iva") return 6;
  if (l.tax === "iibb") return 7;
  return 99;
}

export interface SaleAmounts {
  total: number | string;
  net_taxed?: number | string | null;
  iva_total?: number | string | null;
}

/**
 * Importes de la factura. Sin desglose (ventas anteriores al motor de
 * impuestos): con letra A, B o M se toma todo como gravado al 21 %; con C,
 * todo neto.
 */
export function breakdownFromSale(letter: Letter, sale: SaleAmounts, lines: TaxLine[]): Breakdown {
  const totalC = cents(sale.total);
  const tributos: Tributo[] = lines
    .filter((l) => (l.kind === "perception" || l.kind === "internos") && cents(l.amount) > 0)
    .map((l) => ({
      Id: tributoIdFor(l),
      Desc: (l.name || (l.kind === "internos" ? "Impuestos internos" : `Percepción ${l.tax.toUpperCase()}`)).slice(0, 80),
      BaseImp: pesos(cents(l.base)),
      Alic: Number(l.rate ?? 0) || 0,
      Importe: pesos(cents(l.amount)),
    }));
  const tribC = tributos.reduce((a, t) => a + cents(t.Importe), 0);

  if (letter === "C") {
    return {
      ImpTotal: pesos(totalC),
      ImpTotConc: 0,
      ImpNeto: pesos(totalC - tribC),
      ImpOpEx: 0,
      ImpTrib: pesos(tribC),
      ImpIVA: 0,
      Iva: [],
      Tributos: tributos,
    };
  }

  const ivaLines = lines.filter((l) => l.kind === "iva");
  if (ivaLines.length === 0) {
    const neto = Math.round((totalC - tribC) / 1.21);
    return {
      ImpTotal: pesos(totalC),
      ImpTotConc: 0,
      ImpNeto: pesos(neto),
      ImpOpEx: 0,
      ImpTrib: pesos(tribC),
      ImpIVA: pesos(totalC - tribC - neto),
      Iva: [{ Id: 5, BaseImp: pesos(neto), Importe: pesos(totalC - tribC - neto) }],
      Tributos: tributos,
    };
  }

  let neto = 0;
  let iva = 0;
  let exento = 0;
  let noGravado = 0;
  const byId = new Map<number, { base: number; imp: number }>();
  for (const l of ivaLines) {
    const id = Number(l.arca_id ?? 5);
    if (id === 2) {
      exento += cents(l.base);
    } else if (id === 1) {
      noGravado += cents(l.base);
    } else {
      neto += cents(l.base);
      iva += cents(l.amount);
      const g = byId.get(id) ?? { base: 0, imp: 0 };
      g.base += cents(l.base);
      g.imp += cents(l.amount);
      byId.set(id, g);
    }
  }
  return {
    ImpTotal: pesos(totalC),
    ImpTotConc: pesos(noGravado),
    ImpNeto: pesos(neto),
    ImpOpEx: pesos(exento),
    ImpTrib: pesos(tribC),
    ImpIVA: pesos(iva),
    Iva: [...byId.entries()].sort((a, b) => a[0] - b[0]).map(([Id, g]) => ({ Id, BaseImp: pesos(g.base), Importe: pesos(g.imp) })),
    Tributos: tributos,
  };
}

/** ¿Los importes cierran como exige ARCA? (ImpTotal = suma de las partes). */
export function breakdownCloses(b: Breakdown): boolean {
  const parts = cents(b.ImpTotConc) + cents(b.ImpNeto) + cents(b.ImpOpEx) + cents(b.ImpTrib) + cents(b.ImpIVA);
  if (parts !== cents(b.ImpTotal)) return false;
  if (b.Iva.reduce((a, x) => a + cents(x.Importe), 0) !== cents(b.ImpIVA)) return false;
  if (b.Iva.length > 0 && b.Iva.reduce((a, x) => a + cents(x.BaseImp), 0) !== cents(b.ImpNeto)) return false;
  if (b.Tributos.reduce((a, x) => a + cents(x.Importe), 0) !== cents(b.ImpTrib)) return false;
  return true;
}

/**
 * Reparte target (centavos) según pesos (centavos) por resto mayor.
 * FIS-070: aritmética entera (BigInt), igual que _tax_allocate en SQL. Con
 * `number`, target × peso pasa 2^53 desde unos $2M y el desempate del resto
 * podía mover un centavo de componente.
 */
export function allocate(target: number, weights: number[]): number[] {
  const ws = weights.map((w) => BigInt(Math.max(Math.round(w), 0)));
  const sum = ws.reduce((a, w) => a + w, 0n);
  const t = BigInt(Math.round(target));
  if (sum <= 0n || t <= 0n) return weights.map(() => 0);
  const out = ws.map((w) => (t * w) / sum);
  const rems = ws.map((w) => (t * w) % sum);
  let left = t - out.reduce((a, x) => a + x, 0n);
  const order = ws.map((_, i) => i).sort((a, b) => (rems[b]! > rems[a]! ? 1 : rems[b]! < rems[a]! ? -1 : a - b));
  for (const i of order) {
    if (left <= 0n) break;
    out[i] = out[i]! + 1n;
    left--;
  }
  return out.map(Number);
}

/**
 * Componentes del comprobante en centavos, en el orden en que se reparten:
 * [ImpTotConc, ImpOpEx, (BaseImp, Importe) por alícuota, Importe de cada
 * tributo, neto suelto]. `bases` = BaseImp de cada tributo (sólo dato).
 */
function componentsOf(b: Breakdown): { comps: number[]; bases: number[] } {
  const ivaBase = b.Iva.reduce((a, x) => a + cents(x.BaseImp), 0);
  return {
    comps: [
      cents(b.ImpTotConc),
      cents(b.ImpOpEx),
      ...b.Iva.flatMap((x) => [cents(x.BaseImp), cents(x.Importe)]),
      ...b.Tributos.map((x) => cents(x.Importe)),
      // Alícuotas sin IVA (0 %) o C sin desglose: el neto va como componente propio.
      cents(b.ImpNeto) - ivaBase,
    ],
    bases: b.Tributos.map((x) => cents(x.BaseImp)),
  };
}

/**
 * Parte de una NC de tC centavos sobre lo que queda (rem / remBases). Si tC
 * cubre lo que queda, lleva todo lo que queda. Cada parte ≤ lo que queda de
 * ese componente (resto mayor con tC ≤ Σ rem), así nunca se acredita de más.
 */
function takePart(rem: number[], remBases: number[], tribAt: number, tC: number) {
  const left = rem.reduce((a, x) => a + Math.max(x, 0), 0);
  const parts = tC >= left ? rem.map((x) => Math.max(x, 0)) : allocate(tC, rem);
  const bases = remBases.map((b, j) => {
    if (tC >= left) return b;
    const r = rem[tribAt + j] as number;
    return r > 0 ? Math.round((b * (parts[tribAt + j] as number)) / r) : 0;
  });
  return { parts, bases };
}

/**
 * Nota de crédito por una parte de la factura: escala cada componente al
 * total acreditado. Cada base y su IVA se reparten juntos, así cada alícuota
 * mantiene su proporción y la suma da exacto el total.
 *
 * FIS-070: `prior` = totales de las NC anteriores de la misma factura (en el
 * orden en que se hicieron, arca_snapshot.prior_credits). Cada una se repite
 * sobre lo que quedaba y esta NC se reparte sobre lo que queda: la suma de
 * varias parciales nunca pasa lo facturado en ningún componente (antes cada
 * NC escalaba la factura entera y podían sumar un centavo de más) y la que
 * completa la factura lleva justo el resto. Sin anteriores, el resultado es el
 * de siempre. Si los anteriores no cierran con esta NC (suman más que la
 * factura), se escala la factura entera como antes.
 */
export function scaleBreakdown(full: Breakdown, targetTotal: number, prior: ReadonlyArray<number | string> = []): Breakdown {
  const tC = cents(targetTotal);
  const fullC = cents(full.ImpTotal);
  const priorC = prior.map((x) => cents(x)).filter((x) => x > 0);
  const priorSum = priorC.reduce((a, x) => a + x, 0);
  const usePrior = priorC.length > 0 && priorSum + tC <= fullC;
  if (!usePrior && tC >= fullC) return { ...full, Iva: full.Iva.map((x) => ({ ...x })), Tributos: full.Tributos.map((x) => ({ ...x })) };
  const { comps, bases } = componentsOf(full);
  const tribAt = 2 + full.Iva.length * 2;
  let rem = comps;
  let remBases = bases;
  if (usePrior) {
    for (const p of priorC) {
      const took = takePart(rem, remBases, tribAt, p);
      rem = rem.map((x, i) => x - (took.parts[i] as number));
      remBases = remBases.map((x, j) => x - (took.bases[j] as number));
    }
  }
  const { parts, bases: tribBases } = takePart(rem, remBases, tribAt, tC);
  return assemble(full, parts, tribBases);
}

/** Arma el comprobante a partir de los componentes repartidos (orden de componentsOf). */
function assemble(full: Breakdown, parts: number[], tribBases: number[]): Breakdown {
  let k = 0;
  const totConc = parts[k++] as number;
  const opEx = parts[k++] as number;
  const iva: AlicIva[] = full.Iva.map((x) => {
    const base = parts[k++] as number;
    const imp = parts[k++] as number;
    return { Id: x.Id, BaseImp: pesos(base), Importe: pesos(imp) };
  });
  const tributos: Tributo[] = full.Tributos.map((x, j) => {
    const imp = parts[k++] as number;
    return { ...x, BaseImp: pesos(tribBases[j] as number), Importe: pesos(imp) };
  });
  const suelto = parts[k++] as number;
  const neto = iva.reduce((a, x) => a + cents(x.BaseImp), 0) + suelto;
  const totalC = parts.reduce((a, x) => a + x, 0);
  return {
    ImpTotal: pesos(totalC),
    ImpTotConc: pesos(totConc),
    ImpNeto: pesos(neto),
    ImpOpEx: pesos(opEx),
    ImpTrib: pesos(tributos.reduce((a, x) => a + cents(x.Importe), 0)),
    ImpIVA: pesos(iva.reduce((a, x) => a + cents(x.Importe), 0)),
    Iva: iva,
    Tributos: tributos,
  };
}

/**
 * FIS-012: nota de débito por un importe (recargo, interés) sobre una
 * factura. Reparte el importe con la proporción de la factura asociada: cada
 * alícuota (base e IVA juntos), exento, no gravado y cada tributo, en
 * centavos por resto mayor, así la suma da exacto el importe. A diferencia de
 * la NC, no tiene tope: puede superar el total de la factura (no descuenta
 * nada de lo facturado ni de lo acreditado). La base imponible de cada
 * tributo se escala con el mismo factor.
 */
export function debitBreakdown(full: Breakdown, targetTotal: number): Breakdown {
  const tC = cents(targetTotal);
  const fullC = cents(full.ImpTotal);
  const { comps, bases } = componentsOf(full);
  const parts = allocate(tC, comps);
  // Entero (BigInt), como allocate: base × importe pasa 2^53 en montos grandes.
  const tribBases = bases.map((b) =>
    fullC > 0 && b > 0 ? Number((BigInt(b) * BigInt(tC) * 2n + BigInt(fullC)) / (2n * BigInt(fullC))) : 0,
  );
  return assemble(full, parts, tribBases);
}

// ---------------------------------------------------------------------------
// FIS-013 · Factura en moneda extranjera (MonId / MonCotiz / CanMisMonExt)
// ---------------------------------------------------------------------------
// Manual WSFEv1 "RG 4291 · Proyecto FE v4.0" (revisión del 15/01/2025):
// MonId String(3) según FEParamGetTiposMonedas (10037); MonCotiz Double (4+6)
// (hasta 6 decimales), 1 para PES (10039); CanMisMonExt S/N (10239), no se
// informa con PES (10241); con CanMisMonExt = S la cotización tiene que ser
// exactamente la de ARCA del día hábil anterior (10038). Los importes del
// comprobante van en la moneda del comprobante.

/** Moneda del comprobante: null = pesos (el comportamiento de siempre). */
export interface MonedaDoc {
  mon_id?: string | null;
  mon_fx?: number | string | null;
  mon_cancela?: boolean | null;
}

/** true si el comprobante se emite en una moneda distinta de PES. */
export function isForeignCurrency(d: MonedaDoc | null | undefined): boolean {
  const m = (d?.mon_id ?? "").trim().toUpperCase();
  return m !== "" && m !== "PES";
}

/**
 * Pasa el desglose en pesos a la moneda del comprobante con la cotización
 * cargada en la venta (la misma con que se convirtió a pesos, ADR-058): el
 * total se redondea al centavo y cada componente (alícuotas, exento, no
 * gravado, tributos) se reparte por resto mayor, así el comprobante cierra
 * exacto (breakdownCloses) igual que una NC o ND.
 */
export function toCurrencyBreakdown(b: Breakdown, fx: number): Breakdown {
  if (!(fx > 0)) throw new Error("fx_invalid");
  const target = Math.round((b.ImpTotal / fx) * 100) / 100;
  return debitBreakdown(b, target);
}

/** Cotización con hasta 6 decimales (Double 4+6), sin ceros de más. 1 → "1". */
export function fmtCotiz(n: number): string {
  return String(Number((Math.round(n * 1e6) / 1e6).toFixed(6)));
}

/** Día hábil anterior (lunes a viernes; los feriados los resuelve ARCA). AAAAMMDD. */
export function prevBusinessDay(ymd: string): string {
  let d = addDaysYmd(ymd, -1);
  for (;;) {
    const w = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))).getUTCDay();
    if (w !== 0 && w !== 6) return d;
    d = addDaysYmd(d, -1);
  }
}

/**
 * Fecha de la cotización a pedir (10038): el día hábil anterior a la fecha
 * del comprobante si es anterior a hoy; si no, el anterior a hoy.
 */
export function cotizDate(cbteFch: string, today: string): string {
  return prevBusinessDay(cbteFch < today ? cbteFch : today);
}

/** Tolerancia entre la cotización de ARCA y la cargada en la venta (tarjeta FIS-013). */
export const FX_TOLERANCE = 0.1;

/** La cotización de ARCA no se aleja más de FX_TOLERANCE de la cargada. */
export function fxWithinTolerance(loaded: number, arca: number, tol = FX_TOLERANCE): boolean {
  if (!(loaded > 0) || !(arca > 0)) return false;
  return Math.abs(arca - loaded) / loaded <= tol + 1e-12;
}
