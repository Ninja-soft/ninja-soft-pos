// @vitest-environment node
// FIS-070: varias NC parciales de la misma factura no pueden sumar más que lo
// facturado en ningún componente (antes cada una escalaba la factura entera y
// podían pasarse 1 centavo), y el reparto por resto mayor es exacto en
// centavos enteros (antes `number`: desde unos $2M podía mover un centavo).
import { describe, expect, it } from "vitest";
import {
  allocate,
  breakdownCloses,
  breakdownFromSale,
  scaleBreakdown,
  type Breakdown,
  type TaxLine,
} from "@/supabase/functions/_shared/arca/comprobante";
import { planDocument, type Snapshot } from "@/supabase/functions/_shared/arca/worker";
import { ventaBreakdown, type LibroVentaDoc } from "@/lib/tax/libroIva";
import { allocate as allocateEngine } from "@/lib/tax/engine";
import { prorateTaxLines } from "@/lib/sales/financialCreditNote";

const c = (x: number) => Math.round(x * 100);

/** Cada componente del comprobante en centavos, con clave estable. */
function comps(b: Breakdown): Record<string, number> {
  const out: Record<string, number> = {
    total: c(b.ImpTotal),
    conc: c(b.ImpTotConc),
    neto: c(b.ImpNeto),
    opex: c(b.ImpOpEx),
    trib: c(b.ImpTrib),
    iva: c(b.ImpIVA),
  };
  for (const x of b.Iva) {
    out[`base${x.Id}`] = c(x.BaseImp);
    out[`iva${x.Id}`] = c(x.Importe);
  }
  b.Tributos.forEach((x, i) => {
    out[`trib${i}`] = c(x.Importe);
    out[`tribBase${i}`] = c(x.BaseImp);
  });
  return out;
}

function sumComps(bs: Breakdown[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of bs) for (const [k, v] of Object.entries(comps(b))) out[k] = (out[k] ?? 0) + v;
  return out;
}

/** Las NC en orden, cada una con las anteriores (como arca_snapshot.prior_credits). */
function chain(full: Breakdown, totals: number[], cumulative = true): Breakdown[] {
  return totals.map((t, i) => scaleBreakdown(full, t, cumulative ? totals.slice(0, i) : []));
}

// Factura B de $4,54: 21 % sobre $1,00 y 10,5 % sobre $3,01.
const LINES: TaxLine[] = [
  { kind: "iva", tax: "iva", rate_code: "21", rate: 21, base: 1, amount: 0.21, arca_id: 5 },
  { kind: "iva", tax: "iva", rate_code: "10.5", rate: 10.5, base: 3.01, amount: 0.32, arca_id: 4 },
];
const THIRDS = [1.51, 1.51, 1.52];

