// @vitest-environment node
// FIS-015 (ADR-307): FCE MiPyME, tipos 201 a 213. Decisión del tipo (tabla de
// casos, espejo del trigger fiscal_documents_fce), CBU, Opcionales y
// FchVtoPago del WSFEv1, worker de punta a punta con ARCA falso (fixtures
// sintéticos: nunca se llama a ARCA), ticket, Libro IVA y clase del PDF.
import { describe, expect, it } from "vitest";
import {
  CBTE_LABEL,
  FCE_LEGEND,
  cbuValid,
  decideCbteTipo,
  fceApplies,
  fceOpcionales,
  fceTipoFor,
  fceVtoPago,
  isFceFactura,
  isFceTipo,
  letterOfTipo,
  type CbteKind,
  type FceInput,
  type TaxLine,
} from "@/supabase/functions/_shared/arca/comprobante";
import { detalleXml, type CbteDetalle } from "@/supabase/functions/_shared/arca/wsfe";
import { detalleFor, planDocument, processDocument, type Snapshot, type WorkerDeps } from "@/supabase/functions/_shared/arca/worker";
import { createWsfeClient, type FetchLike } from "@/supabase/functions/_shared/arca/client";
import { humanError } from "@/supabase/functions/_shared/arca/errors";
import { ticketFiscal } from "@/lib/arca/ticket";
import { fceFormErrors, FCE_FLAG } from "@/lib/arca/fce";
import * as F from "../fixtures/arcaSoap";

// CBU sintético (banco 000, no existe): dígitos verificadores válidos.
const CBU = "0000003100000000000017";
const NOW = new Date("2026-12-30T15:00:00Z");
const IVA21: TaxLine = { kind: "iva", tax: "iva", rate_code: "21", rate: 21, base: 1_000_000, amount: 210_000, arca_id: 5 };

const base: FceInput = {
  flag: true,
  enabled: true,
  cbu: CBU,
  letter: "A",
  docTipo: 80,
  obligado: true,
  amount: 1_210_000,
  min: 1_000_000,
};

describe("tipos FCE por letra (espejo de arca_fce_cbte_tipo)", () => {
  it("A 201/202/203, B 206/207/208, C 211/212/213; M y E no existen", () => {
    const k: CbteKind[] = ["factura", "nd", "nc"];
    expect(k.map((x) => fceTipoFor("A", x))).toEqual([201, 202, 203]);
    expect(k.map((x) => fceTipoFor("B", x))).toEqual([206, 207, 208]);
    expect(k.map((x) => fceTipoFor("C", x))).toEqual([211, 212, 213]);
    expect(fceTipoFor("M", "factura")).toBeNull();
    expect(fceTipoFor("E", "factura")).toBeNull();
  });

  it("letra, marca y nombre con la leyenda", () => {
    expect([201, 208, 213].map(letterOfTipo)).toEqual(["A", "B", "C"]);
    expect([201, 206, 211].every(isFceFactura)).toBe(true);
    expect(isFceFactura(203)).toBe(false);
    expect(isFceTipo(212)).toBe(true);
    expect(isFceTipo(6)).toBe(false);
    for (const t of [201, 206, 211]) expect(CBTE_LABEL[t]).toContain(FCE_LEGEND);
    expect(CBTE_LABEL[203]).toMatch(/^Nota de crédito .*\(FCE\) A$/);
    expect(CBTE_LABEL[207]).toMatch(/^Nota de débito .*\(FCE\) B$/);
  });
});

