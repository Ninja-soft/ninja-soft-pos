// @vitest-environment node
// Cola fiscal (ADR-072): cada caso del worker con una base falsa y un ARCA
// falso que responde fixtures. Nunca se llama a ARCA.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createWsfeClient, type FetchLike } from "@/supabase/functions/_shared/arca/client";
import {
  dateAdjustment,
  detalleFor,
  informCaeaDocument,
  planDocument,
  processDocument,
  type AuthOutcome,
  type CaeaIssued,
  type Snapshot,
  type WorkerDeps,
} from "@/supabase/functions/_shared/arca/worker";
import { runCaeaTasks, type CaeaTasks } from "@/supabase/functions/_shared/arca/caeaTasks";
import { caeaPeriodsToRequest, nextQuincena, quincenaOf } from "@/supabase/functions/_shared/arca/caea";
import { decodeQrUrl } from "@/supabase/functions/_shared/arca/qr";
import { serviceDates } from "@/supabase/functions/_shared/arca/comprobante";
import * as F from "../fixtures/arcaSoap";

const NOW = new Date("2026-10-13T13:00:00Z");

function snap(over: Partial<Snapshot["document"]> = {}, extra: Partial<Snapshot> = {}): Snapshot {
  return {
    document: {
      id: "doc-1",
      tenant_id: "t1",
      sale_id: "s1",
      origin: "sale",
      environment: "homologacion",
      cbte_letter: "B",
      cbte_tipo: 6,
      pto_vta: 3,
      cbte_nro: null,
      cbte_fch: null,
      imp_total: 121,
      doc_tipo: null,
      doc_nro: null,
      status: "enviando",
      attempts: 1,
      ...over,
    },
    sale: {
      id: "s1",
      created_at: "2026-10-13T12:30:00Z",
      total: 121,
      cbte_letter: "B",
      receptor: { iva_condition: "consumidor_final", arca_condition_id: 5, arca_doc_type: 99, doc_number: "0" },
    },
    tax_lines: [{ kind: "iva", tax: "iva", rate_code: "21", rate: 21, base: 100, amount: 21, arca_id: 5 }],
    has_services: false,
    has_goods: true,
    return_total: null,
    credited_total: 0,
    assoc: null,
    emitter: { cuit: "30500000003", iva_condition: "responsable_inscripto" },
    last_fch: null,
    settings: { max_attempts: 10, auth_mode: "propio", caea_enabled: false, caea_pto_vta: null, caea_timeout_seconds: 10 },
    ...extra,
  };
}

type Route = string | (() => string) | "timeout" | "network";

