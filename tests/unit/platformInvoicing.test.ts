// @vitest-environment node
// FIS-049 (ADR-252): worker platform_invoicing. Base falsa en memoria (espejo
// de platform_doc_claim / mark_sending / apply_result de FIS-048) y un ARCA
// falso con fixtures SOAP: 3 facturas, 1 NC y 1 ND en homologación simulada,
// recuperación de un timeout incierto sin duplicar el número, corrida
// degradada sin CUIT y el PDF con QR. Nunca se llama a ARCA.
import { describe, expect, it, vi } from "vitest";
import * as PDFLib from "pdf-lib";
import { createWsfeClient, type FetchLike } from "@/supabase/functions/_shared/arca/client";
import { decodeQrUrl } from "@/supabase/functions/_shared/arca/qr";
import { renderDocumentPdf, type PdfLib } from "@/supabase/functions/_shared/pdf/documentPdf";
import {
  HOMOLOGATION_LEGEND,
  authOutcome,
  buildPlatformDocModel,
  checksDue,
  platformDocNumber,
  platformDocPdfPath,
  preflight,
  runPlatformInvoicing,
  toPlatformResult,
  toWorkerSnapshot,
  type IssuerContext,
  type PlatformAuthResult,
  type PlatformDocLine,
  type PlatformDocRow,
  type PlatformDocSnapshot,
  type PlatformInvoicingDeps,
} from "@/supabase/functions/_shared/platformInvoicing";
import * as F from "../fixtures/arcaSoap";

const lib = PDFLib as unknown as PdfLib;
const NOW = new Date("2026-10-13T13:00:00Z"); // 13/10/2026 en Argentina
const TENANT = "11111111-1111-4111-8111-111111111111";
const ISSUER_CUIT = "30500000003";
const PV = 3;

const ISSUER = {
  environment: "homologacion",
  cuit: ISSUER_CUIT,
  razon_social: "NinjaSoft SAS",
  iva_condition: "responsable_inscripto",
  domicilio_comercial: "Urquiza 3164, Rosario",
  pto_vta: PV,
};

const FRESH = new Date(NOW.getTime() - 3600_000).toISOString();

function ctx(over: Partial<IssuerContext> = {}): IssuerContext {
  return {
    environment: "homologacion",
    configured: true,
    ready: true,
    reason: null,
    cuit: ISSUER_CUIT,
    razon_social: ISSUER.razon_social,
    iva_condition: ISSUER.iva_condition,
    domicilio_comercial: ISSUER.domicilio_comercial,
    pto_vta: PV,
    pto_vta_checked_at: FRESH,
    services_checked_at: FRESH,
    prod_probe_at: null,
    pending_documents: 0,
    ...over,
  };
}

const RECEPTOR_RI = {
  doc_tipo: 80,
  doc_nro: "30712345671",
  razon_social: "Kiosco Ñandú SRL",
  iva_condition: "responsable_inscripto",
  iva_condition_arca_id: 1,
  domicilio: "Córdoba 1000, Rosario",
};
const RECEPTOR_CF = {
  doc_tipo: 99,
  doc_nro: null,
  razon_social: "Almacén Don Pepe",
  iva_condition: "consumidor_final",
  iva_condition_arca_id: 5,
  domicilio: null,
};

type Row = PlatformDocRow & { lines: PlatformDocLine[]; created: number };
let seq = 0;

function row(over: Partial<Row> & Pick<Row, "id" | "kind" | "letter" | "cbte_tipo" | "total_cents">): Row {
  const t = over.total_cents;
  const discriminates = over.letter === "A" || over.letter === "B";
  const net = discriminates ? Math.round((t * 100) / 121) : t;
  return {
    tenant_id: TENANT,
    pto_vta: PV,
    cbte_nro: null,
    environment: "homologacion",
    issue_date: null,
    concepto: 2,
    service_from: "2026-10-01",
    service_to: "2026-10-31",
    payment_due: "2026-10-10",
    receptor: RECEPTOR_CF,
    issuer: ISSUER,
    net_cents: net,
    iva_cents: t - net,
    exempt_cents: 0,
    iva_lines: discriminates ? [{ id: 5, rate: 21, base_cents: net, amount_cents: t - net }] : [],
    charge_id: over.kind === "invoice" ? `chg-${over.id}` : null,
    assoc_document_id: null,
    reason: null,
    status: "pending",
    attempts: 0,
    cae: null,
    cae_vto: null,
    qr_url: null,
    approved_at: null,
    pdf_path: null,
    lines: [{ description: "Plan Pro · mensual (oct 2026)", qty: 1, unit_cents: t, amount_cents: t, source: "plan" }],
    created: seq++,
    ...over,
  };
}

