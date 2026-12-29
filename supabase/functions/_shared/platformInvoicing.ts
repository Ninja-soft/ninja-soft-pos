// =============================================================================
// Worker de la cola fiscal de la PLATAFORMA (FIS-049 · ADR-252).
//
// Emite con CAE las facturas, NC y ND que NinjaSoft hace a sus negocios
// (platform_documents, FIS-048 · ADR-250), con la misma lógica que la cola de
// los negocios (ADR-072): reutiliza processDocument de ./arca/worker.ts con un
// WorkerDb propio que traduce la foto de platform_doc_snapshot al Snapshot del
// worker y los resultados al dialecto de platform_doc_apply_result. Así la
// recuperación ante un resultado incierto (número guardado antes de mandar +
// FECompConsultar) es la misma: un timeout nunca duplica el número.
//
// Una corrida (runPlatformInvoicing):
//   1. Contexto del emisor activo. Sin CUIT, condición, PV o certificado →
//      corrida "degradada": no llama a ARCA ni escribe nada.
//   2. Verificaciones del checklist (§16.1) vencidas (> 1 día): WSAA de wsfe y
//      ws_sr_constancia_inscripcion (services), FEParamGetPtosVenta (pto_vta),
//      y en producción FEDummy + FECompUltimoAutorizado (prod_probe). Se
//      marcan con platform_issuer_record_check.
//   3. Claim. skipped: issuer_not_ready (p. ej. producción sin el checklist)
//      → degradada, sin efectos.
//   4. Encolados: platform_fiscal_pending → ND / NC y platform_auto_documents
//      (FIS-053) → factura del cargo. Entran al claim de la próxima vuelta.
//   5. Cada comprobante reclamado: processDocument → y si se aprobó, el PDF.
//   6. Aprobados sin PDF (un upload que falló antes): se rearman.
//
// Sin dependencias de Deno ni de npm: la base, ARCA, el PDF y el Storage se
// inyectan (la Edge platform_invoicing y vitest con fixtures).
// =============================================================================
import { processDocument, tiposForEmitter, type AuthOutcome, type Snapshot, type WorkerDb, type WorkerDeps } from "./arca/worker.ts";
import { activePointsOfSale } from "./arca/wsfe.ts";
import { classifyWsfeErrors } from "./arca/errors.ts";
import { CBTE_LABEL } from "./arca/comprobante.ts";
import type { WsfeClient } from "./arca/client.ts";
import type { ArcaEnv } from "./arca/config.ts";
import { encodeQr } from "./mercadolibre/qrcode.ts";
import { formatDayAr, type DocumentPdfLine, type DocumentPdfModel, type DocumentPdfTotal } from "./pdf/documentPdf.ts";
import { formatCuitDigits, ivaLabel } from "./platformAutoInvoice.ts";

export const PLATFORM_DOCS_BUCKET = "platform-documents";
export const WSFE_SERVICE = "wsfe";
export const PADRON_SERVICE = "ws_sr_constancia_inscripcion";
export const HOMOLOGATION_LEGEND = "Comprobante de homologación: sin validez fiscal.";
/** Cada cuánto se repiten las verificaciones del checklist contra ARCA. */
export const CHECK_MAX_AGE_MS = 24 * 3600_000;

// ---------------------------------------------------------------------------
// Datos que devuelve la base
// ---------------------------------------------------------------------------
export interface IssuerContext {
  environment: ArcaEnv | null;
  configured: boolean;
  ready: boolean;
  reason: string | null;
  cuit?: string | null;
  razon_social?: string | null;
  iva_condition?: string | null;
  domicilio_comercial?: string | null;
  pto_vta?: number | null;
  pto_vta_checked_at?: string | null;
  services_checked_at?: string | null;
  prod_probe_at?: string | null;
  pending_documents?: number;
}

export interface PlatformReceptor {
  doc_tipo?: number | null;
  doc_nro?: string | null;
  razon_social?: string | null;
  iva_condition?: string | null;
  iva_condition_arca_id?: number | null;
  domicilio?: string | null;
}

export interface PlatformIssuerSnap {
  environment?: string | null;
  cuit?: string | null;
  razon_social?: string | null;
  iva_condition?: string | null;
  domicilio_comercial?: string | null;
  pto_vta?: number | null;
}

