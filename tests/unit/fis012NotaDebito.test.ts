// @vitest-environment node
// FIS-012 (ADR-288): nota de débito del negocio. Importes (debitBreakdown con
// la proporción de alícuotas de la factura), tipo por letra, CbtesAsoc,
// fecha, Libro IVA y helpers de la UI. ARCA falso: nunca se llama a ARCA.
import { describe, expect, it } from "vitest";
import {
  breakdownCloses,
  breakdownFromSale,
  cbteTipoFor,
  debitBreakdown,
  scaleBreakdown,
  type TaxLine,
} from "@/supabase/functions/_shared/arca/comprobante";
import { detalleFor, planDocument, processDocument, tiposForEmitter, type Snapshot, type WorkerDeps } from "@/supabase/functions/_shared/arca/worker";
import { createWsfeClient, type FetchLike } from "@/supabase/functions/_shared/arca/client";
import { humanError } from "@/supabase/functions/_shared/arca/errors";
import { ventaBreakdown, type LibroVentaDoc } from "@/lib/tax/libroIva";
import { debitInvoiceFor, debitReason, debitTipoFor, validateDebitNote } from "@/lib/arca/debitNote";
import { ORIGIN_LABEL } from "@/lib/arca/labels";
import { saleTimeline } from "@/lib/sales/salesList";
import * as F from "../fixtures/arcaSoap";

const cents = (v: number) => Math.round(v * 100);
const NOW = new Date("2026-12-30T15:00:00Z");

const IVA21: TaxLine = { kind: "iva", tax: "iva", rate_code: "21", rate: 21, base: 1000, amount: 210, arca_id: 5 };
const IVA105: TaxLine = { kind: "iva", tax: "iva", rate_code: "10.5", rate: 10.5, base: 1000, amount: 105, arca_id: 4 };
const PERC: TaxLine = { kind: "perception", tax: "iibb", rate_code: null, rate: 3, base: 2000, amount: 60, arca_id: 7, name: "Percepción IIBB" };

function debitSnap(over: Partial<Snapshot["document"]> = {}, extra: Partial<Snapshot> = {}): Snapshot {
  return {
    document: {
      id: "nd-1",
      tenant_id: "t1",
      sale_id: "s1",
      origin: "debit",
      environment: "homologacion",
      cbte_letter: "B",
      cbte_tipo: 7,
      pto_vta: 3,
      cbte_nro: null,
      cbte_fch: null,
      imp_total: 121,
      doc_tipo: null,
      doc_nro: null,
      concepto: 1,
      status: "enviando",
      attempts: 1,
      created_at: "2026-12-30T14:50:00Z",
      ...over,
    },
    sale: {
      id: "s1",
      created_at: "2026-12-01T12:00:00Z",
      total: 2315,
      cbte_letter: "B",
      receptor: { iva_condition: "consumidor_final", arca_condition_id: 5, arca_doc_type: 99, doc_number: "0" },
    },
    tax_lines: [IVA21, IVA105],
    has_services: false,
    has_goods: true,
    return_total: null,
    credited_total: 0,
    prior_credits: [],
    assoc: { cbte_tipo: 6, pto_vta: 3, cbte_nro: 21, cbte_fch: "2026-12-01", imp_total: 2315 },
    emitter: { cuit: "30500000003", iva_condition: "responsable_inscripto" },
    last_fch: null,
    settings: { max_attempts: 10, auth_mode: "propio", caea_enabled: false, caea_pto_vta: null, caea_timeout_seconds: 10 },
    ...extra,
  };
}

describe("tipo de la nota de débito por letra (espejo de arca_cbte_tipo)", () => {
  it("A → 2, B → 7, C → 12 (M → 52)", () => {
    expect(cbteTipoFor("A", "nd")).toBe(2);
    expect(cbteTipoFor("B", "nd")).toBe(7);
    expect(cbteTipoFor("C", "nd")).toBe(12);
    expect(cbteTipoFor("M", "nd")).toBe(52);
  });

  it("la ND usa la letra de la factura asociada, nunca la recalcula", () => {
    expect(debitTipoFor({ cbte_tipo: 1, cbte_letter: "B" })).toBe(2);
    expect(debitTipoFor({ cbte_tipo: 6 })).toBe(7);
    expect(debitTipoFor({ cbte_tipo: 11 })).toBe(12);
    expect(debitTipoFor({ cbte_tipo: null, cbte_letter: "C" })).toBe(12);
  });

  it("la serie de CAEA también sincroniza las ND", () => {
    expect(tiposForEmitter("responsable_inscripto")).toEqual([1, 2, 3, 6, 7, 8]);
    expect(tiposForEmitter("monotributo")).toEqual([11, 12, 13]);
  });
});

