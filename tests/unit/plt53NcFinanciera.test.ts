// @vitest-environment node
// PLT-53 (H168, ADR-254): nota de crédito financiera. Importe / %, prorrateo
// del IVA (espejo de _fcn_tax_lines) y el pedido a ARCA con CbtesAsoc (o
// PeriodoAsoc sin factura). Nunca se llama a ARCA.
import { describe, expect, it } from "vitest";
import {
  creditLinesClose,
  financialCreditErrorMessage,
  generalRateLines,
  prorateTaxLines,
  resolveCreditAmount,
  type CreditTaxLine,
} from "@/lib/sales/financialCreditNote";
import { detalleFor, periodoAsocFor, planDocument, type Snapshot } from "@/supabase/functions/_shared/arca/worker";
import { buildFECAESolicitar } from "@/supabase/functions/_shared/arca/wsfe";
import { PIN_ACTIONS, DEFAULT_POLICY } from "@/lib/security/pinPolicy";
import { CAPABILITIES } from "@/lib/permissions/capabilities";

const AUTH = { token: "TOKEN", sign: "SIGN", cuit: "30500000003" };
const iva21 = (base: number, amount: number): CreditTaxLine => ({
  kind: "iva",
  tax: "iva",
  rate_code: "21",
  rate: 21,
  base,
  amount,
  arca_id: 5,
});

describe("importe de la NC", () => {
  it("10 % de $10.000 son $1.000", () => {
    expect(resolveCreditAmount({ pct: 10, saleTotal: 10000 })).toEqual({ ok: true, amount: 1000 });
  });
  it("importe o %, uno solo; % sólo con factura; rango", () => {
    expect(resolveCreditAmount({ amount: 1, pct: 1, saleTotal: 10 })).toMatchObject({ code: "amount_or_pct" });
    expect(resolveCreditAmount({})).toMatchObject({ code: "amount_or_pct" });
    expect(resolveCreditAmount({ pct: 5 })).toMatchObject({ code: "pct_requires_sale" });
    expect(resolveCreditAmount({ pct: 0, saleTotal: 10 })).toMatchObject({ code: "invalid_pct" });
    expect(resolveCreditAmount({ pct: 100.01, saleTotal: 10 })).toMatchObject({ code: "invalid_pct" });
    expect(resolveCreditAmount({ amount: 0 })).toMatchObject({ code: "invalid_amount" });
    expect(resolveCreditAmount({ amount: 0.004 })).toMatchObject({ code: "invalid_amount" });
  });
  it("tope: lo que le queda a la factura, al centavo", () => {
    expect(resolveCreditAmount({ amount: 9000, remaining: 9000 })).toEqual({ ok: true, amount: 9000 });
    expect(resolveCreditAmount({ amount: 9000.01, remaining: 9000 })).toMatchObject({ code: "amount_exceeds_balance" });
  });
  it("% con centavos: redondeo a centavo", () => {
    expect(resolveCreditAmount({ pct: 33.33, saleTotal: 100.01 })).toEqual({ ok: true, amount: 33.33 });
  });
});

