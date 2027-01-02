// @vitest-environment node
// FIS-013 (ADR-319): factura en moneda extranjera. Conversión y redondeo del
// desglose, MonCotiz (Double 4+6), CanMisMonExt, FEParamGetCotizacion (manual
// WSFEv1 "RG 4291 · Proyecto FE v4.0", revisión del 15/01/2025), el worker de
// punta a punta con ARCA falso (fixtures sintéticos: nunca se llama a ARCA) y
// la no regresión en pesos (mon_id null → la foto y el detalle de siempre).
import { describe, expect, it } from "vitest";
import {
  breakdownCloses,
  breakdownFromSale,
  cotizDate,
  fmtCotiz,
  fxWithinTolerance,
  isForeignCurrency,
  prevBusinessDay,
  toCurrencyBreakdown,
  type TaxLine,
} from "@/supabase/functions/_shared/arca/comprobante";
import {
  buildFEParamGetCotizacion,
  detalleXml,
  parseFEParamGetCotizacion,
  type CbteDetalle,
} from "@/supabase/functions/_shared/arca/wsfe";
import { detalleFor, planDocument, processDocument, type Snapshot, type WorkerDeps } from "@/supabase/functions/_shared/arca/worker";
import { createWsfeClient, type FetchLike } from "@/supabase/functions/_shared/arca/client";
import { humanError } from "@/supabase/functions/_shared/arca/errors";
import * as F from "../fixtures/arcaSoap";

const NOW = new Date("2026-12-30T15:00:00Z"); // miércoles
const AUTH = { token: "T", sign: "S", cuit: "30500000003" };
const IVA21: TaxLine = { kind: "iva", tax: "iva", rate_code: "21", rate: 21, base: 1_000_000, amount: 210_000, arca_id: 5 };

describe("helpers de moneda", () => {
  it("MonCotiz con hasta 6 decimales; PES sigue siendo 1", () => {
    expect(fmtCotiz(1)).toBe("1");
    expect(fmtCotiz(1000.5)).toBe("1000.5");
    expect(fmtCotiz(1234.5678919)).toBe("1234.567892");
    expect(fmtCotiz(0.1 + 0.2)).toBe("0.3");
  });

  it("día hábil anterior y fecha de la cotización (10038)", () => {
    expect(prevBusinessDay("20261230")).toBe("20261229"); // mié → mar
    expect(prevBusinessDay("20270104")).toBe("20270101"); // lun → vie
    expect(prevBusinessDay("20270103")).toBe("20270101"); // dom → vie
    // Comprobante anterior a hoy: el hábil anterior a su fecha; si no, el de hoy.
    expect(cotizDate("20261228", "20261230")).toBe("20261225");
    expect(cotizDate("20261230", "20261230")).toBe("20261229");
    expect(cotizDate("20270105", "20261230")).toBe("20261229");
  });

  it("tolerancia del 10 % contra la cotización cargada", () => {
    expect(fxWithinTolerance(1000, 1100)).toBe(true);
    expect(fxWithinTolerance(1000, 900)).toBe(true);
    expect(fxWithinTolerance(1000, 1100.01)).toBe(false);
    expect(fxWithinTolerance(1000, 899.99)).toBe(false);
    expect(fxWithinTolerance(0, 1000)).toBe(false);
  });

  it("isForeignCurrency: null, vacío y PES son pesos", () => {
    expect(isForeignCurrency({ mon_id: null })).toBe(false);
    expect(isForeignCurrency({ mon_id: "" })).toBe(false);
    expect(isForeignCurrency({ mon_id: "PES" })).toBe(false);
    expect(isForeignCurrency({ mon_id: "DOL" })).toBe(true);
    expect(isForeignCurrency(undefined)).toBe(false);
  });

  it("toCurrencyBreakdown: convierte con la cotización cargada y cierra al centavo", () => {
    const b = breakdownFromSale("A", { total: 1_210_000 }, [IVA21]);
    const u = toCurrencyBreakdown(b, 1000);
    expect(u).toMatchObject({ ImpTotal: 1210, ImpNeto: 1000, ImpIVA: 210, Iva: [{ Id: 5, BaseImp: 1000, Importe: 210 }] });
    expect(breakdownCloses(u)).toBe(true);
    // Cotización con decimales: el total se redondea y los componentes se
    // reparten por resto mayor (la suma da exacto).
    const odd = toCurrencyBreakdown(
      breakdownFromSale("A", { total: 1_000_000 }, [
        { ...IVA21, base: 700_000, amount: 147_000 },
        { kind: "iva", tax: "iva", rate_code: "10.5", rate: 10.5, base: 138_461.54, amount: 14_538.46, arca_id: 4 },
      ]),
      1234.567,
    );
    expect(odd.ImpTotal).toBe(Math.round((1_000_000 / 1234.567) * 100) / 100);
    expect(breakdownCloses(odd)).toBe(true);
    expect(() => toCurrencyBreakdown(b, 0)).toThrow();
  });
});