describe("debitBreakdown: el importe con la proporción de alícuotas de la factura", () => {
  it("una sola alícuota (21 %): $121 → neto 100 + IVA 21", () => {
    const full = breakdownFromSale("B", { total: 1210 }, [IVA21]);
    const b = debitBreakdown(full, 121);
    expect(b).toMatchObject({ ImpTotal: 121, ImpNeto: 100, ImpIVA: 21, Iva: [{ Id: 5, BaseImp: 100, Importe: 21 }] });
    expect(breakdownCloses(b)).toBe(true);
  });

  it("21 % y 10,5 %: cada alícuota mantiene su proporción y la suma da exacto", () => {
    const full = breakdownFromSale("A", { total: 2315 }, [IVA21, IVA105]);
    const b = debitBreakdown(full, 231.5);
    expect(b.ImpTotal).toBe(231.5);
    expect(b.Iva).toEqual([
      { Id: 4, BaseImp: 100, Importe: 10.5 },
      { Id: 5, BaseImp: 100, Importe: 21 },
    ]);
    expect(breakdownCloses(b)).toBe(true);
  });

  it("importes que no dividen justo: resto mayor en centavos, siempre cierra", () => {
    const full = breakdownFromSale("A", { total: 2315 }, [IVA21, IVA105]);
    for (const t of [0.01, 0.03, 1, 7.77, 99.99, 333.33, 1234.56]) {
      const b = debitBreakdown(full, t);
      expect(cents(b.ImpTotal), String(t)).toBe(cents(t));
      expect(breakdownCloses(b), String(t)).toBe(true);
    }
  });

  it("puede superar el total de la factura (la NC no: scaleBreakdown topea)", () => {
    const full = breakdownFromSale("B", { total: 1210 }, [IVA21]);
    const b = debitBreakdown(full, 2420);
    expect(b).toMatchObject({ ImpTotal: 2420, ImpNeto: 2000, ImpIVA: 420 });
    expect(scaleBreakdown(full, 2420).ImpTotal).toBe(1210);
  });

  it("factura C: todo neto, sin IVA discriminado", () => {
    const full = breakdownFromSale("C", { total: 1000 }, []);
    const b = debitBreakdown(full, 150);
    expect(b).toMatchObject({ ImpTotal: 150, ImpNeto: 150, ImpIVA: 0, Iva: [] });
    expect(breakdownCloses(b)).toBe(true);
  });

  it("con percepción: el tributo entra en la proporción y su base se escala", () => {
    // Factura A: neto 2000 + IVA 420 + percepción IIBB 60 = 2480.
    const lines: TaxLine[] = [{ ...IVA21, base: 2000, amount: 420 }, PERC];
    const f = breakdownFromSale("A", { total: 2480 }, lines);
    expect(breakdownCloses(f)).toBe(true);
    const b = debitBreakdown(f, 248);
    expect(b).toMatchObject({ ImpTotal: 248, ImpNeto: 200, ImpIVA: 42, ImpTrib: 6 });
    expect(b.Tributos[0]).toMatchObject({ Id: 7, BaseImp: 200, Importe: 6 });
    expect(breakdownCloses(b)).toBe(true);
  });

  it("montos grandes sin perder centavos (aritmética entera)", () => {
    const lines: TaxLine[] = [{ ...IVA21, base: 80_000_000, amount: 16_800_000 }, { ...PERC, base: 80_000_000, amount: 2_400_000 }];
    const f = breakdownFromSale("A", { total: 99_200_000 }, lines);
    const b = debitBreakdown(f, 12_345_678.91);
    expect(cents(b.ImpTotal)).toBe(cents(12_345_678.91));
    expect(breakdownCloses(b)).toBe(true);
  });
});