/** Base falsa: el mismo contrato que las RPC de FIS-048 / FIS-049. */
function fakeDb(rows: Row[]) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const log: { fn: string; id: string; p: Record<string, unknown> }[] = [];
  const series = (r: Row) => `${r.environment}:${r.pto_vta}:${r.cbte_tipo}`;
  const snapshot = (id: string): PlatformDocSnapshot | null => {
    const r = byId.get(id);
    if (!r) return null;
    const a = r.assoc_document_id ? byId.get(r.assoc_document_id) ?? null : null;
    const last = rows
      .filter((o) => o.id !== r.id && series(o) === series(r) && o.cbte_nro != null && o.issue_date)
      .map((o) => o.issue_date as string)
      .sort()
      .pop();
    const { lines, created: _c, ...doc } = r;
    return {
      document: { ...doc },
      lines,
      assoc: a
        ? { id: a.id, kind: a.kind, letter: a.letter, cbte_tipo: a.cbte_tipo, pto_vta: a.pto_vta, cbte_nro: a.cbte_nro, issue_date: a.issue_date, total_cents: a.total_cents, status: a.status }
        : null,
      last_fch: last ?? null,
      nro_taken: false,
    };
  };
  return {
    rows,
    byId,
    log,
    claim: async (limit: number) => {
      const taken = new Set<string>();
      const items: { id: string; recovering: boolean }[] = [];
      for (const r of [...rows].sort((a, b) => a.created - b.created)) {
        if (items.length >= limit) break;
        if (r.status !== "pending") continue;
        if (r.assoc_document_id && byId.get(r.assoc_document_id)?.status !== "approved") continue;
        if (taken.has(series(r)) || rows.some((o) => o.status === "sending" && series(o) === series(r))) continue;
        taken.add(series(r));
        r.status = "sending";
        r.attempts += 1;
        items.push({ id: r.id, recovering: false });
      }
      return { environment: "homologacion", items };
    },
    snapshot: async (id: string) => snapshot(id),
    markSending: async (id: string, p: Record<string, unknown>) => {
      log.push({ fn: "markSending", id, p });
      const r = byId.get(id)!;
      if (r.status !== "sending") return false;
      if (rows.some((o) => o.id !== id && series(o) === series(r) && o.cbte_nro === p.cbte_nro)) throw new Error("platform_documents_number_uidx");
      r.cbte_nro = p.cbte_nro as number;
      r.issue_date = (p.issue_date as string) ?? r.issue_date;
      return true;
    },
    applyResult: async (id: string, p: Record<string, unknown>) => {
      log.push({ fn: "applyResult", id, p });
      const r = byId.get(id)!;
      if (r.status !== "sending") return { status: r.status, ignored: true };
      const o = String(p.outcome);
      if (o === "approved") {
        Object.assign(r, {
          status: "approved",
          cbte_nro: (p.cbte_nro as number) ?? r.cbte_nro,
          issue_date: (p.issue_date as string) ?? r.issue_date,
          cae: p.cae as string,
          cae_vto: p.cae_vto as string,
          qr_url: p.qr_url as string,
          approved_at: NOW.toISOString(),
        });
      } else {
        const keep = Boolean(p.keep_number);
        r.status = o === "retry" ? "pending" : o;
        if (!keep) {
          r.cbte_nro = null;
          r.issue_date = null;
        }
      }
      return { status: r.status };
    },
  };
}

type Route = string | "timeout";