describe("WSFE: FEParamGetCotizacion y detalle", () => {
  it("arma el pedido con MonId y FchCotiz (opcional desde la v4.0)", () => {
    const x = buildFEParamGetCotizacion(AUTH, "DOL", "20261229");
    expect(x).toContain("<ar:FEParamGetCotizacion><ar:Auth>");
    expect(x).toContain("</ar:Auth><ar:MonId>DOL</ar:MonId><ar:FchCotiz>20261229</ar:FchCotiz></ar:FEParamGetCotizacion>");
    expect(buildFEParamGetCotizacion(AUTH, "DOL")).not.toContain("FchCotiz");
  });

  it("lee la cotización y los errores", () => {
    expect(parseFEParamGetCotizacion(F.COTIZACION("DOL", "1000.5", "20261229"))).toEqual({
      monId: "DOL",
      monCotiz: 1000.5,
      fchCotiz: "20261229",
      errors: [],
    });
    const e = parseFEParamGetCotizacion(F.COTIZACION_ERR());
    expect(e.monCotiz).toBeNull();
    expect(e.errors[0]?.code).toBe("12000");
  });

  const det = (over: Partial<CbteDetalle> = {}): CbteDetalle => ({
    Concepto: 1,
    DocTipo: 80,
    DocNro: "30712345679",
    CbteDesde: 1,
    CbteHasta: 1,
    CbteFch: "20261230",
    ImpTotal: 121,
    ImpTotConc: 0,
    ImpNeto: 100,
    ImpOpEx: 0,
    ImpTrib: 0,
    ImpIVA: 21,
    Iva: [{ Id: 5, BaseImp: 100, Importe: 21 }],
    Tributos: [],
    MonId: "PES",
    MonCotiz: 1,
    CondicionIVAReceptorId: 1,
    ...over,
  });

  it("PES: <MonCotiz>1</MonCotiz> y sin CanMisMonExt (10241), como siempre", () => {
    const x = detalleXml(det());
    expect(x).toContain("<ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz><ar:CondicionIVAReceptorId>1</ar:CondicionIVAReceptorId>");
    expect(x).not.toContain("CanMisMonExt");
    // Aunque alguien lo pase con PES, no se informa.
    expect(detalleXml(det({ CanMisMonExt: "N" }))).not.toContain("CanMisMonExt");
  });

  it("DOL: MonCotiz con decimales y CanMisMonExt entre MonCotiz y CondicionIVAReceptorId (orden del WSDL)", () => {
    const x = detalleXml(det({ MonId: "DOL", MonCotiz: 1000.5, CanMisMonExt: "S" }));
    expect(x).toContain(
      "<ar:MonId>DOL</ar:MonId><ar:MonCotiz>1000.5</ar:MonCotiz><ar:CanMisMonExt>S</ar:CanMisMonExt><ar:CondicionIVAReceptorId>1</ar:CondicionIVAReceptorId>",
    );
  });
});