describe("decisión del tipo: tabla de casos", () => {
  const cases: { name: string; over: Partial<FceInput>; kind?: CbteKind; assocFce?: boolean; want: number | null }[] = [
    { name: "todo se cumple, A → 201", over: {}, want: 201 },
    { name: "todo se cumple, B (receptor exento) → 206", over: { letter: "B" }, want: 206 },
    { name: "emisor monotributo, C → 211", over: { letter: "C" }, want: 211 },
    { name: "monto igual al mínimo → FCE", over: { amount: 1_000_000 }, want: 201 },
    { name: "monto debajo del mínimo → factura común", over: { amount: 999_999.99 }, want: 1 },
    { name: "flag arca_fce apagado → común", over: { flag: false }, want: 1 },
    { name: "switch del negocio apagado → común", over: { enabled: false }, want: 1 },
    { name: "sin CBU → común", over: { cbu: null }, want: 1 },
    { name: "cliente no obligado → común", over: { obligado: false }, want: 1 },
    { name: "receptor sin CUIT (DNI) → común B", over: { letter: "B", docTipo: 96 }, want: 6 },
    { name: "mínimo sin configurar (0) → común", over: { min: 0 }, want: 1 },
    { name: "mínimo null → común", over: { min: null }, want: 1 },
    { name: "letra M → común M", over: { letter: "M" }, want: 51 },
    { name: "NC de una FCE A → 203", over: {}, kind: "nc", assocFce: true, want: 203 },
    { name: "ND de una FCE B → 207", over: { letter: "B" }, kind: "nd", assocFce: true, want: 207 },
    { name: "NC de una FCE con el flag apagado hoy → sigue siendo 213", over: { letter: "C", flag: false }, kind: "nc", assocFce: true, want: 213 },
    { name: "NC de una factura común → 3", over: {}, kind: "nc", assocFce: false, want: 3 },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const i = { ...base, ...c.over };
      expect(decideCbteTipo(c.kind ?? "factura", i.letter, { fce: i, assocFce: c.assocFce })).toBe(c.want);
    });
  }

  it("fceApplies exige todo a la vez", () => {
    expect(fceApplies(base)).toBe(true);
    expect(fceApplies({ ...base, cbu: "123" })).toBe(false);
  });
});

describe("CBU (espejo de _cbu_valid)", () => {
  it("valida los dos dígitos verificadores", () => {
    expect(cbuValid(CBU)).toBe(true);
    expect(cbuValid("0000003200000000000017")).toBe(false);
    expect(cbuValid("0000003100000000000018")).toBe(false);
    expect(cbuValid("000000310000000000001")).toBe(false);
    expect(cbuValid(null)).toBe(false);
  });

  it("el formulario de ajustes", () => {
    const f = { enabled: true, cbu: CBU, alias: "ninja.soft.test", transfer: "SCA" as const, paymentDays: "30", minAmount: "" };
    expect(fceFormErrors(f, 1000)).toEqual({});
    expect(fceFormErrors(f, null)).toHaveProperty("minAmount");
    expect(fceFormErrors({ ...f, cbu: "123" }, 1000)).toHaveProperty("cbu");
    expect(fceFormErrors({ ...f, alias: "a" }, 1000)).toHaveProperty("alias");
    expect(fceFormErrors({ ...f, paymentDays: "400" }, 1000)).toHaveProperty("paymentDays");
    expect(fceFormErrors({ ...f, enabled: false, cbu: "" }, null)).toEqual({});
    expect(FCE_FLAG).toBe("arca_fce");
  });
});