/** ARCA falso con estado: numera por serie y aprueba lo que le piden. */
function fakeArca(opts: { solicitar?: Route[]; ptos?: string } = {}) {
  const last = new Map<string, number>();
  const calls: { op: string; body: string }[] = [];
  const queue = [...(opts.solicitar ?? [])];
  const m = (body: string, tag: string) => Number(new RegExp(`<ar:${tag}>(\\d+)<`).exec(body)?.[1] ?? 0);
  const fetcher: FetchLike = async (_url, init) => {
    const op = (init.headers.SOAPAction ?? "").replace(/"/g, "").split("/").pop() ?? "";
    calls.push({ op, body: init.body });
    const key = `${m(init.body, "PtoVta")}:${m(init.body, "CbteTipo")}`;
    let text: string;
    if (op === "FECompUltimoAutorizado") {
      text = F.ULTIMO(last.get(key) ?? 0, m(init.body, "PtoVta"), m(init.body, "CbteTipo"));
    } else if (op === "FECAESolicitar") {
      const nro = m(init.body, "CbteDesde");
      last.set(key, nro); // ARCA lo autoriza aunque la respuesta no llegue
      const next = queue.shift();
      if (next === "timeout") {
        const e = new Error("aborted");
        e.name = "AbortError";
        throw e;
      }
      text = next ?? F.CAE_APROBADO(nro, `7641234567${String(nro).padStart(4, "0")}`);
    } else if (op === "FECompConsultar") {
      const nro = m(init.body, "CbteNro");
      text = F.CONSULTA(nro, `7641234567${String(nro).padStart(4, "0")}`, "121");
    } else if (op === "FEParamGetPtosVenta") {
      text = opts.ptos ?? F.PTOS_VENTA;
    } else if (op === "FEDummy") {
      text = F.FEDUMMY_OK;
    } else {
      throw new Error(`sin fixture para ${op}`);
    }
    return { status: 200, text: async () => text };
  };
  return { fetcher, calls, last };
}

const AUTH_OK: PlatformAuthResult = { ok: true, token: "T", sign: "S", cuit: ISSUER_CUIT };

function harness(rows: Row[], o: { ctx?: IssuerContext; arca?: ReturnType<typeof fakeArca>; auth?: (service: string) => PlatformAuthResult } = {}) {
  const db = fakeDb(rows);
  const arca = o.arca ?? fakeArca();
  const files = new Map<string, Uint8Array>();
  const recorded: { check: string; pto?: number | null }[] = [];
  const pdfs: { id: string; path: string; sha: string }[] = [];
  const deps: PlatformInvoicingDeps = {
    now: () => NOW,
    context: async () => o.ctx ?? ctx(),
    claim: db.claim,
    consumeFiscalPending: vi.fn(async () => ({ created: 0, waiting: 0, failed: 0 })),
    linkAutoDocuments: vi.fn(async () => ({ linked: 0, failed: 0 })),
    snapshot: db.snapshot,
    markSending: db.markSending,
    applyResult: db.applyResult,
    logEvent: vi.fn(async () => undefined),
    auth: async (_env, service) => (o.auth ? o.auth(service) : AUTH_OK),
    wsfe: () => createWsfeClient({ fetch: arca.fetcher, endpoints: { wsaa: "http://localhost/wsaa", wsfe: "http://localhost/wsfe" } }),
    recordCheck: async (_env, check, pto) => void recorded.push({ check, pto }),
    pdfBacklog: async () => rows.filter((r) => r.status === "approved" && !r.pdf_path).map((r) => r.id),
    renderPdf: (model) => renderDocumentPdf(lib, model),
    upload: async (path, bytes) => void files.set(path, bytes),
    setPdf: async (id, path, sha) => {
      pdfs.push({ id, path, sha });
      db.byId.get(id)!.pdf_path = path;
    },
  };
  return { deps, db, arca, files, recorded, pdfs };
}

const ops = (calls: { op: string }[]) => calls.map((c) => c.op);

// ---------------------------------------------------------------------------
describe("toWorkerSnapshot / preflight", () => {
  it("factura A: IVA incluido discriminado, receptor con CUIT y concepto 2", () => {
    const r = row({ id: "fa", kind: "invoice", letter: "A", cbte_tipo: 1, total_cents: 12100, receptor: RECEPTOR_RI });
    const s = toWorkerSnapshot({ document: r, lines: r.lines, assoc: null, last_fch: null }, NOW);
    expect(s.document).toMatchObject({ origin: "sale", cbte_tipo: 1, pto_vta: PV, imp_total: 121, doc_tipo: 80, doc_nro: "30712345671", concepto: 2 });
    expect(s.sale.receptor).toMatchObject({ arca_condition_id: 1, arca_doc_type: 80 });
    expect(s.tax_lines).toEqual([{ kind: "iva", tax: "iva", rate_code: "21", rate: 21, base: 100, amount: 21, arca_id: 5 }]);
    expect(s.settings?.caea_enabled).toBe(false);
    expect(s.emitter.cuit).toBe(ISSUER_CUIT);
  });

  it("NC: va como devolución por su propio total, con el asociado", () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 12100, status: "approved", cbte_nro: 7, issue_date: "2026-10-12" });
    const nc = row({ id: "nc", kind: "credit_note", letter: "B", cbte_tipo: 8, total_cents: 6050, assoc_document_id: "fb" });
    const db = fakeDb([fb, nc]);
    return db.snapshot("nc").then((raw) => {
      const s = toWorkerSnapshot(raw!, NOW);
      expect(s.document.origin).toBe("return");
      expect(s.return_total).toBe(60.5);
      expect(s.assoc).toEqual({ cbte_tipo: 6, pto_vta: PV, cbte_nro: 7, cbte_fch: "2026-10-12", imp_total: 121 });
    });
  });

  it("preflight: sin condición del receptor, sin PV o con el asociado sin número", () => {
    const base = row({ id: "x", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 100 });
    const snap = (d: Partial<PlatformDocRow>, assoc: PlatformDocSnapshot["assoc"] = null): PlatformDocSnapshot => ({ document: { ...base, ...d }, lines: [], assoc, last_fch: null });
    expect(preflight(snap({}))).toBeNull();
    expect(preflight(snap({ receptor: { ...RECEPTOR_CF, iva_condition_arca_id: null } }))).toBe("receptor_sin_condicion");
    expect(preflight(snap({ pto_vta: null }))).toBe("sin_punto_de_venta");
    expect(preflight(snap({ issuer: { ...ISSUER, cuit: null } }))).toBe("emisor_sin_cuit");
    expect(preflight(snap({ kind: "debit_note", cbte_tipo: 7, assoc_document_id: "fb" }, null))).toBe("asociado_sin_numero");
  });
});