describe("prorrateo del IVA", () => {
  it("10 % de una factura de $10.000 al 21 %: base 826,45 + IVA 173,55", () => {
    const lines = prorateTaxLines(10000, [iva21(8264.46, 1735.54)], 1000);
    expect(lines).toEqual([expect.objectContaining({ base: 826.45, amount: 173.55, arca_id: 5 })]);
    expect(creditLinesClose(lines, 1000)).toBe(true);
  });

  it("varias alícuotas, internos y percepción: siempre cierra al centavo", () => {
    const src: CreditTaxLine[] = [
      iva21(1000, 210),
      { kind: "iva", tax: "iva", rate_code: "10.5", rate: 10.5, base: 500, amount: 52.5, arca_id: 4 },
      { kind: "internos", tax: "internos", rate_code: null, rate: null, base: 0, amount: 37.5, arca_id: null },
      { kind: "perception", tax: "iibb", rate_code: null, rate: 3, base: 1500, amount: 45, arca_id: null, jurisdiction: "901" },
    ];
    const total = 1000 + 210 + 500 + 52.5 + 37.5 + 45;
    for (const amount of [0.01, 1, 333.33, 917.77, total]) {
      const out = prorateTaxLines(total, src, amount);
      expect(creditLinesClose(out, amount), String(amount)).toBe(true);
      expect(out.every((l) => l.amount >= 0 && l.base >= 0)).toBe(true);
    }
    // El 100 % devuelve exactamente la factura.
    const full = prorateTaxLines(total, src, total);
    expect(full.map((l) => [l.base, l.amount])).toEqual([
      [1000, 210],
      [500, 52.5],
      [0, 37.5],
      [1500, 45],
    ]);
  });

  it("lo que el desglose no explica (exento, no gravado) va a la base de la primera línea", () => {
    // $1.210 gravado + $100 exento.
    const out = prorateTaxLines(1310, [iva21(1000, 210)], 131);
    expect(out[0]).toMatchObject({ base: 110, amount: 21 });
    expect(creditLinesClose(out, 131)).toBe(true);
  });

  it("sin factura: la alícuota general; letra C sin IVA", () => {
    const r = { code: "21", rate: 21, arca_id: 5, kind: "gravado" };
    expect(generalRateLines(605, r, "B")).toEqual([expect.objectContaining({ base: 500, amount: 105, arca_id: 5 })]);
    expect(generalRateLines(1000, r, "B")[0]).toMatchObject({ base: 826.45, amount: 173.55 });
    expect(generalRateLines(1000, r, "C")).toEqual([]);
    expect(generalRateLines(100, { code: "0", rate: 0, arca_id: 3, kind: "gravado" }, "B")[0]).toMatchObject({ base: 100, amount: 0 });
  });
});

function snap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    document: {
      id: "doc-nc",
      tenant_id: "t1",
      sale_id: "s1",
      origin: "financial_credit",
      environment: "homologacion",
      cbte_letter: "B",
      cbte_tipo: 8,
      pto_vta: 3,
      cbte_nro: null,
      cbte_fch: null,
      imp_total: 1000,
      doc_tipo: null,
      doc_nro: null,
      status: "enviando",
      attempts: 1,
    },
    // arca_snapshot ya trae el importe de la nota como total y su desglose.
    sale: {
      id: "s1",
      created_at: "2026-12-28T15:00:00Z",
      total: 1000,
      cbte_letter: "B",
      receptor: { iva_condition: "consumidor_final", arca_condition_id: 5, arca_doc_type: 99, doc_number: "0" },
    },
    tax_lines: [iva21(826.45, 173.55)],
    has_services: false,
    has_goods: true,
    return_total: null,
    credited_total: 1000,
    assoc: { cbte_tipo: 6, pto_vta: 3, cbte_nro: 21, cbte_fch: "2026-12-28", imp_total: 10000 },
    emitter: { cuit: "30500000003", iva_condition: "responsable_inscripto" },
    last_fch: null,
    settings: { max_attempts: 10, auth_mode: "propio", caea_enabled: false, caea_pto_vta: null, caea_timeout_seconds: 10 },
    ...over,
  } as Snapshot;
}