function fakeArca(routes: Record<string, Route | Route[]>) {
  const calls: { op: string; body: string }[] = [];
  const fetcher: FetchLike = async (_url, init) => {
    const op = (init.headers.SOAPAction ?? "").replace(/"/g, "").split("/").pop() ?? "";
    calls.push({ op, body: init.body });
    let r = routes[op];
    if (Array.isArray(r)) r = r.length > 1 ? (r.shift() as Route) : (r[0] as Route);
    if (r === undefined) throw new Error(`sin fixture para ${op}`);
    if (r === "timeout") {
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    }
    if (r === "network") throw new TypeError("fetch failed");
    const text = typeof r === "function" ? r() : r;
    return { status: 200, text: async () => text };
  };
  return { fetcher, calls };
}

function harness(s: Snapshot, routes: Record<string, Route | Route[]>, auth: AuthOutcome = { ok: true, auth: { token: "T", sign: "S", cuit: "30500000003" } }, caea: CaeaIssued | null = null) {
  const arca = fakeArca(routes);
  const log: { fn: string; p: Record<string, unknown> }[] = [];
  let current = s;
  const deps: WorkerDeps = {
    now: () => NOW,
    auth: async () => auth,
    wsfe: () => createWsfeClient({ fetch: arca.fetcher, endpoints: { wsaa: "http://localhost/wsaa", wsfe: "http://localhost/wsfe" } }),
    cuitFor: () => "30500000003",
    db: {
      snapshot: async () => current,
      markSending: async (_id, p) => {
        log.push({ fn: "markSending", p });
        current = { ...current, document: { ...current.document, cbte_nro: p.cbte_nro as number } };
      },
      applyResult: async (_id, p) => void log.push({ fn: "applyResult", p }),
      caeaIssue: async (_id, p) => {
        log.push({ fn: "caeaIssue", p });
        return caea;
      },
      setQr: async (_id, url) => void log.push({ fn: "setQr", p: { url } }),
      informResult: async (_id, p) => void log.push({ fn: "informResult", p }),
      logEvent: async (_id, p) => void log.push({ fn: "logEvent", p }),
    },
  };
  return { deps, log, calls: arca.calls };
}

const last = (log: { fn: string; p: Record<string, unknown> }[], fn: string) => [...log].reverse().find((x) => x.fn === fn)?.p;

describe("processDocument", () => {
  it("éxito: concilia la numeración, guarda el número antes y aprueba con CAE y QR", async () => {
    const h = harness(snap(), { FECompUltimoAutorizado: F.ULTIMO(11), FECAESolicitar: F.CAE_APROBADO(12) });
    const r = await processDocument(h.deps, "doc-1");
    expect(r.outcome).toBe("aprobado");
    expect(h.calls.map((c) => c.op)).toEqual(["FECompUltimoAutorizado", "FECAESolicitar"]);
    expect(last(h.log, "markSending")).toMatchObject({ cbte_nro: 12, cbte_fch: "2026-10-13", doc_tipo: 99, imp_total: 121 });
    expect(String(last(h.log, "markSending")?.request_xml)).not.toContain("<ar:Token>T<");
    const res = last(h.log, "applyResult")!;
    expect(res).toMatchObject({ outcome: "aprobado", cbte_nro: 12, cae: "76412345678901", cae_vto: "2026-10-23" });
    expect(decodeQrUrl(String(res.qr_url))).toMatchObject({ cuit: 30500000003, ptoVta: 3, tipoCmp: 6, nroCmp: 12, importe: 121, tipoCodAut: "E", codAut: 76412345678901 });
    expect(h.calls[1]?.body).toContain("<ar:CbteDesde>12</ar:CbteDesde>");
  });

  it("rechazo con observaciones: rechazado, sin número consumido", async () => {
    const s = snap({ cbte_letter: "A", cbte_tipo: 1 }, {});
    s.sale.receptor = { iva_condition: "responsable_inscripto", arca_condition_id: 1, arca_doc_type: 80, doc_number: "30712345671" };
    const h = harness(s, { FECompUltimoAutorizado: F.ULTIMO(3, 3, 1), FECAESolicitar: F.CAE_RECHAZADO_OBS(4) });
    const r = await processDocument(h.deps, "doc-1");
    expect(r.outcome).toBe("rechazado");
    const res = last(h.log, "applyResult")!;
    expect(res).toMatchObject({ outcome: "rechazado", error_code: "10013" });
    expect(res.keep_number).toBeUndefined();
    expect(String(res.error_msg)).toContain("10242");
    expect((res.observations as unknown[]).length).toBe(2);
  });

  it("error transitorio de ARCA: reintenta con backoff", async () => {
    const h = harness(snap({ attempts: 3 }), { FECompUltimoAutorizado: F.ULTIMO(11), FECAESolicitar: F.CAE_TRANSITORIO });
    const r = await processDocument(h.deps, "doc-1");
    expect(r.outcome).toBe("reintentar");
    const res = last(h.log, "applyResult")!;
    expect(res).toMatchObject({ outcome: "reintentar", error_code: "501" });
    expect(new Date(String(res.next_attempt_at)).getTime() - NOW.getTime()).toBe(4 * 60_000);
  });

  it("numeración desfasada (10016): reintenta enseguida sin guardar el número", async () => {
    const h = harness(snap(), { FECompUltimoAutorizado: F.ULTIMO(11), FECAESolicitar: F.CAE_NUMERACION });
    const r = await processDocument(h.deps, "doc-1");
    expect(r).toEqual({ outcome: "reintentar", detail: "10016" });
    const res = last(h.log, "applyResult")!;
    expect(res.keep_number).toBeUndefined();
    expect(new Date(String(res.next_attempt_at)).getTime() - NOW.getTime()).toBe(10_000);
  });

  it("timeout del pedido de CAE: resultado incierto, guarda el número y no usa CAEA", async () => {
    const s = snap({}, { settings: { caea_enabled: true, caea_pto_vta: 90, caea_timeout_seconds: 5 } });
    const h = harness(s, { FECompUltimoAutorizado: F.ULTIMO(11), FECAESolicitar: "timeout" }, undefined, {
      caea: "31423456789012", caea_id: "c1", pto_vta: 90, cbte_nro: 1, cbte_fch: "2026-10-13", fch_vig_hasta: "2026-10-15",
    });
    const r = await processDocument(h.deps, "doc-1");
    expect(r.outcome).toBe("reintentar");
    expect(last(h.log, "applyResult")).toMatchObject({ keep_number: true, error_code: "sin_respuesta" });
    expect(h.log.some((x) => x.fn === "caeaIssue")).toBe(false);
  });

  it("recuperación: el número ya tenía CAE en ARCA (FECompConsultar) y no se emite otra factura", async () => {
    const h = harness(snap({ cbte_nro: 12, cbte_fch: "2026-10-13" }), {
      FECompUltimoAutorizado: F.ULTIMO(12),
      FECompConsultar: F.CONSULTA(12, "76412345678901", "121"),
    });
    const r = await processDocument(h.deps, "doc-1", true);
    expect(r.outcome).toBe("recuperado");
    expect(h.calls.map((c) => c.op)).toEqual(["FECompUltimoAutorizado", "FECompConsultar"]);
    expect(last(h.log, "applyResult")).toMatchObject({ outcome: "aprobado", cbte_nro: 12, cae: "76412345678901" });
  });

  it("recuperación: el número no llegó a ARCA, se emite normal", async () => {
    const h = harness(snap({ cbte_nro: 12 }), {
      FECompUltimoAutorizado: [F.ULTIMO(11), F.ULTIMO(11)],
      FECAESolicitar: F.CAE_APROBADO(12),
    });
    const r = await processDocument(h.deps, "doc-1", true);
    expect(r.outcome).toBe("aprobado");
    expect(h.calls.map((c) => c.op)).toEqual(["FECompUltimoAutorizado", "FECompUltimoAutorizado", "FECAESolicitar"]);
  });

  it("ARCA caído (último autorizado sin respuesta) y CAEA vigente: se emite al instante con CAEA", async () => {
    const s = snap({}, { settings: { caea_enabled: true, caea_pto_vta: 90, caea_timeout_seconds: 5 } });
    const h = harness(s, { FECompUltimoAutorizado: "network" }, undefined, {
      caea: "31423456789012", caea_id: "c1", pto_vta: 90, cbte_nro: 7, cbte_fch: "2026-10-13", fch_vig_hasta: "2026-10-15",
    });
    const r = await processDocument(h.deps, "doc-1");
    expect(r.outcome).toBe("caea");
    expect(last(h.log, "caeaIssue")).toMatchObject({ error_code: "sin_respuesta", imp_total: 121, doc_tipo: 99 });
    expect(decodeQrUrl(String(last(h.log, "setQr")?.url))).toMatchObject({ ptoVta: 90, nroCmp: 7, tipoCodAut: "A", codAut: 31423456789012 });
    expect(h.log.some((x) => x.fn === "applyResult")).toBe(false);
  });

  it("WSAA caído y CAEA vigente: CAEA (la venta ya está hecha, el cajero no espera)", async () => {
    const s = snap({}, { settings: { caea_enabled: true, caea_pto_vta: 90 } });
    const h = harness(s, {}, { ok: false, kind: "transient", code: "sin_respuesta", message: "WSAA no respondió" }, {
      caea: "31423456789012", caea_id: "c1", pto_vta: 90, cbte_nro: 1, cbte_fch: "2026-10-13", fch_vig_hasta: "2026-10-15",
    });
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("caea");
  });

  it("ARCA caído sin CAEA: queda pendiente y reintenta", async () => {
    const h = harness(snap(), { FECompUltimoAutorizado: "timeout" });
    const r = await processDocument(h.deps, "doc-1");
    expect(r.outcome).toBe("reintentar");
    expect(last(h.log, "applyResult")).toMatchObject({ outcome: "reintentar", error_code: "sin_respuesta" });
  });

  it("CAEA activo pero sin CAEA vigente: queda pendiente", async () => {
    const s = snap({}, { settings: { caea_enabled: true, caea_pto_vta: 90 } });
    const h = harness(s, { FECompUltimoAutorizado: "network" }, undefined, null);
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("reintentar");
  });

  it("TA ya emitido sin cache: requiere acción, sin loop", async () => {
    const h = harness(snap(), {}, { ok: false, kind: "action", code: "ta_ya_emitido", message: "esperar" });
    const r = await processDocument(h.deps, "doc-1");
    expect(r.outcome).toBe("requiere_accion");
    expect(last(h.log, "applyResult")).toMatchObject({ outcome: "requiere_accion", error_code: "ta_ya_emitido" });
    expect(h.calls).toHaveLength(0);
  });

  it("CUIT no autorizada (600): requiere acción", async () => {
    const h = harness(snap(), { FECompUltimoAutorizado: F.ULTIMO_ERR("600", "ValidacionDeToken: No aparecio CUIT en lista de relaciones") });
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("requiere_accion");
  });

  it("factura A sin CUIT del receptor: requiere acción sin llamar a ARCA", async () => {
    const s = snap({ cbte_letter: "A", cbte_tipo: 1 });
    s.sale.receptor = { iva_condition: "responsable_inscripto", arca_doc_type: 99 };
    const h = harness(s, {});
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("requiere_accion");
    expect(h.calls).toHaveLength(0);
  });

  it("nota de crédito de una devolución: proporcional y con el comprobante asociado", async () => {
    const s = snap(
      { origin: "return", cbte_tipo: 8, imp_total: 60.5 },
      { return_total: 60.5, assoc: { cbte_tipo: 6, pto_vta: 3, cbte_nro: 12, cbte_fch: "2026-10-12", imp_total: 121 } },
    );
    const h = harness(s, { FECompUltimoAutorizado: F.ULTIMO(4, 3, 8), FECAESolicitar: F.CAE_APROBADO(5) });
    await processDocument(h.deps, "doc-1");
    const body = h.calls[1]?.body ?? "";
    expect(body).toContain("<ar:CbteTipo>8</ar:CbteTipo>");
    expect(body).toContain("<ar:ImpTotal>60.50</ar:ImpTotal>");
    expect(body).toContain("<ar:ImpNeto>50.00</ar:ImpNeto>");
    expect(body).toContain("<ar:ImpIVA>10.50</ar:ImpIVA>");
    expect(body).toContain("<ar:Nro>12</ar:Nro><ar:Cuit>30500000003</ar:Cuit><ar:CbteFch>20261012</ar:CbteFch>");
  });

  it("anulación: NC por lo que no acreditaron las devoluciones", () => {
    const s = snap({ origin: "void", cbte_tipo: 8 }, { credited_total: 21, assoc: { cbte_tipo: 6, pto_vta: 3, cbte_nro: 12, cbte_fch: "2026-10-12", imp_total: 121 } });
    const p = planDocument(s);
    expect(p.ok && p.plan.breakdown.ImpTotal).toBe(100);
    const none = planDocument(snap({ origin: "void", cbte_tipo: 8 }, { credited_total: 121 }));
    expect(none).toEqual({ ok: false, code: "nada_para_acreditar" });
  });
});

describe("contingencia CAEA", () => {
  const caeaSnap = () =>
    snap({ emission_type: "CAEA", cae: "31423456789012", cbte_nro: 7, pto_vta: 90, cbte_fch: "2026-10-13", status: "aprobado", approved_at: "2026-10-13T13:00:05Z" });

  it("informe posterior OK", async () => {
    const h = harness(caeaSnap(), { FECAEARegInformativo: F.CAEA_INFORMADO(7) });
    expect((await informCaeaDocument(h.deps, "doc-1")).outcome).toBe("informado");
    const body = h.calls[0]?.body ?? "";
    expect(body).toContain("<ar:CAEA>31423456789012</ar:CAEA>");
    expect(body).toContain("<ar:CbteFchHsGen>20261013100005</ar:CbteFchHsGen>");
    expect(body).toContain("<ar:PtoVta>90</ar:PtoVta>");
    expect(last(h.log, "informResult")).toMatchObject({ outcome: "informado" });
  });

  it("informe rechazado: el comprobante pasa a requerir acción", async () => {
    const h = harness(caeaSnap(), { FECAEARegInformativo: F.CAEA_INFORME_RECHAZADO(7) });
    expect((await informCaeaDocument(h.deps, "doc-1")).outcome).toBe("rechazado");
    expect(last(h.log, "informResult")).toMatchObject({ outcome: "rechazado", error_code: "1504" });
  });

  it("informe sin respuesta: reintenta", async () => {
    const h = harness(caeaSnap(), { FECAEARegInformativo: "timeout" });
    expect((await informCaeaDocument(h.deps, "doc-1")).outcome).toBe("reintentar");
  });

  it("quincenas: la vigente y la próxima dentro de los 5 días previos", () => {
    expect(quincenaOf("20261013")).toEqual({ periodo: 202610, orden: 1, desde: "20261001", hasta: "20261015" });
    expect(nextQuincena(quincenaOf("20261220"))).toMatchObject({ periodo: 202701, orden: 1, desde: "20270101" });
    expect(quincenaOf("20260220").hasta).toBe("20260228");
    expect(caeaPeriodsToRequest("20261005", [{ periodo: 202610, orden: 1 }])).toEqual([]);
    expect(caeaPeriodsToRequest("20261011", [{ periodo: 202610, orden: 1 }]).map((q) => q.orden)).toEqual([2]);
    expect(caeaPeriodsToRequest("20261013", []).map((q) => `${q.periodo}/${q.orden}`)).toEqual(["202610/1", "202610/2"]);
  });

  it("tareas: pide el CAEA (o lo consulta si ya estaba), sincroniza numeración, informa y declara sin movimiento", async () => {
    const h = harness(caeaSnap(), {
      FECAEASolicitar: [F.CAEA_OTORGADO(202610, 2), F.CAEA_YA_SOLICITADO],
      FECAEAConsultar: F.CAEA_CONSULTA(202610, 1, "31423456789000"),
      FECompUltimoAutorizado: F.ULTIMO(6, 90, 6),
      FECAEARegInformativo: F.CAEA_INFORMADO(7),
      FECAEASinMovimientoInformar: F.CAEA_SIN_MOV_OK,
    });
    const stored: Record<string, unknown>[] = [];
    const synced: number[][] = [];
    const sinMov: [string, boolean][] = [];
    let checked = "";
    const tasks: CaeaTasks = {
      environment: "homologacion",
      pto_vta: 90,
      request: [{ periodo: 202610, orden: 2 }, { periodo: 202610, orden: 1 }],
      inform: ["doc-1"],
      sin_movimiento: [{ id: "c0", caea: "31423456789999", environment: "homologacion" }],
    };
    const run = await runCaeaTasks(
      h.deps,
      {
        tasks: async () => tasks,
        store: async (_e, p) => void stored.push(p),
        seriesSync: async (_e, pv, tipo, lastNro) => void synced.push([pv, tipo, lastNro]),
        sinMovimiento: async (id, ok) => void sinMov.push([id, ok]),
        checked: async (_n, m) => void (checked = m),
      },
      "responsable_inscripto",
    );
    expect(run).toMatchObject({ obtained: 2, informed: 1, sinMovimiento: 1, errors: [] });
    expect(stored.map((x) => x.caea)).toEqual(["31423456789012", "31423456789000"]);
    expect(stored[0]).toMatchObject({ fch_vig_desde: "2026-10-16", fch_vig_hasta: "2026-10-31", fch_tope_inf: "2026-11-08" });
    expect(synced.map((x) => x[1])).toEqual([1, 2, 3, 6, 7, 8]);
    expect(sinMov).toEqual([["c0", true]]);
    expect(checked).toContain("CAEA al día");
  });
});

// ADR-116: servicios profesionales. Concepto 2 / 3 con el período del servicio
// y el vencimiento del pago de la venta (antes iba siempre la fecha del
// comprobante).
describe("servicios (ADR-116)", () => {
  const serviceSale = (over: Partial<Snapshot["sale"]> = {}) => ({
    ...snap().sale,
    service_from: "2026-10-01",
    service_to: "2026-10-10",
    payment_due: "2026-10-30",
    ...over,
  });

  it("concepto 1 con sólo productos, 2 con sólo servicios y 3 con ambos", () => {
    const c = (has_services: boolean, has_goods: boolean) => {
      const r = planDocument(snap({}, { has_services, has_goods }));
      return r.ok ? r.plan.concepto : null;
    };
    expect(c(false, true)).toBe(1);
    expect(c(true, false)).toBe(2);
    expect(c(true, true)).toBe(3);
  });

  it("manda el período y el vencimiento de la venta en el FECAESolicitar", async () => {
    const h = harness(snap({}, { has_services: true, has_goods: false, sale: serviceSale() }), {
      FECompUltimoAutorizado: F.ULTIMO(11),
      FECAESolicitar: F.CAE_APROBADO(12),
    });
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("aprobado");
    const body = h.calls.find((c) => c.op === "FECAESolicitar")!.body;
    expect(body).toContain("<ar:Concepto>2</ar:Concepto>");
    expect(body).toContain("<ar:FchServDesde>20261001</ar:FchServDesde>");
    expect(body).toContain("<ar:FchServHasta>20261010</ar:FchServHasta>");
    expect(body).toContain("<ar:FchVtoPago>20261030</ar:FchVtoPago>");
    expect(last(h.log, "markSending")).toMatchObject({ concepto: 2 });
  });

  it("productos y servicios: concepto 3 con las mismas fechas", () => {
    const s = snap({}, { has_services: true, has_goods: true, sale: serviceSale() });
    const p = planDocument(s);
    if (!p.ok) throw new Error("plan");
    expect(detalleFor(s, p.plan, 12, "20261013", "30500000003")).toMatchObject({
      Concepto: 3,
      FchServDesde: "20261001",
      FchServHasta: "20261010",
      FchVtoPago: "20261030",
    });
  });

  it("venta vieja sin período: la fecha del comprobante, como antes", () => {
    const s = snap({}, { has_services: true, has_goods: false });
    const p = planDocument(s);
    if (!p.ok) throw new Error("plan");
    expect(detalleFor(s, p.plan, 12, "20261013", null)).toMatchObject({
      FchServDesde: "20261013",
      FchServHasta: "20261013",
      FchVtoPago: "20261013",
    });
  });

  it("el vencimiento nunca queda antes del comprobante y hasta nunca antes que desde", () => {
    expect(serviceDates({ service_from: "2026-10-01", service_to: "2026-10-05", payment_due: "2026-10-02" }, "20261013")).toEqual({
      desde: "20261001",
      hasta: "20261005",
      vto: "20261013",
    });
    expect(serviceDates({ service_from: "2026-10-20" }, "20261013")).toEqual({ desde: "20261020", hasta: "20261020", vto: "20261013" });
    expect(serviceDates({ service_from: "2026-10-09", service_to: "2026-10-01" }, "20261013").hasta).toBe("20261009");
  });

  it("productos solos no llevan fechas de servicio", () => {
    const s = snap({}, { sale: serviceSale() });
    const p = planDocument(s);
    if (!p.ok) throw new Error("plan");
    expect(detalleFor(s, p.plan, 12, "20261013", null)).toMatchObject({ Concepto: 1, FchServDesde: null, FchVtoPago: null });
  });
});

describe("venta offline: fecha del comprobante (FIS-001)", () => {
  // NOW = 2026-10-13 13:00Z → hoy en Argentina 2026-10-13. La venta se
  // sincroniza hoy (created_at) pero se hizo antes (offline_sold_at).
  const offline = (soldAt: string, extra: Partial<Snapshot> = {}) => {
    const s = snap({}, extra);
    s.sale = { ...s.sale, created_at: "2026-10-13T12:30:00Z", offline_sold_at: soldAt };
    return s;
  };
  // ARCA devuelve en la respuesta la CbteFch que se le pidió.
  const ok = (fch: string) => ({ FECompUltimoAutorizado: F.ULTIMO(11), FECAESolicitar: F.CAE_APROBADO(12, undefined, undefined, fch) });

  it("venta offline de ayer sincronizada hoy: el comprobante sale con la fecha de ayer, sin evento", async () => {
    const h = harness(offline("2026-10-12T22:15:00Z"), ok("20261012"));
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("aprobado");
    expect(last(h.log, "markSending")).toMatchObject({ cbte_fch: "2026-10-12" });
    expect(h.calls[1]?.body).toContain("<ar:CbteFch>20261012</ar:CbteFch>");
    expect(h.log.some((x) => x.fn === "logEvent")).toBe(false);
  });

  it("usa la fecha argentina de offline_sold_at (00:30 AR del 12 = 03:30Z)", () => {
    const r = planDocument(offline("2026-10-12T03:30:00Z"));
    expect(r.ok && r.plan.saleYmd).toBe("20261012");
  });

  it("venta offline de hace 8 días: fecha mínima de la ventana (hoy-5) y evento fecha_ajustada", async () => {
    const h = harness(offline("2026-10-05T15:00:00Z"), ok("20261008"));
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("aprobado");
    expect(last(h.log, "markSending")).toMatchObject({ cbte_fch: "2026-10-08" });
    expect(h.calls[1]?.body).toContain("<ar:CbteFch>20261008</ar:CbteFch>");
    const ev = last(h.log, "logEvent");
    expect(ev).toMatchObject({ action: "fecha_ajustada", error_code: "ventana_arca" });
    expect(String(ev?.error_msg)).toContain("Venta del 2026-10-05; comprobante con fecha 2026-10-08");
    // El evento se registra con la fecha ya aprobada y nunca deja el comprobante en requiere_accion.
    expect(h.log.findIndex((x) => x.fn === "applyResult")).toBeLessThan(h.log.findIndex((x) => x.fn === "logEvent"));
    expect(last(h.log, "applyResult")).toMatchObject({ outcome: "aprobado", cbte_fch: "2026-10-08" });
  });

  it("servicios: la ventana es de 10 días (hoy-10)", async () => {
    const h = harness(offline("2026-09-30T15:00:00Z", { has_services: true, has_goods: false }), ok("20261003"));
    await processDocument(h.deps, "doc-1");
    expect(last(h.log, "markSending")).toMatchObject({ cbte_fch: "2026-10-03" });
    expect(last(h.log, "logEvent")).toMatchObject({ error_code: "ventana_arca" });
    expect(String(last(h.log, "logEvent")?.error_msg)).toContain("10 días");
  });

  it("último autorizado posterior a la venta: manda la fecha del último autorizado", async () => {
    const h = harness(offline("2026-10-11T15:00:00Z", { last_fch: "2026-10-12" }), ok("20261012"));
    await processDocument(h.deps, "doc-1");
    expect(last(h.log, "markSending")).toMatchObject({ cbte_fch: "2026-10-12" });
    expect(last(h.log, "logEvent")).toMatchObject({ action: "fecha_ajustada", error_code: "ultimo_autorizado" });
    expect(String(last(h.log, "logEvent")?.error_msg)).toContain("(2026-10-12)");
  });

  it("si el evento falla, la factura sale igual", async () => {
    const h = harness(offline("2026-10-05T15:00:00Z"), ok("20261008"));
    h.deps.db.logEvent = async () => {
      throw new Error("arca_log_event: function does not exist");
    };
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("aprobado");
    expect(last(h.log, "applyResult")).toMatchObject({ outcome: "aprobado" });
  });

  it("sin offline_sold_at: created_at, como antes", () => {
    const r = planDocument(snap());
    expect(r.ok && r.plan.saleYmd).toBe("20261013");
  });

  it("la NC de una devolución no toma la fecha offline de la venta ni registra evento", async () => {
    const s = offline("2026-10-05T15:00:00Z", { return_total: 60.5, assoc: { cbte_tipo: 6, pto_vta: 3, cbte_nro: 12, cbte_fch: "2026-10-08", imp_total: 121 } });
    s.document = { ...s.document, origin: "return", cbte_tipo: 8, imp_total: 60.5 };
    const r = planDocument(s);
    expect(r.ok && r.plan.saleYmd).toBe("20261013");
    const h = harness(s, { FECompUltimoAutorizado: F.ULTIMO(4, 3, 8), FECAESolicitar: F.CAE_APROBADO(5) });
    await processDocument(h.deps, "doc-1");
    expect(h.log.some((x) => x.fn === "logEvent")).toBe(false);
  });

  it("dateAdjustment: null si no se movió; fecha futura", () => {
    expect(dateAdjustment("20261013", "20261013", "20261013", null, 1)).toBeNull();
    expect(dateAdjustment("20261014", "20261013", "20261013", null, 1)).toMatchObject({ error_code: "fecha_futura" });
  });

  it("si cae a CAEA no registra fecha_ajustada (por CAEA la fecha es la de emisión)", async () => {
    const s = offline("2026-10-05T15:00:00Z", { settings: { caea_enabled: true, caea_pto_vta: 90, caea_timeout_seconds: 5 } });
    const h = harness(s, { FECompUltimoAutorizado: F.ULTIMO(11), FECAESolicitar: F.CAE_TRANSITORIO }, undefined, {
      caea: "31423456789012", caea_id: "c1", pto_vta: 90, cbte_nro: 7, cbte_fch: "2026-10-13", fch_vig_hasta: "2026-10-15",
    });
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("caea");
    expect(h.log.some((x) => x.fn === "logEvent")).toBe(false);
  });

  it("si ARCA no aprueba, no hay evento (se registra con la fecha aprobada)", async () => {
    const h = harness(offline("2026-10-05T15:00:00Z"), { FECompUltimoAutorizado: F.ULTIMO(11), FECAESolicitar: F.CAE_TRANSITORIO });
    expect((await processDocument(h.deps, "doc-1")).outcome).toBe("reintentar");
    expect(h.log.some((x) => x.fn === "logEvent")).toBe(false);
  });

  it("NC: nunca antes de la fecha del comprobante asociado", async () => {
    const nc = (lastFch: string | null) => {
      const s = snap(
        { origin: "return", cbte_tipo: 8, imp_total: 60.5 },
        { return_total: 60.5, last_fch: lastFch, assoc: { cbte_tipo: 6, pto_vta: 3, cbte_nro: 12, cbte_fch: "2026-10-12", imp_total: 121 } },
      );
      s.sale = { ...s.sale, created_at: "2026-10-10T15:00:00Z" };
      return s;
    };
    const h = harness(nc(null), { FECompUltimoAutorizado: F.ULTIMO(4, 3, 8), FECAESolicitar: F.CAE_APROBADO(5) });
    await processDocument(h.deps, "doc-1");
    expect(last(h.log, "markSending")).toMatchObject({ cbte_fch: "2026-10-12" });
    // La serie de NC va más adelante que la factura asociada: manda la serie.
    const h2 = harness(nc("2026-10-13"), { FECompUltimoAutorizado: F.ULTIMO(4, 3, 8), FECAESolicitar: F.CAE_APROBADO(5) });
    await processDocument(h2.deps, "doc-1");
    expect(last(h2.log, "markSending")).toMatchObject({ cbte_fch: "2026-10-13" });
  });

  it("servicios con offline_sold_at en el futuro: fecha de hoy y el período no empieza después", async () => {
    const s = offline("2026-10-20T15:00:00Z", { has_services: true, has_goods: false });
    s.sale = { ...s.sale, service_from: "2026-10-20", payment_due: "2026-10-30" };
    const h = harness(s, { FECompUltimoAutorizado: F.ULTIMO(11), FECAESolicitar: F.CAE_APROBADO(12) });
    await processDocument(h.deps, "doc-1");
    const body = h.calls.find((c) => c.op === "FECAESolicitar")?.body ?? "";
    expect(body).toContain("<ar:CbteFch>20261013</ar:CbteFch>");
    expect(body).toContain("<ar:FchServDesde>20261013</ar:FchServDesde>");
    expect(body).toContain("<ar:FchServHasta>20261013</ar:FchServHasta>");
    expect(body).toContain("<ar:FchVtoPago>20261030</ar:FchVtoPago>");
    expect(last(h.log, "logEvent")).toMatchObject({ error_code: "fecha_futura" });
    // Sin fecha acotada, un servicio a futuro conserva su período (ADR-116).
    expect(serviceDates({ service_from: "2026-10-20" }, "20261013").desde).toBe("20261020");
    expect(serviceDates({ service_from: "2026-10-20", service_to: "2026-10-25" }, "20261013", true)).toEqual({
      desde: "20261013",
      hasta: "20261025",
      vto: "20261013",
    });
  });

  it("migración: last_fch cuenta los de la serie con número esperando resultado (no sólo aprobados)", () => {
    const sql = fs.readFileSync(path.join(process.cwd(), "supabase/migrations/20270128100000_fis001_offline_cbte_date.sql"), "utf8");
    const ws = (x: string) => x.replace(/\s+/g, " ");
    expect(ws(sql)).toContain(
      ws(`and (o.status = 'aprobado'
                         or (o.id <> v_doc.id and o.cbte_nro is not null
                             and o.status in ('pendiente', 'enviando', 'requiere_accion'))))`),
    );
    expect(sql).toContain("'offline_sold_at', v_sale.offline_sold_at");
    expect(sql).toMatch(/perform pg_advisory_xact_lock\(hashtext\(v_doc\.id::text[^;]*\);\s*if exists/);
  });
});