describe("FIS-070 · NC parciales de la misma factura", () => {
  const full = breakdownFromSale("B", { total: 4.54 }, LINES);

  it("reproduce el bug: escalando cada NC por separado, tres tercios suman 1 centavo de IVA 10,5 % de más", () => {
    const sum = sumComps(chain(full, THIRDS, false));
    expect(sum.total).toBe(454);
    expect(sum.iva4).toBe(c(0.32) + 1);
    expect(sum.iva).toBe(c(0.53) + 1);
  });

  it("con las anteriores: Σ NC = factura exacta en cada componente y cada NC cierra", () => {
    const ncs = chain(full, THIRDS);
    ncs.forEach((nc, i) => {
      expect(c(nc.ImpTotal), `NC ${i}`).toBe(c(THIRDS[i]!));
      expect(breakdownCloses(nc), `NC ${i}`).toBe(true);
    });
    expect(sumComps(ncs)).toEqual(comps(full));
  });

  it("la primera NC no cambia (sin anteriores es el cálculo de siempre)", () => {
    expect(scaleBreakdown(full, 1.51, [])).toEqual(scaleBreakdown(full, 1.51));
  });

  it("si las anteriores no cierran con esta NC (suman más que la factura), escala la factura entera como antes", () => {
    expect(scaleBreakdown(full, 1.51, [4, 1])).toEqual(scaleBreakdown(full, 1.51));
  });

  it("con percepciones e internos: Σ ≤ factura en cada componente, nunca negativo, y la que completa lleva el resto", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let k = 0; k < 400; k++) {
      const b21 = Math.round(rnd() * 100000) / 100;
      const b105 = Math.round(rnd() * 50000) / 100;
      const i21 = Math.round(b21 * 21) / 100;
      const i105 = Math.round(b105 * 10.5) / 100;
      const perc = Math.round(rnd() * 3000) / 100;
      const intern = Math.round(rnd() * 500) / 100;
      const exento = Math.round(rnd() * 2000) / 100;
      const lines: TaxLine[] = [
        { kind: "iva", tax: "iva", rate_code: "21", rate: 21, base: b21, amount: i21, arca_id: 5 },
        { kind: "iva", tax: "iva", rate_code: "10.5", rate: 10.5, base: b105, amount: i105, arca_id: 4 },
        { kind: "iva", tax: "iva", rate_code: "exento", rate: 0, base: exento, amount: 0, arca_id: 2 },
        { kind: "perception", tax: "iibb", rate_code: null, rate: 1.5, base: b21 + b105, amount: perc, arca_id: 2, jurisdiction: "902", name: "IIBB" },
        { kind: "internos", tax: "internos", rate_code: null, rate: null, base: b21, amount: intern, arca_id: 4 },
      ];
      const total = (c(b21) + c(b105) + c(i21) + c(i105) + c(perc) + c(intern) + c(exento)) / 100;
      const f = breakdownFromSale("A", { total }, lines);
      expect(breakdownCloses(f)).toBe(true);
      const n = 2 + Math.floor(rnd() * 4);
      const T = c(total);
      const cuts = Array.from({ length: n - 1 }, () => Math.floor(rnd() * T)).sort((a, b) => a - b);
      const totals = [...cuts, T].map((x, i, a) => (x - (i ? a[i - 1]! : 0)) / 100).filter((x) => x > 0);
      const ncs = chain(f, totals);
      for (const nc of ncs) {
        expect(breakdownCloses(nc)).toBe(true);
        for (const v of Object.values(comps(nc))) expect(v).toBeGreaterThanOrEqual(0);
      }
      const sum = sumComps(ncs);
      expect(sum).toEqual(comps(f));
      // Devolución parcial (sin completar la factura): nunca pasa.
      const partial = sumComps(ncs.slice(0, -1));
      for (const [key, v] of Object.entries(partial)) expect(v, key).toBeLessThanOrEqual(comps(f)[key]!);
    }
  });
});