export interface PlatformDocRow {
  id: string;
  tenant_id: string;
  kind: "invoice" | "credit_note" | "debit_note";
  letter: "A" | "B" | "C" | null;
  cbte_tipo: number | null;
  pto_vta: number | null;
  cbte_nro: number | null;
  environment: ArcaEnv | null;
  issue_date: string | null;
  concepto: number;
  service_from: string | null;
  service_to: string | null;
  payment_due: string | null;
  receptor: PlatformReceptor | null;
  issuer: PlatformIssuerSnap | null;
  net_cents: number;
  iva_cents: number;
  exempt_cents: number;
  total_cents: number;
  iva_lines: Array<{ id: number; rate: number; base_cents: number; amount_cents: number }>;
  charge_id: string | null;
  assoc_document_id: string | null;
  reason: string | null;
  status: string;
  attempts: number;
  cae: string | null;
  cae_vto: string | null;
  qr_url: string | null;
  approved_at: string | null;
  pdf_path: string | null;
}

export interface PlatformDocLine {
  description: string;
  qty: number | string | null;
  unit_cents: number | null;
  amount_cents: number;
  source?: string | null;
}

export interface PlatformDocAssoc {
  id: string;
  kind: string;
  letter: string | null;
  cbte_tipo: number | null;
  pto_vta: number | null;
  cbte_nro: number | null;
  issue_date: string | null;
  total_cents: number;
  status: string;
}

export interface PlatformDocSnapshot {
  document: PlatformDocRow;
  lines: PlatformDocLine[];
  assoc: PlatformDocAssoc | null;
  last_fch: string | null;
  nro_taken?: boolean;
}

// ---------------------------------------------------------------------------
// Foto → Snapshot del worker de ARCA
// ---------------------------------------------------------------------------
const pesos = (cents: number | null | undefined) => Math.round(Number(cents ?? 0)) / 100;

/**
 * Lo que falta para poder armar el pedido, o null. La NC / ND necesita su
 * asociado con número; la condición del receptor es obligatoria (RG 5616:
 * sin ella el worker de ARCA asumiría consumidor final).
 */
export function preflight(s: PlatformDocSnapshot): string | null {
  const d = s.document;
  if (!d.environment || d.pto_vta == null || d.cbte_tipo == null || !d.letter) return "sin_punto_de_venta";
  const r = d.receptor ?? {};
  if (!r.iva_condition || r.iva_condition_arca_id == null) return "receptor_sin_condicion";
  if (!d.issuer?.cuit) return "emisor_sin_cuit";
  if (d.kind !== "invoice") {
    const a = s.assoc;
    if (!a || a.status !== "approved" || a.cbte_tipo == null || a.pto_vta == null || a.cbte_nro == null) {
      return "asociado_sin_numero";
    }
  }
  return null;
}

/**
 * Snapshot del worker (ADR-072) a partir de la foto de la plataforma. La
 * fecha del comprobante es la de emisión (§16.4): `now`. La NC va como
 * "return" por su propio total (sin escalar), la factura y la ND como "sale".
 */