function snap(over: Partial<Snapshot["document"]> = {}, extra: Partial<Snapshot> = {}): Snapshot {
  return {
    document: {
      id: "doc-1",
      tenant_id: "t1",
      sale_id: "s1",
      origin: "sale",
      environment: "homologacion",
      cbte_letter: "A",
      cbte_tipo: 1,
      pto_vta: 3,
      cbte_nro: null,
      cbte_fch: null,
      imp_total: 1_210_000,
      doc_tipo: null,
      doc_nro: null,
      concepto: 1,
      status: "enviando",
      attempts: 1,
      ...over,
    },
    sale: {
      id: "s1",
      created_at: "2026-12-30T14:00:00Z",
      total: 1_210_000,
      cbte_letter: "A",
      receptor: { iva_condition: "responsable_inscripto", arca_condition_id: 1, arca_doc_type: 80, doc_number: "30712345679" },
    },
    tax_lines: [IVA21],
    has_services: false,
    has_goods: true,
    return_total: null,
    credited_total: 0,
    prior_credits: [],
    assoc: null,
    emitter: { cuit: "30500000003", iva_condition: "responsable_inscripto" },
    last_fch: null,
    settings: { max_attempts: 10, auth_mode: "propio", caea_enabled: true, caea_pto_vta: 9, caea_timeout_seconds: 10 },
    ...extra,
  };
}

const DOL = { mon_id: "DOL", mon_fx: "1000.000000", mon_cancela: false };

describe("no regresión en pesos (invoice_currency null)", () => {
  it("la foto con mon_id null da el mismo plan y el mismo detalle que sin las columnas", () => {
    const antes = snap();
    const ahora = snap({ mon_id: null, mon_fx: null, mon_cancela: null });
    const pa = planDocument(antes);
    const pb = planDocument(ahora);
    expect(pb).toEqual(pa);
    if (!pa.ok || !pb.ok) throw new Error("plan");
    expect(pb.plan).not.toHaveProperty("moneda");
    const da = detalleFor(antes, pa.plan, 7, "20261230", "30500000003");
    const db = detalleFor(ahora, pb.plan, 7, "20261230", "30500000003");
    expect(db).toEqual(da);
    expect(db).toMatchObject({ MonId: "PES", MonCotiz: 1, ImpTotal: 1_210_000 });
    expect(db).not.toHaveProperty("CanMisMonExt");
    expect(detalleXml(db)).toBe(detalleXml(da));
  });
});