describe("FIS-070 · worker y Libro IVA usan las NC anteriores", () => {
  const base = (origin: "return" | "void", imp: number, extra: Partial<Snapshot>): Snapshot => ({
    document: {
      id: "d", tenant_id: "t", sale_id: "s", origin, environment: "homologacion", cbte_letter: "B", cbte_tipo: 8,
      pto_vta: 3, cbte_nro: null, cbte_fch: null, imp_total: imp, doc_tipo: null, doc_nro: null, status: "enviando", attempts: 1,
    },
    sale: { id: "s", created_at: "2026-12-01T12:00:00Z", total: 4.54, cbte_letter: "B", receptor: { arca_doc_type: 99, arca_condition_id: 5 } },
    tax_lines: LINES,
    has_services: false,
    has_goods: true,
    return_total: null,
    credited_total: 0,
    assoc: null,
    emitter: { cuit: "30500000003", iva_condition: "responsable_inscripto" },
    last_fch: null,
    settings: null,
    ...extra,
  });
  const plan = (s: Snapshot) => {
    const p = planDocument(s);
    if (!p.ok) throw new Error(p.code);
    return p.plan.breakdown;
  };

  it("tres devoluciones de 1/3: la suma de las NC del worker es la factura exacta", () => {
    const ncs = THIRDS.map((t, i) => plan(base("return", t, { return_total: t, prior_credits: THIRDS.slice(0, i) })));
    expect(sumComps(ncs)).toEqual(comps(breakdownFromSale("B", { total: 4.54 }, LINES)));
  });

  it("anulación después de dos devoluciones: lleva justo lo que queda", () => {
    const prior = THIRDS.slice(0, 2);
    const v = plan(base("void", 1.52, { credited_total: 3.02, prior_credits: prior }));
    const ncs = [...prior.map((t, i) => plan(base("return", t, { return_total: t, prior_credits: prior.slice(0, i) }))), v];
    expect(c(v.ImpTotal)).toBe(152);
    expect(sumComps(ncs)).toEqual(comps(breakdownFromSale("B", { total: 4.54 }, LINES)));
  });

  it("sin prior_credits en la foto (base vieja): el cálculo de siempre", () => {
    const s = base("return", 1.51, { return_total: 1.51 });
    expect(plan(s)).toEqual(scaleBreakdown(breakdownFromSale("B", { total: 4.54 }, LINES), 1.51));
  });

  it("el Libro IVA recalcula la NC igual que el worker", () => {
    const doc = (t: number, prior: number[]): LibroVentaDoc => ({
      id: "d", origin: "return", cbte_tipo: 8, pto_vta: 3, cbte_nro: 1, cbte_fch: "20261201", concepto: 1,
      doc_tipo: 99, doc_nro: "0", imp_total: t, receptor_name: null, sale: { total: 4.54 }, tax_lines: LINES, prior_credits: prior,
    });
    THIRDS.forEach((t, i) => {
      const prior = THIRDS.slice(0, i);
      expect(ventaBreakdown(doc(t, prior))).toEqual(plan(base("return", t, { return_total: t, prior_credits: prior })));
    });
  });
});

describe("FIS-070 · allocate en centavos enteros", () => {
  // Venta de ~$3,2M: con `number`, el desempate del resto mayor daba el
  // centavo al componente equivocado ([61647663, 27720434, 142967922]).
  const T = 232336019;
  const W = [85201463, 38311614, 197591854];
  const EXACT = [61647664, 27720433, 142967922];

  it("da el reparto exacto (como _tax_allocate en SQL) y suma el total", () => {
    expect(allocateEngine(T, W)).toEqual(EXACT);
    expect(allocate(T, W)).toEqual(EXACT);
    expect(allocate(T, W).reduce((a, x) => a + x, 0)).toBe(T);
  });

  it("casos chicos de siempre", () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocate(0, [1, 2])).toEqual([0, 0]);
    expect(allocate(10, [0, -5, 0])).toEqual([0, 0, 0]);
    expect(allocate(5, [-3, 2])).toEqual([0, 5]);
  });

  it("el prorrateo de la NC financiera usa el mismo reparto exacto", () => {
    // Factura de $3,2M con tres líneas: la NC por $2,32M reparte como el exacto.
    const lines = [
      { kind: "iva", tax: "iva", rate_code: "21", rate: 21, base: W[0]! / 100, amount: W[1]! / 100, arca_id: 5 },
      { kind: "perception", tax: "iibb", rate_code: null, rate: 1, base: 0, amount: W[2]! / 100, arca_id: 2 },
    ];
    const total = (W[0]! + W[1]! + W[2]!) / 100;
    const out = prorateTaxLines(total, lines, T / 100);
    expect(out.reduce((a, l) => a + c(l.base) + (l.kind === "iva" ? c(l.amount) : 0) + (l.kind !== "iva" ? c(l.amount) : 0), 0)).toBe(T);
    expect(out.map((l) => c(l.amount))).toEqual([EXACT[1], EXACT[2]]);
  });
});