export function toWorkerSnapshot(s: PlatformDocSnapshot, now: Date): Snapshot {
  const d = s.document;
  const r = d.receptor ?? {};
  const total = pesos(d.total_cents);
  const docTipo = Number(r.doc_tipo ?? 99) || 99;
  return {
    document: {
      id: d.id,
      tenant_id: d.tenant_id,
      sale_id: d.charge_id ?? d.id,
      origin: d.kind === "credit_note" ? "return" : "sale",
      environment: d.environment as ArcaEnv,
      cbte_letter: d.letter,
      cbte_tipo: d.cbte_tipo,
      pto_vta: d.pto_vta,
      cbte_nro: d.cbte_nro,
      cbte_fch: d.issue_date,
      imp_total: total,
      doc_tipo: docTipo,
      doc_nro: docTipo === 99 ? "0" : (r.doc_nro ?? null),
      concepto: d.concepto === 1 || d.concepto === 3 ? d.concepto : 2,
      status: d.status,
      attempts: d.attempts,
    },
    sale: {
      id: d.charge_id ?? d.id,
      created_at: now.toISOString(),
      total,
      net_taxed: pesos(d.net_cents),
      iva_total: pesos(d.iva_cents),
      cbte_letter: d.letter,
      receptor: {
        iva_condition: r.iva_condition ?? null,
        arca_condition_id: r.iva_condition_arca_id ?? null,
        arca_doc_type: docTipo,
        doc_number: r.doc_nro ?? null,
        name: r.razon_social ?? null,
      },
      service_from: d.service_from,
      service_to: d.service_to,
      payment_due: d.payment_due,
    },
    // IVA incluido (§22 #2): la base ya congeló neto e IVA (ADR-250 §6).
    tax_lines: (d.iva_lines ?? []).map((l) => ({
      kind: "iva",
      tax: "iva",
      rate_code: String(l.rate),
      rate: l.rate,
      base: pesos(l.base_cents),
      amount: pesos(l.amount_cents),
      arca_id: l.id,
    })),
    has_services: true,
    has_goods: false,
    return_total: d.kind === "credit_note" ? total : null,
    credited_total: 0,
    assoc: s.assoc && s.assoc.cbte_tipo != null && s.assoc.pto_vta != null && s.assoc.cbte_nro != null
      ? {
          cbte_tipo: s.assoc.cbte_tipo,
          pto_vta: s.assoc.pto_vta,
          cbte_nro: s.assoc.cbte_nro,
          cbte_fch: s.assoc.issue_date,
          imp_total: pesos(s.assoc.total_cents),
        }
      : null,
    emitter: { cuit: d.issuer?.cuit ?? null, iva_condition: d.issuer?.iva_condition ?? null },
    last_fch: s.last_fch,
    nro_taken: s.nro_taken ?? false,
    // Sin CAEA para la plataforma: una caída de ARCA se reintenta.
    settings: { max_attempts: 10, auth_mode: "propio", caea_enabled: false, caea_pto_vta: null, caea_timeout_seconds: 10 },
  };
}

// ---------------------------------------------------------------------------
// Resultados → platform_doc_mark_sending / platform_doc_apply_result
// ---------------------------------------------------------------------------
const OUTCOME: Record<string, string> = {
  aprobado: "approved",
  rechazado: "rejected",
  reintentar: "retry",
  requiere_accion: "requires_action",
};

/** Traduce el payload de processDocument al de platform_doc_apply_result. */
export function toPlatformResult(p: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    outcome: OUTCOME[String(p.outcome)] ?? String(p.outcome),
    action: p.action ?? "FECAESolicitar",
  };
  for (const k of ["cbte_nro", "cae", "cae_vto", "qr_url", "keep_number", "error_code", "error_msg", "next_attempt_at", "duration_ms", "request_xml", "response_xml"]) {
    if (p[k] !== undefined) out[k] = p[k];
  }
  if (p.cbte_fch !== undefined) out.issue_date = p.cbte_fch;
  return out;
}

export function toPlatformSending(p: Record<string, unknown>): Record<string, unknown> {
  return { cbte_nro: p.cbte_nro, issue_date: p.cbte_fch, concepto: p.concepto };
}

// ---------------------------------------------------------------------------
// Acceso a ARCA
// ---------------------------------------------------------------------------
/** Resultado de platformAuth (_shared/arca/platformAuth.ts), estructural. */
export type PlatformAuthResult =
  | { ok: true; token: string; sign: string; cuit: string }
  | { ok: false; transient: boolean; code: string; message: string };

/**
 * Ticket de la plataforma → AuthOutcome del worker. El certificado tiene que
 * ser de la CUIT del emisor activo (§16.5: nunca otra serie).
 */
export function authOutcome(a: PlatformAuthResult, issuerCuit: string | null | undefined): AuthOutcome {
  if (!a.ok) return { ok: false, kind: a.transient ? "transient" : "action", code: a.code, message: a.message };
  const want = String(issuerCuit ?? "").replace(/\D/g, "");
  if (want && a.cuit.replace(/\D/g, "") !== want) {
    return { ok: false, kind: "action", code: "issuer_cuit_mismatch", message: "El certificado de la plataforma no es de la CUIT del emisor" };
  }
  return { ok: true, auth: { token: a.token, sign: a.sign, cuit: a.cuit } };
}

// ---------------------------------------------------------------------------
// PDF (§12.2)
// ---------------------------------------------------------------------------
const pad = (n: number | null | undefined, w: number) => String(n ?? 0).padStart(w, "0");