describe("traducción de resultados y acceso", () => {
  it("aprobado / reintentar / requiere acción → dialecto de platform_doc_apply_result", () => {
    expect(toPlatformResult({ outcome: "aprobado", cbte_nro: 3, cbte_fch: "2026-10-13", cae: "1", cae_vto: "2026-10-23", qr_url: "u", observations: [], events: [] })).toEqual({
      outcome: "approved",
      action: "FECAESolicitar",
      cbte_nro: 3,
      cae: "1",
      cae_vto: "2026-10-23",
      qr_url: "u",
      issue_date: "2026-10-13",
    });
    expect(toPlatformResult({ outcome: "reintentar", keep_number: true, error_code: "sin_respuesta" })).toMatchObject({ outcome: "retry", keep_number: true });
    expect(toPlatformResult({ outcome: "requiere_accion", error_code: "receptor_sin_cuit" }).outcome).toBe("requires_action");
    expect(toPlatformResult({ outcome: "rechazado" }).outcome).toBe("rejected");
  });

  it("el certificado tiene que ser de la CUIT del emisor", () => {
    expect(authOutcome(AUTH_OK, ISSUER_CUIT)).toEqual({ ok: true, auth: { token: "T", sign: "S", cuit: ISSUER_CUIT } });
    expect(authOutcome({ ...AUTH_OK, cuit: "20111111112" }, ISSUER_CUIT)).toMatchObject({ ok: false, kind: "action", code: "issuer_cuit_mismatch" });
    expect(authOutcome({ ok: false, transient: true, code: "sin_respuesta", message: "x" }, ISSUER_CUIT)).toMatchObject({ ok: false, kind: "transient" });
  });
});