describe("worker: plan y detalle de la ND", () => {
  it("importe propio (imp_total), proporción de la factura y CbtesAsoc a la factura", () => {
    const s = debitSnap();
    const p = planDocument(s);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.plan.breakdown).toMatchObject({ ImpTotal: 121 });
    expect(breakdownCloses(p.plan.breakdown)).toBe(true);
    // Fecha de la ND, no la de la factura.
    expect(p.plan.saleYmd).toBe("20261230");
    const det = detalleFor(s, p.plan, 5, "20261230", "30500000003");
    expect(det.CbtesAsoc).toEqual([{ Tipo: 6, PtoVta: 3, Nro: 21, Cuit: "30500000003", CbteFch: "20261201" }]);
    expect(det.PeriodoAsoc).toBeUndefined();
  });

  it("sin factura asociada no sale; sin importe tampoco", () => {
    expect(planDocument(debitSnap({}, { assoc: null }))).toEqual({ ok: false, code: "nota_debito_sin_factura" });
    expect(planDocument(debitSnap({ imp_total: 0 }))).toEqual({ ok: false, code: "nota_debito_sin_importe" });
    expect(humanError("nota_debito_sin_factura").title).toMatch(/factura asociada/);
  });

  it("ND A a un receptor sin CUIT: requiere acción", () => {
    const s = debitSnap({ cbte_letter: "A", cbte_tipo: 2 });
    expect(planDocument(s)).toEqual({ ok: false, code: "receptor_sin_cuit" });
  });

  it("de punta a punta con ARCA falso: pide tipo 7 con CbtesAsoc y aprueba", async () => {
    const calls: { op: string; body: string }[] = [];
    const routes: Record<string, string> = { FECompUltimoAutorizado: F.ULTIMO(4, 3, 7), FECAESolicitar: F.CAE_APROBADO(5, "76412345678901", "20270109", "20261230") };
    const fetcher: FetchLike = async (_url, init) => {
      const op = (init.headers.SOAPAction ?? "").replace(/"/g, "").split("/").pop() ?? "";
      calls.push({ op, body: init.body });
      const r = routes[op];
      if (!r) throw new Error(`sin fixture para ${op}`);
      return { status: 200, text: async () => r };
    };
    const log: { fn: string; p: Record<string, unknown> }[] = [];
    let current = debitSnap();
    const deps: WorkerDeps = {
      now: () => NOW,
      auth: async () => ({ ok: true, auth: { token: "T", sign: "S", cuit: "30500000003" } }),
      wsfe: () => createWsfeClient({ fetch: fetcher, endpoints: { wsaa: "http://localhost/wsaa", wsfe: "http://localhost/wsfe" } }),
      cuitFor: () => "30500000003",
      db: {
        snapshot: async () => current,
        markSending: async (_id, p) => {
          log.push({ fn: "markSending", p });
          current = { ...current, document: { ...current.document, cbte_nro: p.cbte_nro as number } };
        },
        applyResult: async (_id, p) => void log.push({ fn: "applyResult", p }),
        caeaIssue: async () => null,
        setQr: async () => undefined,
        informResult: async () => undefined,
        logEvent: async () => undefined,
      },
    };
    const r = await processDocument(deps, "nd-1");
    expect(r.outcome).toBe("aprobado");
    const req = calls.find((c) => c.op === "FECAESolicitar")!.body;
    expect(req).toContain("<ar:CbteTipo>7</ar:CbteTipo>");
    expect(req).toContain("<ar:CbteAsoc><ar:Tipo>6</ar:Tipo><ar:PtoVta>3</ar:PtoVta><ar:Nro>21</ar:Nro>");
    expect(req).toContain("<ar:ImpTotal>121.00</ar:ImpTotal>");
    expect(log.find((x) => x.fn === "markSending")?.p).toMatchObject({ cbte_nro: 5, imp_total: 121 });
  });
});

describe("Libro IVA: la ND con el mismo cálculo que el worker", () => {
  it("ventaBreakdown de una ND = debitBreakdown de la factura", () => {
    const d: LibroVentaDoc = {
      id: "nd-1",
      origin: "debit",
      cbte_tipo: 7,
      pto_vta: 3,
      cbte_nro: 5,
      cbte_fch: "2026-12-30",
      concepto: 1,
      doc_tipo: 99,
      doc_nro: "0",
      imp_total: 231.5,
      receptor_name: null,
      sale: { total: 2315 },
      tax_lines: [IVA21, IVA105],
    };
    const b = ventaBreakdown(d)!;
    expect(b.ImpTotal).toBe(231.5);
    expect(b.Iva.map((x) => [x.Id, x.BaseImp, x.Importe])).toEqual([
      [4, 100, 10.5],
      [5, 100, 21],
    ]);
  });
});

describe("UI: qué venta admite ND, motivo y validación", () => {
  const inv = { id: "f1", origin: "sale", status: "aprobado", cbte_tipo: 6, cbte_letter: "B" };

  it("sólo sobre la factura aprobada de una venta completada", () => {
    expect(debitInvoiceFor([inv], "completed")).toBe(inv);
    expect(debitInvoiceFor([inv], "voided")).toBeNull();
    expect(debitInvoiceFor([{ ...inv, status: "pendiente" }], "completed")).toBeNull();
    expect(debitInvoiceFor([{ ...inv, origin: "return", cbte_tipo: 8 }], "completed")).toBeNull();
    expect(debitInvoiceFor([{ ...inv, cbte_tipo: 19, cbte_letter: "E" }], "completed")).toBeNull();
  });

  it("motivo con el tipo y validación del importe", () => {
    expect(debitReason("interes", "  pago fuera de término ")).toBe("Interés: pago fuera de término");
    expect(debitReason("recargo", "")).toBe("Recargo");
    expect(validateDebitNote({ amount: "150,555", detail: "Mora" })).toEqual({ ok: true, amount: 150.56 });
    expect(validateDebitNote({ amount: "0", detail: "Mora" }).ok).toBe(false);
    expect(validateDebitNote({ amount: "", detail: "Mora" }).ok).toBe(false);
    expect(validateDebitNote({ amount: 10, detail: "ab" }).ok).toBe(false);
    expect(validateDebitNote({ amount: 1e13, detail: "Mora" }).ok).toBe(false);
  });

  it("etiquetas: origen e historial", () => {
    expect(ORIGIN_LABEL.debit).toBe("Nota de débito");
    const t = saleTimeline({
      sale: { created_at: "2026-12-01T12:00:00Z" } as never,
      fiscal: [{ origin: "debit", status: "aprobado", approved_at: "2026-12-30T15:00:00Z", created_at: "2026-12-30T14:50:00Z" }],
    });
    expect(t.map((s) => s.label)).toContain("Nota de débito aprobada");
  });
});