export function platformDocNumber(d: Pick<PlatformDocRow, "pto_vta" | "cbte_nro">): string {
  return `${pad(d.pto_vta, 5)}-${pad(d.cbte_nro, 8)}`;
}

/** Objeto del bucket platform-documents: siempre en la carpeta del negocio (ADR-251). */
export function platformDocPdfPath(d: Pick<PlatformDocRow, "tenant_id" | "id">): string {
  return `${d.tenant_id}/${d.id}.pdf`;
}

const KIND_TITLE: Record<PlatformDocRow["kind"], string> = {
  invoice: "Factura",
  credit_note: "Nota de crédito",
  debit_note: "Nota de débito",
};

function receptorDoc(r: PlatformReceptor): string | null {
  const nro = r.doc_nro ? String(r.doc_nro) : null;
  if (!nro || Number(r.doc_tipo) === 99) return null;
  if (Number(r.doc_tipo) === 80 || nro.replace(/\D/g, "").length === 11) return `CUIT ${formatCuitDigits(nro)}`;
  if (Number(r.doc_tipo) === 96) return `DNI ${nro}`;
  return `Documento ${nro}`;
}

/** Modelo del PDF de un comprobante aprobado (contenido mínimo de §12.2, con QR). */
export function buildPlatformDocModel(s: PlatformDocSnapshot, createdAt?: Date): DocumentPdfModel {
  const d = s.document;
  const iss = d.issuer ?? {};
  const r = d.receptor ?? {};
  const lines: DocumentPdfLine[] = (s.lines.length > 0 ? s.lines : [{ description: KIND_TITLE[d.kind], qty: 1, unit_cents: d.total_cents, amount_cents: d.total_cents }]).map((l) => ({
    description: l.description,
    qty: l.qty == null ? null : Number(l.qty),
    unitCents: l.unit_cents,
    amountCents: l.amount_cents,
  }));
  const totals: DocumentPdfTotal[] = [];
  if (d.letter === "A") {
    totals.push({ label: "Neto gravado", cents: d.net_cents });
    for (const l of d.iva_lines ?? []) totals.push({ label: `IVA ${l.rate} %`, cents: l.amount_cents });
  }
  totals.push({ label: "Total", cents: d.total_cents, strong: true });
  if (d.letter === "B" && d.iva_cents > 0) {
    // Régimen de transparencia fiscal (Ley 27.743): IVA contenido en la B.
    totals.push({ label: "IVA contenido", cents: d.iva_cents });
  }

  const meta: Array<[string, string]> = [];
  if (d.service_from || d.service_to) meta.push(["Período", `${formatDayAr(d.service_from)} al ${formatDayAr(d.service_to)}`]);
  if (d.payment_due) meta.push(["Vto. pago", formatDayAr(d.payment_due)]);
  if (s.assoc && s.assoc.cbte_tipo != null) {
    meta.push(["Comprobante asociado", `${CBTE_LABEL[s.assoc.cbte_tipo] ?? "Comprobante"} ${platformDocNumber(s.assoc)}`]);
  }
  if (d.kind !== "invoice" && d.reason) meta.push(["Motivo", d.reason]);

  let qrModules: boolean[][] | null = null;
  if (d.qr_url) {
    try {
      qrModules = encodeQr(d.qr_url, "M").modules;
    } catch {
      qrModules = null; // queda la URL impresa
    }
  }

  return {
    title: KIND_TITLE[d.kind],
    letter: d.letter,
    code: d.cbte_tipo != null ? `COD. ${pad(d.cbte_tipo, 3)}` : null,
    number: platformDocNumber(d),
    issuedOn: formatDayAr(d.issue_date),
    issuer: {
      name: iss.razon_social ?? "NinjaSoft",
      lines: [
        iss.cuit ? `CUIT ${formatCuitDigits(iss.cuit)}` : null,
        ivaLabel(iss.iva_condition),
        iss.domicilio_comercial,
        `Punto de venta ${pad(d.pto_vta, 5)}`,
      ],
    },
    recipient: {
      name: r.razon_social ?? "Cliente",
      lines: [receptorDoc(r), ivaLabel(r.iva_condition), r.domicilio],
    },
    meta,
    lines,
    totals,
    fiscal: d.cae ? { cae: d.cae, caeDue: formatDayAr(d.cae_vto), qrUrl: d.qr_url, qrModules } : null,
    legend: d.environment === "homologacion" ? HOMOLOGATION_LEGEND : null,
    footer: "Importes en pesos argentinos. Comprobante autorizado por ARCA. Ves el detalle de tu cuenta en pos.soft.ninja, en Mi suscripción > Facturas.",
    createdAt,
  };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Orquestación
// ---------------------------------------------------------------------------
export type IssuerCheck = "pto_vta" | "services" | "prod_probe";

export interface PlatformInvoicingDeps {
  now(): Date;
  /** PLATFORM_INVOICING_PRODUCTION=1 en la Edge: sin eso nunca se emite en producción. */
  productionEnabled?: boolean;
  /** Hora límite (epoch ms): lo reclamado después se libera sin contar como falla. */
  deadline?: number;
  context(): Promise<IssuerContext>;
  claim(limit: number): Promise<{ environment?: string | null; items: Array<{ id: string; recovering: boolean }>; skipped?: string }>;
  consumeFiscalPending(limit: number): Promise<unknown>;
  linkAutoDocuments(limit: number): Promise<unknown>;
  snapshot(id: string): Promise<PlatformDocSnapshot | null>;
  markSending(id: string, p: Record<string, unknown>): Promise<unknown>;
  applyResult(id: string, p: Record<string, unknown>): Promise<unknown>;
  /** Evento informativo en platform_document_events (fecha ajustada). */
  logEvent(doc: PlatformDocRow, p: Record<string, unknown>): Promise<unknown>;
  auth(env: ArcaEnv, service: string): Promise<PlatformAuthResult>;
  wsfe(env: ArcaEnv, opts?: { queryTimeoutMs?: number }): WsfeClient;
  recordCheck(env: ArcaEnv, check: IssuerCheck, ptoVta?: number | null): Promise<unknown>;
  pdfBacklog(limit: number): Promise<string[]>;
  renderPdf(model: DocumentPdfModel): Promise<Uint8Array>;
  upload(path: string, bytes: Uint8Array): Promise<void>;
  setPdf(id: string, path: string, sha256: string): Promise<unknown>;
}

export interface PlatformInvoicingResult {
  ok: true;
  degraded: boolean;
  reason?: string | null;
  environment: string | null;
  /** Comprobantes esperando al emisor (corrida degradada). */
  pending_issuer?: number;
  checks: Partial<Record<IssuerCheck, "ok" | "failed" | "skipped">>;
  enqueued: { fiscal_pending?: unknown; auto_documents?: unknown };
  processed: Array<{ id: string; outcome: string; detail?: string }>;
  pdfs: number;
  errors: Array<{ id: string | null; step: string; error: string }>;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

function stale(at: string | null | undefined, now: Date): boolean {
  if (!at) return true;
  const t = new Date(at).getTime();
  return !Number.isFinite(t) || now.getTime() - t > CHECK_MAX_AGE_MS;
}

/** Verificaciones del checklist (§16.1) que corresponde repetir. */
export function checksDue(ctx: IssuerContext, now: Date): IssuerCheck[] {
  const out: IssuerCheck[] = [];
  if (stale(ctx.services_checked_at, now)) out.push("services");
  if (stale(ctx.pto_vta_checked_at, now)) out.push("pto_vta");
  if (ctx.environment === "produccion" && stale(ctx.prod_probe_at, now)) out.push("prod_probe");
  return out;
}

async function runChecks(deps: PlatformInvoicingDeps, ctx: IssuerContext, out: PlatformInvoicingResult): Promise<void> {
  const env = ctx.environment as ArcaEnv;
  const due = checksDue(ctx, deps.now());
  if (due.length === 0) return;
  const a = authOutcome(await deps.auth(env, WSFE_SERVICE), ctx.cuit);
  if (!a.ok) {
    for (const c of due) out.checks[c] = "failed";
    out.errors.push({ id: null, step: "checks", error: `${a.code}: ${a.message}` });
    return;
  }
  const ws = deps.wsfe(env);
  const pv = ctx.pto_vta as number;
  const mark = async (c: IssuerCheck, ok: boolean, why?: string) => {
    out.checks[c] = ok ? "ok" : "failed";
    if (ok) await deps.recordCheck(env, c, c === "pto_vta" ? pv : null);
    else if (why) out.errors.push({ id: null, step: `check_${c}`, error: why });
  };
  for (const c of due) {
    try {
      if (c === "services") {
        const padron = await deps.auth(env, PADRON_SERVICE);
        await mark(c, padron.ok, padron.ok ? undefined : `${padron.code}: ${padron.message}`);
      } else if (c === "pto_vta") {
        const r = await ws.param(a.auth, "ptos_venta");
        const items = r.parsed?.items ?? [];
        const found = activePointsOfSale(items).some((p) => p.nro === pv && !/caea/i.test(p.emisionTipo));
        if (!r.transport && items.length === 0 && env === "homologacion") {
          // Homologación suele devolver la lista vacía (602): no se marca ni es
          // un error; el checklist de producción es el que lo exige.
          out.checks[c] = "skipped";
        } else {
          await mark(c, !r.transport && found, r.transport ? "sin_respuesta" : found ? undefined : `pto_vta_${pv}_no_habilitado`);
        }
      } else {
        const dm = await ws.dummy();
        const tipo = tiposForEmitter(ctx.iva_condition)[0] ?? 11;
        const u = await ws.ultimo(a.auth, pv, tipo);
        const ok = !dm.transport && Boolean(dm.parsed?.ok) && !u.transport && Boolean(u.parsed) && !classifyWsfeErrors(u.parsed?.errors ?? []);
        await mark(c, ok, ok ? undefined : "prueba_de_produccion_fallida");
      }
    } catch (e) {
      out.checks[c] = "failed";
      out.errors.push({ id: null, step: `check_${c}`, error: errText(e) });
    }
  }
}

/** WorkerDeps de processDocument sobre las RPC de la plataforma. */
export function platformWorkerDeps(deps: PlatformInvoicingDeps, ctx: IssuerContext, cache: Map<string, PlatformDocSnapshot>): WorkerDeps {
  const authCache = new Map<ArcaEnv, Promise<AuthOutcome>>();
  const db: WorkerDb = {
    snapshot: async (id) => {
      const s = cache.get(id) ?? (await deps.snapshot(id));
      cache.delete(id);
      return s ? toWorkerSnapshot(s, deps.now()) : null;
    },
    // Si el comprobante ya no está "sending" (otra corrida lo tomó o lo
    // cerró), la RPC devuelve false: se corta ANTES de pedir el CAE.
    markSending: async (id, p) => {
      const ok = await deps.markSending(id, toPlatformSending(p));
      if (ok !== true) throw new Error("mark_sending_not_sending");
    },
    applyResult: async (id, p) => void (await deps.applyResult(id, toPlatformResult(p))),
    caeaIssue: async () => null,
    setQr: async () => undefined,
    informResult: async () => undefined,
    logEvent: async (id, p) => {
      const s = await deps.snapshot(id);
      if (s) await deps.logEvent(s.document, p);
    },
  };
  return {
    now: () => deps.now(),
    db,
    auth: (env) => {
      let p = authCache.get(env);
      if (!p) {
        p = deps.auth(env, WSFE_SERVICE).then((a) => authOutcome(a, ctx.cuit));
        authCache.set(env, p);
      }
      return p;
    },
    wsfe: (env, opts) => deps.wsfe(env, opts),
    cuitFor: () => ctx.cuit ?? null,
  };
}

/** Arma, sube y registra el PDF de un aprobado. */
export async function storePdf(deps: PlatformInvoicingDeps, id: string): Promise<boolean> {
  const s = await deps.snapshot(id);
  if (!s || s.document.status !== "approved" || !s.document.cae) return false;
  const bytes = await deps.renderPdf(buildPlatformDocModel(s, deps.now()));
  const path = platformDocPdfPath(s.document);
  await deps.upload(path, bytes);
  await deps.setPdf(id, path, await sha256Hex(bytes));
  return true;
}

export async function runPlatformInvoicing(deps: PlatformInvoicingDeps, opts: { limit?: number; pdfLimit?: number } = {}): Promise<PlatformInvoicingResult> {
  const ctx = await deps.context();
  const out: PlatformInvoicingResult = {
    ok: true,
    degraded: false,
    environment: ctx.environment,
    checks: {},
    enqueued: {},
    processed: [],
    pdfs: 0,
    errors: [],
  };
  // 1. Emisor sin configurar (hoy: sin CUIT): nada contra ARCA ni la base.
  if (!ctx.configured || !ctx.environment) {
    return { ...out, degraded: true, reason: ctx.reason ?? "issuer_not_configured", pending_issuer: ctx.pending_documents ?? 0 };
  }

  // Producción sólo en el proyecto que lo habilita (una base restaurada o un
  // branch con los mismos datos nunca emite en producción).
  if (ctx.environment === "produccion" && !deps.productionEnabled) {
    return { ...out, degraded: true, reason: "production_not_enabled", pending_issuer: ctx.pending_documents ?? 0 };
  }

  // 2. Verificaciones del checklist (un error acá no frena la emisión).
  try {
    await runChecks(deps, ctx, out);
  } catch (e) {
    out.errors.push({ id: null, step: "checks", error: errText(e) });
  }

  // 3. Claim (la base corta si el emisor no está listo).
  const claim = await deps.claim(opts.limit ?? 3);
  if (claim.skipped) {
    return { ...out, degraded: claim.skipped === "issuer_not_ready", reason: claim.skipped, pending_issuer: ctx.pending_documents ?? 0 };
  }

  // 4. Encolados (los nuevos salen en la próxima vuelta).
  try {
    out.enqueued.fiscal_pending = await deps.consumeFiscalPending(50);
  } catch (e) {
    out.errors.push({ id: null, step: "consume_fiscal_pending", error: errText(e) });
  }
  try {
    out.enqueued.auto_documents = await deps.linkAutoDocuments(50);
  } catch (e) {
    out.errors.push({ id: null, step: "link_auto_documents", error: errText(e) });
  }

  // 5. Emisión.
  const cache = new Map<string, PlatformDocSnapshot>();
  const wdeps = platformWorkerDeps(deps, ctx, cache);
  const approved: string[] = [];
  for (const it of claim.items) {
    if (deps.deadline && deps.now().getTime() > deps.deadline) {
      // Vuelve a la cola para la próxima vuelta (conserva un número incierto).
      await deps.applyResult(it.id, {
        outcome: "retry",
        error_code: "presupuesto",
        error_msg: "Quedó para la próxima vuelta",
        keep_number: true,
        next_attempt_at: deps.now().toISOString(),
      });
      out.processed.push({ id: it.id, outcome: "liberado" });
      continue;
    }
    try {
      const raw = await deps.snapshot(it.id);
      if (!raw) {
        out.processed.push({ id: it.id, outcome: "missing" });
        continue;
      }
      const missing = preflight(raw);
      if (missing) {
        await deps.applyResult(it.id, { outcome: "requires_action", error_code: missing, error_msg: missing, keep_number: true, action: "preflight" });
        out.processed.push({ id: it.id, outcome: "requiere_accion", detail: missing });
        continue;
      }
      cache.set(it.id, raw);
      const r = await processDocument(wdeps, it.id, it.recovering);
      out.processed.push({ id: it.id, ...r });
      if (r.outcome === "aprobado" || r.outcome === "recuperado") approved.push(it.id);
    } catch (e) {
      out.errors.push({ id: it.id, step: "process", error: errText(e) });
      out.processed.push({ id: it.id, outcome: "error" });
      // Libera la serie (un comprobante en vuelo por serie): conserva el
      // número si había uno incierto; la recuperación lo consulta antes.
      try {
        await deps.applyResult(it.id, {
          outcome: "retry",
          error_code: "worker_error",
          error_msg: errText(e),
          keep_number: true,
          next_attempt_at: new Date(deps.now().getTime() + 60_000).toISOString(),
        });
      } catch {
        // el lease de 3 minutos lo devuelve igual
      }
    }
  }

  // 6. PDF: los recién aprobados y los que quedaron sin PDF.
  let backlog: string[] = [];
  try {
    backlog = await deps.pdfBacklog(opts.pdfLimit ?? 10);
  } catch (e) {
    out.errors.push({ id: null, step: "pdf_backlog", error: errText(e) });
  }
  for (const id of [...new Set([...approved, ...backlog])]) {
    if (deps.deadline && deps.now().getTime() > deps.deadline) break;
    try {
      if (await storePdf(deps, id)) out.pdfs++;
    } catch (e) {
      out.errors.push({ id, step: "pdf", error: errText(e) });
    }
  }
  return out;
}