describe("runPlatformInvoicing", () => {
  it("hoy (sin CUIT): corrida degradada, sin ARCA ni escrituras", async () => {
    const forbidden = () => {
      throw new Error("no debería llamarse");
    };
    const deps: PlatformInvoicingDeps = {
      now: () => NOW,
      context: async () => ({ environment: "homologacion", configured: false, ready: false, reason: "issuer_cuit_missing", pending_documents: 2 }),
      claim: forbidden,
      consumeFiscalPending: forbidden,
      linkAutoDocuments: forbidden,
      snapshot: forbidden,
      markSending: forbidden,
      applyResult: forbidden,
      logEvent: forbidden,
      auth: forbidden,
      wsfe: forbidden,
      recordCheck: forbidden,
      pdfBacklog: forbidden,
      renderPdf: forbidden,
      upload: forbidden,
      setPdf: forbidden,
    };
    const r = await runPlatformInvoicing(deps);
    expect(r).toMatchObject({ ok: true, degraded: true, reason: "issuer_cuit_missing", pending_issuer: 2, processed: [], pdfs: 0, errors: [] });
  });

  it("producción sin el checklist: el claim corta (issuer_not_ready) y no se encola nada", async () => {
    const h = harness([], { ctx: ctx({ environment: "produccion", ready: false, prod_probe_at: FRESH }) });
    h.deps.productionEnabled = true;
    h.deps.claim = async () => ({ environment: "produccion", items: [], skipped: "issuer_not_ready" });
    const r = await runPlatformInvoicing(h.deps);
    expect(r).toMatchObject({ degraded: true, reason: "issuer_not_ready" });
    expect(h.deps.consumeFiscalPending).not.toHaveBeenCalled();
    expect(h.deps.linkAutoDocuments).not.toHaveBeenCalled();
    expect(h.arca.calls).toEqual([]);
  });

  it("homologación simulada: 3 facturas, 1 ND y 1 NC aprobadas, con CbtesAsoc, QR y PDF", async () => {
    const fa = row({ id: "fa", kind: "invoice", letter: "A", cbte_tipo: 1, total_cents: 12100, receptor: RECEPTOR_RI });
    const fb1 = row({ id: "fb1", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 12100 });
    const fb2 = row({ id: "fb2", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 24200 });
    const nd = row({ id: "nd", kind: "debit_note", letter: "B", cbte_tipo: 7, total_cents: 1210, assoc_document_id: "fb1", reason: "Punitorios por pago fuera de término" });
    const nc = row({ id: "nc", kind: "credit_note", letter: "B", cbte_tipo: 8, total_cents: 1210, assoc_document_id: "nd", reason: "Condonación de punitorios" });
    const h = harness([fa, fb1, fb2, nd, nc]);

    // Vuelta 1: FA, FB1 (FB2 espera: misma serie en vuelo). Vuelta 2: FB2 y la
    // ND (su factura ya está aprobada). Vuelta 3: la NC (su ND aprobada).
    for (let i = 0; i < 4; i++) await runPlatformInvoicing(h.deps);

    for (const d of [fa, fb1, fb2, nd, nc]) expect(d.status, d.id).toBe("approved");
    expect([fa.cbte_nro, fb1.cbte_nro, fb2.cbte_nro, nd.cbte_nro, nc.cbte_nro]).toEqual([1, 1, 2, 1, 1]);
    expect(fa.issue_date).toBe("2026-10-13");
    expect(decodeQrUrl(String(fa.qr_url))).toMatchObject({ cuit: 30500000003, ptoVta: PV, tipoCmp: 1, nroCmp: 1, importe: 121, tipoDocRec: 80, nroDocRec: 30712345671, tipoCodAut: "E" });

    const sol = h.arca.calls.filter((c) => c.op === "FECAESolicitar");
    expect(sol).toHaveLength(5);
    const ndBody = sol.find((c) => c.body.includes("<ar:CbteTipo>7<"))!.body;
    expect(ndBody).toContain("<ar:CbtesAsoc><ar:CbteAsoc><ar:Tipo>6</ar:Tipo><ar:PtoVta>3</ar:PtoVta><ar:Nro>1</ar:Nro>");
    const ncBody = sol.find((c) => c.body.includes("<ar:CbteTipo>8<"))!.body;
    expect(ncBody).toContain("<ar:Tipo>7</ar:Tipo>");
    // Concepto 2 con período, vencimiento corrido a la fecha del comprobante y receptor (§16.2).
    const faBody = sol.find((c) => c.body.includes("<ar:CbteTipo>1<"))!.body;
    expect(faBody).toContain("<ar:Concepto>2</ar:Concepto>");
    expect(faBody).toContain("<ar:FchServDesde>20261001</ar:FchServDesde><ar:FchServHasta>20261031</ar:FchServHasta><ar:FchVtoPago>20261013</ar:FchVtoPago>");
    expect(faBody).toContain("<ar:DocTipo>80</ar:DocTipo><ar:DocNro>30712345671</ar:DocNro>");
    expect(faBody).toContain("<ar:ImpNeto>100.00</ar:ImpNeto>");
    expect(faBody).toContain("<ar:ImpIVA>21.00</ar:ImpIVA>");
    expect(faBody).toContain("<ar:CondicionIVAReceptorId>1</ar:CondicionIVAReceptorId>");
    expect(faBody).toContain("<ar:MonId>PES</ar:MonId>");

    // Un PDF por comprobante, en la carpeta del negocio.
    expect(h.pdfs.map((p) => p.id).sort()).toEqual(["fa", "fb1", "fb2", "nc", "nd"]);
    for (const p of h.pdfs) {
      expect(p.path).toBe(`${TENANT}/${p.id}.pdf`);
      expect(p.sha).toMatch(/^[0-9a-f]{64}$/);
      expect(new TextDecoder().decode(h.files.get(p.path)!.slice(0, 5))).toBe("%PDF-");
    }
  });

  it("un timeout incierto no duplica el número: la vuelta siguiente lo recupera con FECompConsultar", async () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 12100 });
    const arca = fakeArca({ solicitar: ["timeout"] });
    const h = harness([fb], { arca });

    const r1 = await runPlatformInvoicing(h.deps);
    expect(r1.processed[0]).toMatchObject({ id: "fb", outcome: "reintentar", detail: "sin_respuesta" });
    expect(fb).toMatchObject({ status: "pending", cbte_nro: 1 }); // número guardado

    await runPlatformInvoicing(h.deps);
    expect(fb).toMatchObject({ status: "approved", cbte_nro: 1, cae: "76412345670001" });
    expect(ops(arca.calls).filter((o) => o === "FECAESolicitar")).toHaveLength(1);
    expect(ops(arca.calls)).toContain("FECompConsultar");
  });

  it("timeout que no llegó a ARCA: reenvía con el MISMO número", async () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 12100 });
    const arca = fakeArca({ solicitar: ["timeout"] });
    const h = harness([fb], { arca });
    await runPlatformInvoicing(h.deps);
    arca.last.delete(`${PV}:6`); // ARCA nunca lo autorizó
    await runPlatformInvoicing(h.deps);
    expect(fb).toMatchObject({ status: "approved", cbte_nro: 1 });
    const nros = arca.calls.filter((c) => c.op === "FECAESolicitar").map((c) => /<ar:CbteDesde>(\d+)</.exec(c.body)?.[1]);
    expect(nros).toEqual(["1", "1"]);
  });

  it("preflight: receptor sin condición → requiere acción sin llamar a ARCA", async () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 100, receptor: { ...RECEPTOR_CF, iva_condition: null, iva_condition_arca_id: null } });
    const h = harness([fb]);
    const r = await runPlatformInvoicing(h.deps);
    expect(r.processed[0]).toMatchObject({ outcome: "requiere_accion", detail: "receptor_sin_condicion" });
    expect(fb.status).toBe("requires_action");
    expect(h.arca.calls).toEqual([]);
  });

  it("el certificado de otra CUIT deja el comprobante en requiere acción", async () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 100 });
    const h = harness([fb], { auth: () => ({ ...AUTH_OK, cuit: "20111111112" }) });
    await runPlatformInvoicing(h.deps);
    expect(fb.status).toBe("requires_action");
    expect(h.arca.calls).toEqual([]);
  });

  it("un error del worker libera la serie conservando el número", async () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 12100 });
    const h = harness([fb]);
    h.deps.markSending = async () => {
      throw new Error("db caída");
    };
    const r = await runPlatformInvoicing(h.deps);
    expect(r.errors[0]).toMatchObject({ id: "fb", step: "process" });
    expect(fb.status).toBe("pending");
    expect(h.db.log.find((l) => l.fn === "applyResult")?.p).toMatchObject({ outcome: "retry", error_code: "worker_error", keep_number: true });
  });

  it("mark_sending devuelve false (otra corrida lo cerró): no se pide el CAE", async () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 12100 });
    const h = harness([fb]);
    h.deps.markSending = async () => false;
    const r = await runPlatformInvoicing(h.deps);
    expect(r.errors[0]).toMatchObject({ id: "fb", step: "process", error: "mark_sending_not_sending" });
    expect(ops(h.arca.calls)).not.toContain("FECAESolicitar");
  });

  it("producción sin PLATFORM_INVOICING_PRODUCTION: degradada, sin ARCA", async () => {
    const h = harness([], { ctx: ctx({ environment: "produccion" }) });
    const r = await runPlatformInvoicing(h.deps);
    expect(r).toMatchObject({ degraded: true, reason: "production_not_enabled" });
    expect(h.arca.calls).toEqual([]);
  });

  it("un error en las verificaciones no frena la emisión", async () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 12100 });
    const h = harness([fb], { ctx: ctx({ services_checked_at: null }) });
    const auth = h.deps.auth;
    let first = true;
    h.deps.auth = async (env, service) => {
      if (first) {
        first = false;
        throw new Error("red caída");
      }
      return auth(env, service);
    };
    const r = await runPlatformInvoicing(h.deps);
    expect(r.errors[0]).toMatchObject({ step: "checks" });
    expect(fb.status).toBe("approved");
  });

  it("vencido el presupuesto, lo reclamado vuelve a la cola", async () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 100 });
    const h = harness([fb]);
    h.deps.deadline = NOW.getTime() - 1;
    const r = await runPlatformInvoicing(h.deps);
    expect(r.processed).toEqual([{ id: "fb", outcome: "liberado" }]);
    expect(fb.status).toBe("pending");
    expect(h.arca.calls).toEqual([]);
  });

  it("encola los pendientes fiscales y los programados de FIS-053", async () => {
    const h = harness([]);
    const r = await runPlatformInvoicing(h.deps);
    expect(h.deps.consumeFiscalPending).toHaveBeenCalledWith(50);
    expect(h.deps.linkAutoDocuments).toHaveBeenCalledWith(50);
    expect(r.enqueued).toEqual({ fiscal_pending: { created: 0, waiting: 0, failed: 0 }, auto_documents: { linked: 0, failed: 0 } });
  });

  it("rearma el PDF de un aprobado que quedó sin PDF", async () => {
    const fb = row({ id: "fb", kind: "invoice", letter: "B", cbte_tipo: 6, total_cents: 12100, status: "approved", cbte_nro: 4, issue_date: "2026-10-12", cae: "76412345670004", cae_vto: "2026-10-22" });
    const h = harness([fb]);
    const r = await runPlatformInvoicing(h.deps);
    expect(r.pdfs).toBe(1);
    expect(fb.pdf_path).toBe(`${TENANT}/fb.pdf`);
  });
});

