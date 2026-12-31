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
};

export function letterOfTipo(tipo: number): Letter | null {
  for (const [l, m] of Object.entries(TIPOS)) if (Object.values(m).includes(tipo)) return l as Letter;
  return null;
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