describe("worker en moneda extranjera", () => {
  it("planDocument: convierte con la cotización cargada; sin cotización → requiere acción", () => {
    const p = planDocument(snap(DOL));
    if (!p.ok) throw new Error(p.code);
    expect(p.plan.moneda).toEqual({ monId: "DOL", fx: 1000, cancela: false, pesosTotal: 1_210_000 });
    expect(p.plan.breakdown).toMatchObject({ ImpTotal: 1210, ImpNeto: 1000, ImpIVA: 210 });
    expect(planDocument(snap({ mon_id: "DOL", mon_fx: null }))).toEqual({ ok: false, code: "moneda_sin_cotizacion" });
    for (const c of ["moneda_sin_cotizacion", "cotizacion_no_disponible", "cotizacion_fuera_de_rango"]) {
      expect(humanError(c).title).not.toBe(c);
    }
  });

  it("NC de una factura en dólares: escala en pesos y convierte", () => {
    const nc = snap(
      { ...DOL, id: "nc-1", origin: "return", cbte_tipo: 3, imp_total: 605_000 },
      { return_total: 605_000, assoc: { cbte_tipo: 1, pto_vta: 3, cbte_nro: 7, cbte_fch: "2026-12-30", imp_total: 1_210_000 } },
    );
    const p = planDocument(nc);
    if (!p.ok) throw new Error(p.code);
    expect(p.plan.breakdown).toMatchObject({ ImpTotal: 605, ImpNeto: 500, ImpIVA: 105 });
    expect(p.plan.moneda?.pesosTotal).toBe(605_000);
  });

  it("de punta a punta con ARCA falso: cotización del hábil anterior, MonCotiz de ARCA, importes en dólares, imp_total en pesos y QR en DOL", async () => {
    const d = fakeDeps(snap({ ...DOL, mon_cancela: true }), {
      FECompUltimoAutorizado: F.ULTIMO(6, 3, 1),
      FEParamGetCotizacion: F.COTIZACION("DOL", "1020.25", "20261229"),
      FECAESolicitar: F.CAE_APROBADO(7, "76412345678901", "20270109", "20261230"),
    });
    const r = await processDocument(d.deps, "doc-1");
    expect(r.outcome).toBe("aprobado");
    const cot = d.calls.find((c) => c.op === "FEParamGetCotizacion")!.body;
    expect(cot).toContain("<ar:MonId>DOL</ar:MonId><ar:FchCotiz>20261229</ar:FchCotiz>");
    const req = d.calls.find((c) => c.op === "FECAESolicitar")!.body;
    expect(req).toContain("<ar:ImpTotal>1210.00</ar:ImpTotal>");
    expect(req).toContain("<ar:MonId>DOL</ar:MonId><ar:MonCotiz>1020.25</ar:MonCotiz><ar:CanMisMonExt>S</ar:CanMisMonExt>");
    expect(d.sending[0]).toMatchObject({ imp_total: 1_210_000 });
    const approved = d.results.find((x) => x.outcome === "aprobado")!;
    const qr = JSON.parse(Buffer.from(new URL(String(approved.qr_url)).searchParams.get("p")!, "base64").toString("utf8"));
    expect(qr).toMatchObject({ importe: 1210, moneda: "DOL", ctz: 1020.25 });
    expect(d.events).toEqual([expect.objectContaining({ action: "cotizacion_arca", error_code: "DOL" })]);
  });

  it("cotización de ARCA más de 10 % lejos de la cargada → requiere acción, sin pedir CAE", async () => {
    const d = fakeDeps(snap(DOL), {
      FECompUltimoAutorizado: F.ULTIMO(6, 3, 1),
      FEParamGetCotizacion: F.COTIZACION("DOL", "1150", "20261229"),
    });
    const r = await processDocument(d.deps, "doc-1");
    expect(r).toEqual({ outcome: "requiere_accion", detail: "cotizacion_fuera_de_rango" });
    expect(d.calls.some((c) => c.op === "FECAESolicitar")).toBe(false);
    expect(d.sending).toHaveLength(0);
  });

  it("ARCA no informa la cotización → requiere acción; sin respuesta → reintenta", async () => {
    const e = fakeDeps(snap(DOL), { FECompUltimoAutorizado: F.ULTIMO(6, 3, 1), FEParamGetCotizacion: F.COTIZACION_ERR() });
    expect(await processDocument(e.deps, "doc-1")).toEqual({ outcome: "requiere_accion", detail: "cotizacion_no_disponible" });
    const t = fakeDeps(snap(DOL), { FECompUltimoAutorizado: F.ULTIMO(6, 3, 1) });
    expect(await processDocument(t.deps, "doc-1")).toEqual({ outcome: "reintentar", detail: "sin_respuesta" });
    expect(t.calls.some((c) => c.op === "FECAESolicitar")).toBe(false);
  });

  it("en moneda extranjera no sale por CAEA: ARCA caído → reintenta por CAE", async () => {
    const d = fakeDeps(snap(DOL), {});
    const r = await processDocument(d.deps, "doc-1");
    expect(r.outcome).toBe("reintentar");
    expect(d.caeaCalls).toBe(0);
  });
});

function fakeDeps(s: Snapshot, routes: Record<string, string>) {
  let current = s;
  const out = {
    caeaCalls: 0,
    calls: [] as { op: string; body: string }[],
    sending: [] as Record<string, unknown>[],
    results: [] as Record<string, unknown>[],
    events: [] as Record<string, unknown>[],
    deps: undefined as unknown as WorkerDeps,
  };
  const fetcher: FetchLike = async (_url, init) => {
    const op = (init.headers.SOAPAction ?? "").replace(/"/g, "").split("/").pop() ?? "";
    out.calls.push({ op, body: init.body });
    const r = routes[op];
    if (!r) throw new Error(`sin fixture para ${op}`);
    return { status: 200, text: async () => r };
  };
  out.deps = {
    now: () => NOW,
    auth: async () => ({ ok: true, auth: AUTH }),
    wsfe: () => createWsfeClient({ fetch: fetcher, endpoints: { wsaa: "http://localhost/wsaa", wsfe: "http://localhost/wsfe" } }),
    cuitFor: () => "30500000003",
    db: {
      snapshot: async () => current,
      markSending: async (_id, p) => {
        out.sending.push(p);
        current = { ...current, document: { ...current.document, cbte_nro: p.cbte_nro as number } };
      },
      applyResult: async (_id, p) => {
        out.results.push(p);
      },
      caeaIssue: async () => {
        out.caeaCalls++;
        return null;
      },
      setQr: async () => undefined,
      informResult: async () => undefined,
      logEvent: async (_id, p) => {
        out.events.push(p);
      },
    },
  };
  return out;
}