describe("verificaciones del checklist (§16.1)", () => {
  it("homologación: servicios y PV verificados se marcan", async () => {
    const h = harness([], { ctx: ctx({ pto_vta_checked_at: null, services_checked_at: null }) });
    const r = await runPlatformInvoicing(h.deps);
    expect(r.checks).toEqual({ services: "ok", pto_vta: "ok" });
    expect(h.recorded).toEqual([{ check: "services", pto: null }, { check: "pto_vta", pto: PV }]);
  });

  it("homologación con la lista de PV vacía: se omite sin error", async () => {
    const h = harness([], { ctx: ctx({ pto_vta_checked_at: null }), arca: fakeArca({ ptos: F.PTOS_VENTA_VACIO }) });
    const r = await runPlatformInvoicing(h.deps);
    expect(r.checks.pto_vta).toBe("skipped");
    expect(r.errors).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  it("el PV que no figura en ARCA no se marca", async () => {
    const h = harness([], { ctx: ctx({ pto_vta: 4, pto_vta_checked_at: null }), arca: fakeArca() });
    const r = await runPlatformInvoicing(h.deps);
    expect(r.checks.pto_vta).toBe("failed"); // el 4 está bloqueado en el fixture
    expect(h.recorded).toEqual([]);
  });

  it("padrón sin autorizar: services no se marca", async () => {
    const h = harness([], {
      ctx: ctx({ services_checked_at: null }),
      auth: (s) => (s === "wsfe" ? AUTH_OK : { ok: false, transient: false, code: "coe.notAuthorized", message: "no" }),
    });
    const r = await runPlatformInvoicing(h.deps);
    expect(r.checks.services).toBe("failed");
    expect(h.recorded).toEqual([]);
  });

  it("producción: prueba con FEDummy y FECompUltimoAutorizado", async () => {
    const h = harness([], { ctx: ctx({ environment: "produccion", prod_probe_at: null }) });
    h.deps.productionEnabled = true;
    const r = await runPlatformInvoicing(h.deps);
    expect(r.checks).toEqual({ prod_probe: "ok" });
    expect(h.recorded).toEqual([{ check: "prod_probe", pto: null }]);
    expect(ops(h.arca.calls)).toEqual(["FEDummy", "FECompUltimoAutorizado"]);
  });

  it("checksDue: más de un día o sin marca", () => {
    expect(checksDue(ctx(), NOW)).toEqual([]);
    expect(checksDue(ctx({ services_checked_at: "2026-10-11T00:00:00Z" }), NOW)).toEqual(["services"]);
    expect(checksDue(ctx({ environment: "produccion" }), NOW)).toEqual(["prod_probe"]);
  });
});

describe("PDF (§12.2)", () => {
  const approved = (over: Partial<Row> = {}) =>
    row({
      id: "fa",
      kind: "invoice",
      letter: "A",
      cbte_tipo: 1,
      total_cents: 5_400_000,
      receptor: RECEPTOR_RI,
      status: "approved",
      cbte_nro: 123,
      issue_date: "2026-10-13",
      cae: "76412345678901",
      cae_vto: "2026-10-23",
      qr_url: "https://www.arca.gob.ar/fe/qr/?p=eyJ2ZXIiOjF9",
      ...over,
    });
  const snapOf = (r: Row): PlatformDocSnapshot => {
    const { lines, created: _c, ...doc } = r;
    return { document: doc, lines, assoc: null, last_fch: null };
  };

  it("factura A: letra, código, número, emisor, receptor, neto e IVA, CAE y QR", () => {
    const m = buildPlatformDocModel(snapOf(approved()));
    expect(m).toMatchObject({ title: "Factura", letter: "A", code: "COD. 001", number: "00003-00000123", issuedOn: "13/10/2026" });
    expect(m.issuer.lines).toContain("CUIT 30-50000000-3");
    expect(m.issuer.lines).toContain("Punto de venta 00003");
    expect(m.recipient.lines).toContain("CUIT 30-71234567-1");
    expect(m.meta).toContainEqual(["Período", "01/10/2026 al 31/10/2026"]);
    expect(m.totals.map((t) => t.label)).toEqual(["Neto gravado", "IVA 21 %", "Total"]);
    expect(m.totals.reduce((s, t) => (t.label === "Total" ? s : s + t.cents), 0)).toBe(5_400_000);
    expect(m.fiscal).toMatchObject({ cae: "76412345678901", caeDue: "23/10/2026" });
    expect(m.fiscal?.qrModules?.length).toBeGreaterThan(20);
    expect(m.legend).toBe(HOMOLOGATION_LEGEND);
  });

  it("factura B con IVA contenido; producción sin leyenda de homologación", () => {
    const m = buildPlatformDocModel(snapOf(approved({ letter: "B", cbte_tipo: 6, receptor: RECEPTOR_CF, environment: "produccion" })));
    expect(m.code).toBe("COD. 006");
    expect(m.totals.map((t) => t.label)).toEqual(["Total", "IVA contenido"]);
    expect(m.legend).toBeNull();
  });

  it("se renderiza con pdf-lib y la ruta queda en la carpeta del negocio", async () => {
    const bytes = await renderDocumentPdf(lib, buildPlatformDocModel(snapOf(approved()), NOW));
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const doc = await PDFLib.PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(platformDocPdfPath({ tenant_id: TENANT, id: "abc" })).toBe(`${TENANT}/abc.pdf`);
    expect(platformDocNumber({ pto_vta: 5, cbte_nro: 123 })).toBe("00005-00000123");
  });
});