describe("Opcionales y vencimiento del pago", () => {
  it("factura: 2101 CBU, 2102 alias (si hay) y 27 transferencia", () => {
    expect(fceOpcionales({ fce: true, cbte_tipo: 201, fce_cbu: CBU, fce_alias: "ninja.soft", fce_transfer: "ADC" })).toEqual([
      { Id: "2101", Valor: CBU },
      { Id: "2102", Valor: "ninja.soft" },
      { Id: "27", Valor: "ADC" },
    ]);
    expect(fceOpcionales({ fce: true, cbte_tipo: 206, fce_cbu: CBU, fce_transfer: null })).toEqual([
      { Id: "2101", Valor: CBU },
      { Id: "27", Valor: "SCA" },
    ]);
  });

  it("NC/ND: 22 anulación S/N; comprobante común: nada", () => {
    expect(fceOpcionales({ fce: true, cbte_tipo: 203, fce_anulacion: true })).toEqual([{ Id: "22", Valor: "S" }]);
    expect(fceOpcionales({ fce: true, cbte_tipo: 212, fce_anulacion: false })).toEqual([{ Id: "22", Valor: "N" }]);
    expect(fceOpcionales({ fce: false, cbte_tipo: 6 })).toEqual([]);
  });

  it("FchVtoPago: el de la venta si no es anterior; si no, fecha + días", () => {
    expect(fceVtoPago("2027-01-20", "20261230", 30)).toBe("20270120");
    expect(fceVtoPago("2026-12-01", "20261230", 30)).toBe("20270129");
    expect(fceVtoPago(null, "20261230", 0)).toBe("20261230");
    expect(fceVtoPago(null, "20261230", null)).toBe("20270129");
  });

  const det = (over: Partial<CbteDetalle>): CbteDetalle => ({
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

  it("detalleXml: factura FCE de productos informa FchVtoPago; Opcionales entre Iva y PeriodoAsoc", () => {
    const x = detalleXml(det({ Fce: "factura", FchVtoPago: "20270129", Opcionales: [{ Id: "2101", Valor: CBU }, { Id: "27", Valor: "SCA" }] }));
    expect(x).toContain("<ar:FchVtoPago>20270129</ar:FchVtoPago>");
    expect(x).not.toContain("FchServDesde");
    expect(x).toContain(
      `</ar:Iva><ar:Opcionales><ar:Opcional><ar:Id>2101</ar:Id><ar:Valor>${CBU}</ar:Valor></ar:Opcional><ar:Opcional><ar:Id>27</ar:Id><ar:Valor>SCA</ar:Valor></ar:Opcional></ar:Opcionales>`,
    );
    expect(x.indexOf("FchVtoPago")).toBeLessThan(x.indexOf("<ar:MonId>"));
  });

  it("detalleXml: NC FCE de servicios no informa FchVtoPago; comprobante común sin cambios", () => {
    const nc = detalleXml(det({ Concepto: 2, Fce: "nota", Opcionales: [{ Id: "22", Valor: "N" }] }));
    expect(nc).toContain("<ar:FchServDesde>");
    expect(nc).not.toContain("FchVtoPago");
    expect(nc).toContain("<ar:Opcionales><ar:Opcional><ar:Id>22</ar:Id><ar:Valor>N</ar:Valor></ar:Opcional></ar:Opcionales>");
    const comun = detalleXml(det({ Concepto: 2 }));
    expect(comun).toContain("<ar:FchServHasta>20261230</ar:FchServHasta><ar:FchVtoPago>20261230</ar:FchVtoPago>");
    expect(comun).not.toContain("Opcionales");
    expect(detalleXml(det({}))).not.toContain("FchVtoPago");
  });
});

function fceSnap(over: Partial<Snapshot["document"]> = {}, extra: Partial<Snapshot> = {}): Snapshot {
  return {
    document: {
      id: "fce-1",
      tenant_id: "t1",
      sale_id: "s1",
      origin: "sale",
      environment: "homologacion",
      cbte_letter: "A",
      cbte_tipo: 201,
      pto_vta: 3,
      cbte_nro: null,
      cbte_fch: null,
      imp_total: 1_210_000,
      doc_tipo: null,
      doc_nro: null,
      concepto: 1,
      status: "enviando",
      attempts: 1,
      fce: true,
      fce_cbu: CBU,
      fce_alias: null,
      fce_transfer: "SCA",
      fce_payment_days: 30,
      fce_anulacion: null,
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

describe("worker con FCE", () => {
  it("planDocument: sin CUIT, sin CBU o NC sin FCE asociada → requiere acción", () => {
    expect(planDocument(fceSnap())).toMatchObject({ ok: true });
    const sinCuit = fceSnap({ cbte_letter: "B", cbte_tipo: 206 }, {
      sale: { id: "s1", created_at: "2026-12-30T14:00:00Z", total: 1_210_000, receptor: { arca_doc_type: 96, doc_number: "20111222" } },
    });
    expect(planDocument(sinCuit)).toEqual({ ok: false, code: "fce_receptor_sin_cuit" });
    expect(planDocument(fceSnap({ fce_cbu: null }))).toEqual({ ok: false, code: "fce_sin_cbu" });
    const nc = fceSnap({ origin: "return", cbte_tipo: 203, fce_cbu: null, fce_anulacion: false }, { return_total: 121 });
    expect(planDocument(nc)).toEqual({ ok: false, code: "fce_sin_factura_asociada" });
    for (const c of ["fce_receptor_sin_cuit", "fce_sin_cbu", "fce_sin_factura_asociada"]) expect(humanError(c).title).not.toBe(c);
  });

  it("detalleFor: factura con vencimiento y opcionales; NC con anulación, sin vencimiento", () => {
    const s = fceSnap();
    const p = planDocument(s);
    if (!p.ok) throw new Error(p.code);
    const d = detalleFor(s, p.plan, 7, "20261230", "30500000003");
    expect(d).toMatchObject({ Fce: "factura", FchVtoPago: "20270129", Opcionales: [{ Id: "2101", Valor: CBU }, { Id: "27", Valor: "SCA" }] });

    const nc = fceSnap(
      { id: "nc-1", origin: "void", cbte_tipo: 203, fce_cbu: null, fce_transfer: null, fce_payment_days: null, fce_anulacion: true },
      { assoc: { cbte_tipo: 201, pto_vta: 3, cbte_nro: 7, cbte_fch: "2026-12-30", imp_total: 1_210_000 }, has_services: true },
    );
    const pn = planDocument(nc);
    if (!pn.ok) throw new Error(pn.code);
    const dn = detalleFor(nc, pn.plan, 2, "20261230", "30500000003");
    expect(dn).toMatchObject({ Fce: "nota", FchVtoPago: null, Opcionales: [{ Id: "22", Valor: "S" }] });
    expect(dn.CbtesAsoc).toEqual([{ Tipo: 201, PtoVta: 3, Nro: 7, Cuit: "30500000003", CbteFch: "20261230" }]);
  });

  it("de punta a punta con ARCA falso: pide tipo 201 con Opcionales y FchVtoPago", async () => {
    const calls: { op: string; body: string }[] = [];
    const routes: Record<string, string> = {
      FECompUltimoAutorizado: F.ULTIMO(6, 3, 201),
      FECAESolicitar: F.CAE_APROBADO(7, "76412345678901", "20270109", "20261230"),
    };
    const fetcher: FetchLike = async (_url, init) => {
      const op = (init.headers.SOAPAction ?? "").replace(/"/g, "").split("/").pop() ?? "";
      calls.push({ op, body: init.body });
      const r = routes[op];
      if (!r) throw new Error(`sin fixture para ${op}`);
      return { status: 200, text: async () => r };
    };
    const deps = fakeDeps(fetcher, fceSnap());
    const r = await processDocument(deps.deps, "fce-1");
    expect(r.outcome).toBe("aprobado");
    const req = calls.find((c) => c.op === "FECAESolicitar")!.body;
    expect(req).toContain("<ar:CbteTipo>201</ar:CbteTipo>");
    expect(req).toContain("<ar:FchVtoPago>20270129</ar:FchVtoPago>");
    expect(req).toContain(`<ar:Opcional><ar:Id>2101</ar:Id><ar:Valor>${CBU}</ar:Valor></ar:Opcional>`);
    expect(req).toContain("<ar:Opcional><ar:Id>27</ar:Id><ar:Valor>SCA</ar:Valor></ar:Opcional>");
  });

  it("la FCE no sale por CAEA: ARCA caído → reintenta por CAE", async () => {
    const fetcher: FetchLike = async () => {
      throw new Error("ECONNRESET");
    };
    const d = fakeDeps(fetcher, fceSnap());
    const r = await processDocument(d.deps, "fce-1");
    expect(r.outcome).toBe("reintentar");
    expect(d.caeaCalls).toBe(0);
  });
});

function fakeDeps(fetcher: FetchLike, snap: Snapshot) {
  let current = snap;
  const out = { caeaCalls: 0, deps: undefined as unknown as WorkerDeps };
  out.deps = {
    now: () => NOW,
    auth: async () => ({ ok: true, auth: { token: "T", sign: "S", cuit: "30500000003" } }),
    wsfe: () => createWsfeClient({ fetch: fetcher, endpoints: { wsaa: "http://localhost/wsaa", wsfe: "http://localhost/wsfe" } }),
    cuitFor: () => "30500000003",
    db: {
      snapshot: async () => current,
      markSending: async (_id, p) => {
        current = { ...current, document: { ...current.document, cbte_nro: p.cbte_nro as number } };
      },
      applyResult: async () => undefined,
      caeaIssue: async () => {
        out.caeaCalls++;
        return null;
      },
      setQr: async () => undefined,
      informResult: async () => undefined,
      logEvent: async () => undefined,
    },
  };
  return out;
}

describe("ticket y PDF", () => {
  it("el ticket muestra la leyenda FCE en el nombre del comprobante", () => {
    const t = ticketFiscal({
      status: "aprobado",
      cbte_tipo: 201,
      pto_vta: 3,
      cbte_nro: 7,
      cae: "76412345678901",
      cae_vto: "2027-01-09",
      qr_url: null,
    });
    expect(t?.cbteLabel).toBe("Factura de Crédito Electrónica MiPyMEs (FCE) A");
    expect(t?.letter).toBe("A");
    expect(t?.codigo).toBe("201");
  });
});