describe("pedido a ARCA de la NC financiera", () => {
  it("con factura: NC B por $1.000 con CbtesAsoc a la factura y sin PeriodoAsoc", () => {
    const s = snap();
    const p = planDocument(s);
    if (!p.ok) throw new Error(p.code);
    expect(p.plan.breakdown).toMatchObject({ ImpTotal: 1000, ImpNeto: 826.45, ImpIVA: 173.55 });
    const d = detalleFor(s, p.plan, 7, "20261229", "30500000003");
    expect(d.CbtesAsoc).toEqual([{ Tipo: 6, PtoVta: 3, Nro: 21, Cuit: "30500000003", CbteFch: "20261228" }]);
    expect(d.PeriodoAsoc).toBeUndefined();
    const xml = buildFECAESolicitar(AUTH, 3, 8, d);
    expect(xml).toContain("<ar:CbteTipo>8</ar:CbteTipo>");
    expect(xml).toContain("<ar:ImpTotal>1000.00</ar:ImpTotal>");
    expect(xml).toContain("<ar:ImpNeto>826.45</ar:ImpNeto>");
    expect(xml).toContain("<ar:ImpIVA>173.55</ar:ImpIVA>");
    expect(xml).toMatch(
      /<ar:CbtesAsoc><ar:CbteAsoc><ar:Tipo>6<\/ar:Tipo><ar:PtoVta>3<\/ar:PtoVta><ar:Nro>21<\/ar:Nro><ar:Cuit>30500000003<\/ar:Cuit><ar:CbteFch>20261228<\/ar:CbteFch><\/ar:CbteAsoc><\/ar:CbtesAsoc>/,
    );
    expect(xml).not.toContain("PeriodoAsoc");
  });

  it("sin factura: PeriodoAsoc del mes del comprobante, sin CbtesAsoc", () => {
    const s = snap({
      assoc: null,
      document: { ...snap().document, sale_id: null, imp_total: 605 },
      sale: { ...snap().sale, id: null, total: 605 },
      tax_lines: [iva21(500, 105)],
    });
    const p = planDocument(s);
    if (!p.ok) throw new Error(p.code);
    const d = detalleFor(s, p.plan, 8, "20261229", "30500000003");
    expect(d.CbtesAsoc).toBeUndefined();
    expect(d.PeriodoAsoc).toEqual({ FchDesde: "20261201", FchHasta: "20261229" });
    const xml = buildFECAESolicitar(AUTH, 3, 8, d);
    expect(xml).toContain("<ar:PeriodoAsoc><ar:FchDesde>20261201</ar:FchDesde><ar:FchHasta>20261229</ar:FchHasta></ar:PeriodoAsoc>");
    expect(xml).not.toContain("CbtesAsoc");
    expect(xml).toContain("<ar:ImpTotal>605.00</ar:ImpTotal>");
  });

  it("una NC de devolución no informa PeriodoAsoc", () => {
    const s = snap({ document: { ...snap().document, origin: "return" }, return_total: 1000 });
    const p = planDocument(s);
    if (!p.ok) throw new Error(p.code);
    expect(detalleFor(s, p.plan, 7, "20261229", "30500000003").PeriodoAsoc).toBeUndefined();
  });

  it("periodoAsocFor", () => {
    expect(periodoAsocFor("20270131")).toEqual({ FchDesde: "20270101", FchHasta: "20270131" });
  });
});

describe("permiso, PIN y mensajes", () => {
  it("capacidad sales.credit_note: admin, alto riesgo, no en el Cajero por defecto", () => {
    const c = CAPABILITIES.find((x) => x.key === "sales.credit_note");
    expect(c).toMatchObject({ module: "ventas", risk: "high" });
  });
  it("PIN 'credit_note' apagado por defecto, en $", () => {
    expect(PIN_ACTIONS).toContain("credit_note");
    expect(DEFAULT_POLICY.credit_note).toEqual({ enabled: false, threshold: 0 });
  });
  it("mensajes en castellano", () => {
    expect(financialCreditErrorMessage({ message: "amount_exceeds_balance" })).toMatch(/supera/);
    expect(financialCreditErrorMessage({ message: "forbidden_capability" })).toMatch(/permiso/);
    expect(financialCreditErrorMessage({ message: "feature_not_in_plan: cuenta_corriente" })).toMatch(/cuenta corriente/);
    expect(financialCreditErrorMessage({ message: "customer_without_account" })).toMatch(/cuenta corriente/);
  });
});
