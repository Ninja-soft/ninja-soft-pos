// =============================================================================
// Procesamiento de la cola fiscal (ADR-072). Sin dependencias de Supabase ni
// de red: la base (RPC) y ARCA (cliente SOAP) se inyectan, así los tests
// recorren cada caso con fixtures.
//
// Un comprobante:
//   1. Foto de la venta → importes (si no cierran: requiere acción).
//   2. Ticket de acceso (WSAA, cacheado 12 h).
//   3. Recuperación: si quedó un número asignado de un intento incierto, se
//      pregunta a ARCA (FECompUltimoAutorizado + FECompConsultar) si ya tiene
//      CAE antes de volver a mandar (nunca dos facturas por una venta).
//   4. Conciliación de numeración: FECompUltimoAutorizado → número siguiente
//      (se guarda ANTES de mandar).
//   5. FECAESolicitar → aprobado (CAE + QR) | rechazado (observaciones) |
//      reintentar con backoff | requiere acción.
//   Contingencia: si ARCA falla de forma CIERTA antes del CAE (WSAA, último
//   autorizado o error explícito de ARCA, sin un timeout del pedido de CAE en
//   el medio) y el negocio tiene CAEA vigente, se emite al instante con CAEA.
// =============================================================================
import {
  breakdownCloses,
  breakdownFromSale,
  conceptoFor,
  arDate,
  cotizDate,
  debitBreakdown,
  fceOpcionales,
  fceVtoPago,
  fmtCotiz,
  fxWithinTolerance,
  isFceFactura,
  isForeignCurrency,
  isFceTipo,
  isoToYmd,
  letterOfTipo,
  pickCbteDate,
  scaleBreakdown,
  serviceDates,
  toCurrencyBreakdown,
  ymdToIso,
  type Breakdown,
  type TaxLine,
} from "./comprobante.ts";
import { classifyWsfeErrors, joinMsgs, nextAttemptAt } from "./errors.ts";
import { fchHsGen } from "./caea.ts";
import { qrUrl } from "./qr.ts";
import { buildFECAESolicitar, redactXml, type CbteDetalle, type WsfeAuth } from "./wsfe.ts";
import type { WsfeClient } from "./client.ts";
import type { ArcaEnv } from "./config.ts";

// ---------------------------------------------------------------------------
// Foto (arca_snapshot)
// ---------------------------------------------------------------------------
export interface SnapshotDoc {
  id: string;
  tenant_id: string;
  /** PLT-53: null en una NC financiera sin factura asociada. */
  sale_id: string | null;
  /** FIS-012: "debit" = nota de débito asociada a la factura (assoc). */
  origin: "sale" | "return" | "void" | "financial_credit" | "debit";
  environment: ArcaEnv;
  cbte_letter: string | null;
  cbte_tipo: number | null;
  pto_vta: number | null;
  cbte_nro: number | null;
  cbte_fch: string | null;
  imp_total: number | string | null;
  doc_tipo: number | null;
  doc_nro: string | null;
  /** ADR-141: concepto elegido para el comprobante (null = según la venta). */
  concepto?: number | null;
  status: string;
  attempts: number;
  emission_type?: "CAE" | "CAEA";
  inform_attempts?: number;
  cae?: string | null;
  approved_at?: string | null;
  /** FIS-012: alta del comprobante (fecha de la nota de débito). */
  created_at?: string | null;
  /** FIS-015: FCE MiPyME (201 a 213), decidida al alta (trigger fiscal_documents_fce). */
  fce?: boolean | null;
  fce_cbu?: string | null;
  fce_alias?: string | null;
  fce_transfer?: string | null;
  fce_payment_days?: number | null;
  fce_anulacion?: boolean | null;
  /**
   * FIS-013: moneda del comprobante (código de ARCA, FEParamGetTiposMonedas),
   * la cotización cargada en la venta y si se cancela en esa moneda. null =
   * pesos. Copiada al alta (trigger fiscal_documents_moneda).
   */
  mon_id?: string | null;
  mon_fx?: number | string | null;
  mon_cancela?: boolean | null;
}

export interface Receptor {
  iva_condition?: string | null;
  arca_condition_id?: number | null;
  arca_doc_type?: number | null;
  doc_number?: string | null;
  name?: string | null;
}

export interface Snapshot {
  document: SnapshotDoc;
  sale: {
    /** PLT-53: null en una NC financiera sin factura asociada. */
    id: string | null;
    /** En una NC financiera, la fecha de la nota (no la de la factura). */
    created_at: string;
    /** FIS-001: momento real de la venta offline (created_at = sincronización). */
    offline_sold_at?: string | null;
    total: number | string;
    net_taxed?: number | string | null;
    iva_total?: number | string | null;
    cbte_letter?: string | null;
    receptor?: Receptor | null;
    /** ADR-116: período del servicio y vencimiento del pago (AAAA-MM-DD). */
    service_from?: string | null;
    service_to?: string | null;
    payment_due?: string | null;
  };
  tax_lines: TaxLine[];
  has_services: boolean;
  has_goods: boolean;
  return_total: number | string | null;
  credited_total: number | string | null;
  /**
   * FIS-070: totales de las devoluciones anteriores de la venta (orden
   * created_at, id), para repartir la NC sobre lo que queda de la factura.
   * En una NC de anulación, todas. undefined = base sin la clave (como []).
   */
  prior_credits?: (number | string)[] | null;
  assoc: { cbte_tipo: number; pto_vta: number; cbte_nro: number; cbte_fch: string | null; imp_total: number | string | null } | null;
  emitter: { cuit: string | null; iva_condition: string | null };
  last_fch: string | null;
  /**
   * FIS-008: el número que guarda el comprobante (intento incierto) ya está
   * aprobado en otro de la serie. undefined = base sin la clave (como false).
   */
  nro_taken?: boolean;
  settings: {
    max_attempts?: number;
    auth_mode?: string;
    caea_enabled?: boolean;
    caea_pto_vta?: number | null;
    caea_timeout_seconds?: number;
  } | null;
}

export interface Plan {
  concepto: 1 | 2 | 3;
  docTipo: number;
  docNro: string;
  condIva: number;
  breakdown: Breakdown;
  saleYmd: string;
  /**
   * FIS-013: comprobante en moneda extranjera. El desglose ya está en esa
   * moneda (convertido con la cotización cargada); pesosTotal es el total en
   * pesos, que sigue siendo el imp_total del comprobante en la base.
   */
  moneda?: { monId: string; fx: number; cancela: boolean; pesosTotal: number };
}

/** Importes y receptor del comprobante, o el código de lo que falta. */
export function planDocument(s: Snapshot): { ok: true; plan: Plan } | { ok: false; code: string } {
  const doc = s.document;
  const letter = letterOfTipo(doc.cbte_tipo ?? 0);
  if (!letter || doc.pto_vta == null) return { ok: false, code: "sin_punto_de_venta" };
  if (letter === "E") return { ok: false, code: "exportacion_no_soportada" };
  const full = breakdownFromSale(letter, s.sale, s.tax_lines ?? []);
  let b = full;
  if (doc.origin === "return") {
    b = scaleBreakdown(full, Number(s.return_total ?? doc.imp_total ?? 0), s.prior_credits ?? []);
  } else if (doc.origin === "financial_credit") {
    // PLT-53: la foto ya trae el importe de la NC como total y su desglose
    // prorrateado (financial_credit_notes.tax_lines); el escalado no cambia
    // nada salvo que el desglose no cierre.
    b = scaleBreakdown(full, Number(doc.imp_total ?? s.sale.total));
  } else if (doc.origin === "void") {
    const left = Math.round((Number(s.sale.total) - Number(s.credited_total ?? 0)) * 100) / 100;
    if (left <= 0) return { ok: false, code: "nada_para_acreditar" };
    b = scaleBreakdown(full, left, s.prior_credits ?? []);
  } else if (doc.origin === "debit") {
    // FIS-012: el importe de la ND (imp_total) con la proporción de alícuotas
    // de la factura asociada (la foto trae la venta y su desglose enteros).
    // Siempre con CbtesAsoc: sin factura asociada no sale.
    if (!s.assoc) return { ok: false, code: "nota_debito_sin_factura" };
    b = debitBreakdown(full, Number(doc.imp_total ?? 0));
    if (b.ImpTotal <= 0) return { ok: false, code: "nota_debito_sin_importe" };
  }
  if (b.ImpTotal <= 0) return { ok: false, code: "nada_para_acreditar" };
  if (!breakdownCloses(b)) return { ok: false, code: "importes_no_cierran" };
  // FIS-013: en moneda extranjera los importes van en esa moneda, convertidos
  // con la cotización cargada en la venta (la de la lista, ADR-058).
  let moneda: Plan["moneda"];
  if (isForeignCurrency(doc)) {
    const fx = Number(doc.mon_fx);
    if (!(fx > 0)) return { ok: false, code: "moneda_sin_cotizacion" };
    const pesosTotal = b.ImpTotal;
    b = toCurrencyBreakdown(b, fx);
    if (b.ImpTotal <= 0) return { ok: false, code: "nada_para_acreditar" };
    if (!breakdownCloses(b)) return { ok: false, code: "importes_no_cierran" };
    moneda = { monId: String(doc.mon_id).trim().toUpperCase(), fx, cancela: Boolean(doc.mon_cancela), pesosTotal };
  }
  const r = s.sale.receptor ?? {};
  const docTipo = Number(r.arca_doc_type ?? 99) || 99;
  const docNro = docTipo === 99 ? "0" : String(r.doc_number ?? "0").replace(/\D/g, "") || "0";
  if ((letter === "A" || letter === "M") && docTipo !== 80) return { ok: false, code: "receptor_sin_cuit" };
  // FIS-015: la FCE va siempre a una CUIT; la factura lleva el CBU del emisor
  // y la NC/ND, su FCE asociada.
  if (isFce(doc)) {
    if (docTipo !== 80) return { ok: false, code: "fce_receptor_sin_cuit" };
    if (isFceFactura(doc.cbte_tipo) && !/^\d{22}$/.test(doc.fce_cbu ?? "")) return { ok: false, code: "fce_sin_cbu" };
    if (!isFceFactura(doc.cbte_tipo) && !s.assoc) return { ok: false, code: "fce_sin_factura_asociada" };
  }
  return {
    ok: true,
    plan: {
      concepto:
        doc.concepto === 1 || doc.concepto === 2 || doc.concepto === 3
          ? doc.concepto
          : conceptoFor(s.has_goods || !s.has_services, s.has_services),
      docTipo,
      docNro,
      condIva: Number(r.arca_condition_id ?? 5) || 5,
      breakdown: b,
      // FIS-001: una venta offline se factura con la fecha en que se hizo, no
      // con la de la sincronización. Las NC (devolución / anulación) siguen
      // como antes. pickCbteDate la acota después a la ventana de ARCA.
      // FIS-012: la nota de débito lleva la fecha en que se hizo, no la de la
      // factura (pickCbteDate la deja igual o después de la factura).
      saleYmd: arDate(
        (doc.origin === "debit" ? doc.created_at : null) ??
          (doc.origin === "sale" ? s.sale.offline_sold_at : null) ??
          s.sale.created_at,
      ),
      ...(moneda ? { moneda } : {}),
    },
  };
}

/** FIS-015: el comprobante es FCE MiPyME (marca y tipo 201 a 213). */
export function isFce(doc: Pick<SnapshotDoc, "fce" | "cbte_tipo">): boolean {
  return Boolean(doc.fce) && isFceTipo(doc.cbte_tipo);
}

/**
 * FIS-001: evento 'fecha_ajustada' cuando la fecha del comprobante no es la de
 * la venta (venta offline más vieja que la ventana de ARCA, último autorizado
 * posterior o fecha futura). null si no se movió.
 */
export function dateAdjustment(
  saleYmd: string,
  fch: string,
  today: string,
  lastAuthorized: string | null,
  concepto: number,
): { action: "fecha_ajustada"; error_code: string; error_msg: string } | null {
  if (fch === saleYmd) return null;
  const windowed = pickCbteDate(saleYmd, today, null, concepto);
  const code = fch !== windowed ? "ultimo_autorizado" : saleYmd > today ? "fecha_futura" : "ventana_arca";
  const why =
    code === "ventana_arca"
      ? `ARCA acepta hasta ${concepto === 1 ? 5 : 10} días atrás`
      : code === "ultimo_autorizado"
        ? `no puede ser anterior al último comprobante autorizado${lastAuthorized ? ` (${ymdToIso(lastAuthorized)})` : ""}`
        : "la venta tiene fecha futura";
  return {
    action: "fecha_ajustada",
    error_code: code,
    error_msg: `Venta del ${ymdToIso(saleYmd)}; comprobante con fecha ${ymdToIso(fch)}: ${why}.`,
  };
}

/**
 * monCotiz (FIS-013): cotización de ARCA (FEParamGetCotizacion) para un
 * comprobante en moneda extranjera; sin ella, la cargada en la venta.
 */
export function detalleFor(s: Snapshot, p: Plan, nro: number, fch: string, cuitEmisor: string | null, monCotiz?: number): CbteDetalle {
  const serv = p.concepto !== 1;
  // ADR-116: período y vencimiento de la venta (antes iba siempre fch).
  // FIS-001: si la fecha del comprobante no es la de la venta (acotada a la
  // ventana de ARCA o al último autorizado), el período no empieza después.
  const sd = serv ? serviceDates(s.sale, fch, fch !== p.saleYmd) : null;
  // FIS-015: la factura FCE informa siempre el vencimiento del pago; la NC/ND
  // FCE, nunca (lo resuelve detalleXml con Fce).
  const fce = isFce(s.document) ? (isFceFactura(s.document.cbte_tipo) ? "factura" : "nota") : undefined;
  const vto =
    fce === "factura"
      ? fceVtoPago(s.sale.payment_due, fch, s.document.fce_payment_days)
      : fce === "nota"
        ? null
        : sd
          ? sd.vto
          : null;
  const opcionales = fce ? fceOpcionales(s.document) : [];
  return {
    ...p.breakdown,
    Concepto: p.concepto,
    DocTipo: p.docTipo,
    DocNro: p.docNro,
    CbteDesde: nro,
    CbteHasta: nro,
    CbteFch: fch,
    FchServDesde: sd ? sd.desde : null,
    FchServHasta: sd ? sd.hasta : null,
    FchVtoPago: vto,
    MonId: p.moneda ? p.moneda.monId : "PES",
    MonCotiz: p.moneda ? (monCotiz ?? p.moneda.fx) : 1,
    ...(p.moneda ? { CanMisMonExt: p.moneda.cancela ? ("S" as const) : ("N" as const) } : {}),
    CondicionIVAReceptorId: p.condIva,
    CbtesAsoc: s.assoc
      ? [{
          Tipo: s.assoc.cbte_tipo,
          PtoVta: s.assoc.pto_vta,
          Nro: s.assoc.cbte_nro,
          Cuit: cuitEmisor,
          CbteFch: isoToYmd(s.assoc.cbte_fch),
        }]
      : undefined,
    // PLT-53: una NC financiera sin factura asociada informa el período (del
    // primer día del mes del comprobante a su fecha). A validar en
    // homologación (PLT-54).
    PeriodoAsoc: !s.assoc && s.document.origin === "financial_credit" ? periodoAsocFor(fch) : undefined,
    ...(fce ? { Fce: fce, Opcionales: opcionales } : {}),
  };
}

/** Período de una NC sin comprobante asociado: el mes del comprobante hasta su fecha. */
export function periodoAsocFor(fch: string): { FchDesde: string; FchHasta: string } {
  return { FchDesde: `${fch.slice(0, 6)}01`, FchHasta: fch };
}

// ---------------------------------------------------------------------------
// Dependencias
// ---------------------------------------------------------------------------
export type AuthOutcome =
  | { ok: true; auth: WsfeAuth }
  | { ok: false; kind: "transient" | "action"; code: string; message: string };

export interface CaeaIssued {
  caea: string;
  caea_id: string;
  pto_vta: number;
  cbte_nro: number;
  cbte_fch: string; // AAAA-MM-DD
  fch_vig_hasta: string;
}

export interface WorkerDb {
  snapshot(id: string): Promise<Snapshot | null>;
  markSending(id: string, p: Record<string, unknown>): Promise<void>;
  applyResult(id: string, p: Record<string, unknown>): Promise<void>;
  caeaIssue(id: string, p: Record<string, unknown>): Promise<CaeaIssued | null>;
  setQr(id: string, url: string): Promise<void>;
  informResult(id: string, p: Record<string, unknown>): Promise<void>;
  /** Evento informativo en fiscal_document_events (arca_log_event, FIS-001). */
  logEvent(id: string, p: Record<string, unknown>): Promise<void>;
}

export interface WorkerDeps {
  now(): Date;
  db: WorkerDb;
  auth(env: ArcaEnv): Promise<AuthOutcome>;
  wsfe(env: ArcaEnv, opts?: { queryTimeoutMs?: number }): WsfeClient;
  /** CUIT que factura en ese ambiente (para el QR cuando ARCA no responde). */
  cuitFor(env: ArcaEnv, snap: Snapshot): string | null;
  /**
   * FIS-003: después de que arca_apply_result aprueba con CAE (también una
   * recuperación) y, desde FIS-071, después de emitir con CAEA. El Edge encola
   * el reenvío del comprobante (caeEmail.ts). Un error acá nunca afecta la factura.
   */
  afterApproved?(id: string, snap: Snapshot): Promise<unknown>;
}

export type DocOutcome =
  | "aprobado"
  | "recuperado"
  | "caea"
  | "rechazado"
  | "reintentar"
  | "requiere_accion"
  | "missing";

// ---------------------------------------------------------------------------
// Un comprobante
// ---------------------------------------------------------------------------
export async function processDocument(deps: WorkerDeps, id: string, recovering = false): Promise<{ outcome: DocOutcome; detail?: string }> {
  const snap = await deps.db.snapshot(id);
  if (!snap) return { outcome: "missing" };
  const doc = snap.document;
  const env = doc.environment;
  const now = deps.now();
  const set = snap.settings ?? {};
  const pv = doc.pto_vta as number;
  const tipo = doc.cbte_tipo as number;
  // FIS-008: si el número que guarda ya lo aprobó otro de la serie, no es suyo:
  // el CAE de este comprobante no salió (cierto), no se guarda ese número y
  // vuelve a poder salir por CAEA.
  const uncertain = (recovering || doc.cbte_nro != null) && !snap.nro_taken;

  const result = async (outcome: "reintentar" | "requiere_accion" | "rechazado", code: string, msg: string, extra: Record<string, unknown> = {}) => {
    await deps.db.applyResult(id, {
      outcome,
      error_code: code,
      error_msg: msg,
      next_attempt_at: outcome === "reintentar" ? nextAttemptAt(doc.attempts, now).toISOString() : undefined,
      ...extra,
    });
    return { outcome, detail: code } as { outcome: DocOutcome; detail: string };
  };

  const planned = planDocument(snap);
  if (!planned.ok) return await result("requiere_accion", planned.code, planned.code, { keep_number: uncertain });
  const plan = planned.plan;

  // FIS-003: reenvío del comprobante con CAE (la base decide si corresponde).
  // FIS-071: también con CAEA; el Edge sólo encola (el envío va en el barrido).
  const notifyApproved = async () => {
    if (deps.afterApproved && doc.origin === "sale") {
      try {
        await deps.afterApproved(id, snap);
      } catch {
        // informativo: se ignora
      }
    }
  };

  const approve = async (
    a: { nro: number; fch: string; cae: string; caeVto: string; cuit: string; ctz?: number | null },
    extra: Record<string, unknown>,
    outcome: DocOutcome,
  ) => {
    const url = qrUrl({
      fecha: a.fch,
      cuit: a.cuit,
      ptoVta: pv,
      tipoCmp: tipo,
      nroCmp: a.nro,
      importe: plan.breakdown.ImpTotal,
      // FIS-013: el QR lleva la moneda y la cotización del comprobante.
      ...(plan.moneda ? { moneda: plan.moneda.monId, ctz: a.ctz ?? plan.moneda.fx } : {}),
      tipoDocRec: plan.docTipo,
      nroDocRec: plan.docNro,
      tipoCodAut: "E",
      codAut: a.cae,
    });
    await deps.db.applyResult(id, {
      outcome: "aprobado",
      cbte_nro: a.nro,
      cbte_fch: ymdToIso(a.fch),
      cae: a.cae,
      cae_vto: ymdToIso(a.caeVto),
      qr_url: url,
      ...extra,
    });
    await notifyApproved();
    return { outcome };
  };

  // Contingencia: sólo si el CAE seguro no salió.
  const tryCaea = async (code: string, msg: string, cuit: string | null): Promise<boolean> => {
    // FIS-015: la FCE no sale por CAEA (sin validar en homologación): reintenta por CAE.
    // FIS-013: tampoco en moneda extranjera (la cotización sale de ARCA).
    if (uncertain || !set.caea_enabled || isFce(doc) || plan.moneda) return false;
    const issued = await deps.db.caeaIssue(id, {
      concepto: plan.concepto,
      doc_tipo: plan.docTipo,
      doc_nro: plan.docNro,
      imp_total: plan.breakdown.ImpTotal,
      error_code: code,
      error_msg: msg,
    });
    if (!issued) return false;
    const c = cuit ?? deps.cuitFor(env, snap);
    if (c) {
      await deps.db.setQr(
        id,
        qrUrl({
          fecha: issued.cbte_fch,
          cuit: c,
          ptoVta: issued.pto_vta,
          tipoCmp: tipo,
          nroCmp: issued.cbte_nro,
          importe: plan.breakdown.ImpTotal,
          tipoDocRec: plan.docTipo,
          nroDocRec: plan.docNro,
          tipoCodAut: "A",
          codAut: issued.caea,
        }),
      );
    }
    // FIS-071: el comprobante de contingencia también reenvía (después del QR).
    await notifyApproved();
    return true;
  };

  // 2. Acceso
  const a = await deps.auth(env);
  if (!a.ok) {
    if (a.kind === "transient") {
      if (await tryCaea(a.code, a.message, null)) return { outcome: "caea", detail: a.code };
      return await result("reintentar", a.code, a.message, { keep_number: uncertain });
    }
    return await result("requiere_accion", a.code, a.message, { keep_number: uncertain });
  }
  const auth = a.auth;
  const ws = deps.wsfe(env, set.caea_enabled ? { queryTimeoutMs: (set.caea_timeout_seconds ?? 10) * 1000 } : undefined);

  // 3. Recuperación de un intento incierto. FIS-008: si otro comprobante de la
  // serie ya quedó aprobado con ese número, ARCA no se lo autorizó a éste (no
  // da un número dos veces): no se adopta el CAE ajeno, se pide uno nuevo.
  if (doc.cbte_nro != null && !snap.nro_taken) {
    const u = await ws.ultimo(auth, pv, tipo);
    if (u.transport || !u.parsed) {
      return await result("reintentar", "sin_respuesta", `ARCA no respondió (${u.error ?? "sin datos"})`, { keep_number: true });
    }
    const uk = classifyWsfeErrors(u.parsed.errors);
    if (uk === "transient") return await result("reintentar", u.parsed.errors[0]?.code ?? "500", joinMsgs(u.parsed.errors), { keep_number: true });
    if (uk === "action") return await result("requiere_accion", u.parsed.errors[0]?.code ?? "600", joinMsgs(u.parsed.errors), { keep_number: true });
    if ((u.parsed.nro ?? 0) >= doc.cbte_nro) {
      const c = await ws.consultar(auth, pv, tipo, doc.cbte_nro);
      if (c.transport || !c.parsed) {
        return await result("reintentar", "sin_respuesta", "ARCA no respondió la consulta del comprobante", { keep_number: true });
      }
      const sameTotal = Math.abs(Number(c.parsed.impTotal ?? -1) - plan.breakdown.ImpTotal) < 0.005;
      const sameDoc = String(c.parsed.docNro ?? "").replace(/\D/g, "") === plan.docNro.replace(/\D/g, "") || plan.docTipo === 99;
      if (c.parsed.found && c.parsed.cae && c.parsed.resultado === "A" && sameTotal && sameDoc) {
        return await approve(
          { nro: doc.cbte_nro, fch: c.parsed.cbteFch ?? isoToYmd(doc.cbte_fch) ?? arDate(now), cae: c.parsed.cae, caeVto: c.parsed.caeVto ?? "", cuit: auth.cuit, ctz: c.parsed.monCotiz },
          { action: "FECompConsultar", response_xml: c.responseXml },
          "recuperado",
        );
      }
      // El número lo usó otro comprobante: se pide uno nuevo.
    }
  }

  // 4. Último autorizado
  const u = await ws.ultimo(auth, pv, tipo);
  if (u.transport || !u.parsed) {
    if (!uncertain && (await tryCaea("sin_respuesta", `ARCA no respondió (${u.error ?? "sin datos"})`, auth.cuit))) {
      return { outcome: "caea", detail: "sin_respuesta" };
    }
    return await result("reintentar", "sin_respuesta", `ARCA no respondió (${u.error ?? "sin datos"})`);
  }
  const uk = classifyWsfeErrors(u.parsed.errors);
  if (uk === "transient") {
    const code = u.parsed.errors[0]?.code ?? "500";
    if (await tryCaea(code, joinMsgs(u.parsed.errors), auth.cuit)) return { outcome: "caea", detail: code };
    return await result("reintentar", code, joinMsgs(u.parsed.errors));
  }
  if (uk) return await result("requiere_accion", u.parsed.errors[0]?.code ?? "600", joinMsgs(u.parsed.errors));
  const nro = (u.parsed.nro ?? 0) + 1;
  // Cota inferior: último de la serie (aprobado o con número esperando
  // resultado, arca_snapshot) y, en una NC, la fecha del comprobante asociado
  // (FIS-001): la NC nunca puede ser anterior a la factura que acredita.
  const assocFch = snap.assoc ? isoToYmd(snap.assoc.cbte_fch) : null;
  const seriesFch = isoToYmd(snap.last_fch);
  const lastFch = seriesFch && assocFch ? (seriesFch > assocFch ? seriesFch : assocFch) : (seriesFch ?? assocFch);
  const fch = pickCbteDate(plan.saleYmd, arDate(now), lastFch, plan.concepto);

  // FIS-013: cotización de ARCA del día hábil anterior (manual WSFEv1 v4.0,
  // 10038). Si se aleja más del 10 % de la cargada en la venta, no sale.
  let monCotiz: number | undefined;
  if (plan.moneda) {
    const m = plan.moneda;
    const fchCotiz = cotizDate(fch, arDate(now));
    const q = await ws.cotizacion(auth, m.monId, fchCotiz);
    if (q.transport || !q.parsed) {
      return await result("reintentar", "sin_respuesta", `ARCA no respondió la cotización (${q.error ?? "sin datos"})`);
    }
    if (q.parsed.monCotiz == null) {
      if (q.parsed.errors.length > 0 && classifyWsfeErrors(q.parsed.errors) === "transient") {
        return await result("reintentar", q.parsed.errors[0]?.code ?? "500", joinMsgs(q.parsed.errors));
      }
      const why = q.parsed.errors.length > 0 ? joinMsgs(q.parsed.errors) : `ARCA no informó la cotización de ${m.monId} del ${ymdToIso(fchCotiz)}`;
      return await result("requiere_accion", "cotizacion_no_disponible", why);
    }
    const arca = q.parsed.monCotiz;
    const on = ymdToIso(q.parsed.fchCotiz ?? fchCotiz);
    if (!fxWithinTolerance(m.fx, arca)) {
      return await result(
        "requiere_accion",
        "cotizacion_fuera_de_rango",
        `Cotización de ARCA de ${m.monId} del ${on}: ${fmtCotiz(arca)}; la venta cargó ${fmtCotiz(m.fx)} (más del 10 % de diferencia).`,
      );
    }
    monCotiz = arca;
    try {
      await deps.db.logEvent(id, {
        action: "cotizacion_arca",
        error_code: m.monId,
        error_msg: `Cotización de ARCA de ${m.monId} del ${on}: ${fmtCotiz(arca)} (cargada en la venta: ${fmtCotiz(m.fx)}).`,
      });
    } catch {
      // informativo: se ignora
    }
  }
  const det = detalleFor(snap, plan, nro, fch, auth.cuit, monCotiz);

  // 5. Pedido de CAE (número guardado antes)
  const requestPreview = redactXml(buildFECAESolicitar(auth, pv, tipo, det));
  await deps.db.markSending(id, {
    cbte_nro: nro,
    cbte_fch: ymdToIso(fch),
    concepto: plan.concepto,
    doc_tipo: plan.docTipo,
    doc_nro: plan.docNro,
    // FIS-013: imp_total sigue en pesos (Libro IVA, reportes); el XML, en la moneda.
    imp_total: plan.moneda ? plan.moneda.pesosTotal : plan.breakdown.ImpTotal,
    request_xml: requestPreview,
  });
  const r = await ws.solicitar(auth, pv, tipo, det);
  const io = { request_xml: r.requestXml, response_xml: r.responseXml, duration_ms: r.ms };
  if (r.transport || !r.parsed) {
    // Incierto: el pedido salió. Se guarda el número y se recupera después.
    return await result("reintentar", "sin_respuesta", `ARCA no respondió el pedido de CAE (${r.error ?? "sin datos"})`, {
      keep_number: true,
      ...io,
    });
  }
  const p = r.parsed;
  const extra = { observations: p.observaciones, events: p.events, ...io };
  if (p.resultado === "A" && p.cae) {
    const used = p.cbteFch ?? fch;
    const out = await approve({ nro, fch: used, cae: p.cae, caeVto: p.caeVto ?? "", cuit: auth.cuit, ctz: monCotiz }, extra, "aprobado");
    // FIS-001: la fecha se movió (p. ej. venta offline fuera de la ventana de
    // ARCA): salió igual con la fecha permitida y queda el evento con la fecha
    // aprobada. Sólo por CAE: por CAEA la fecha es la de emisión
    // (arca_caea_issue). Un error del evento nunca afecta la factura.
    const adjusted = doc.origin === "sale" ? dateAdjustment(plan.saleYmd, used, arDate(now), lastFch, plan.concepto) : null;
    if (adjusted) {
      try {
        await deps.db.logEvent(id, adjusted);
      } catch {
        // informativo: se ignora
      }
    }
    return out;
  }
  const kind = classifyWsfeErrors(p.errors);
  if (kind === "numbering") {
    return await result("reintentar", "10016", joinMsgs(p.errors), {
      ...extra,
      next_attempt_at: new Date(now.getTime() + 10_000).toISOString(),
    });
  }
  if (kind === "transient") {
    const code = p.errors[0]?.code ?? "500";
    // ARCA respondió con un error explícito: el CAE no salió (cierto).
    if (await tryCaea(code, joinMsgs(p.errors), auth.cuit)) return { outcome: "caea", detail: code };
    return await result("reintentar", code, joinMsgs(p.errors), extra);
  }
  if (kind === "action") return await result("requiere_accion", p.errors[0]?.code ?? "600", joinMsgs(p.errors), extra);
  if (p.resultado === "R" || kind === "rejected") {
    const list = [...p.errors, ...p.observaciones];
    return await result("rechazado", list[0]?.code ?? "rechazado", joinMsgs(list), extra);
  }
  return await result("reintentar", "respuesta_incompleta", "ARCA respondió sin resultado", { keep_number: true, ...extra });
}

// ---------------------------------------------------------------------------
// Informe de un comprobante emitido con CAEA
// ---------------------------------------------------------------------------
export async function informCaeaDocument(deps: WorkerDeps, id: string): Promise<{ outcome: "informado" | "rechazado" | "reintentar" | "missing" }> {
  const snap = await deps.db.snapshot(id);
  if (!snap || snap.document.emission_type !== "CAEA" || !snap.document.cae || !snap.document.cbte_nro) {
    return { outcome: "missing" };
  }
  const doc = snap.document;
  const nroCaea = doc.cbte_nro as number;
  const caea = doc.cae as string;
  const now = deps.now();
  const retry = async (code: string, msg: string, extra: Record<string, unknown> = {}) => {
    await deps.db.informResult(id, {
      outcome: "reintentar",
      error_code: code,
      error_msg: msg,
      next_attempt_at: nextAttemptAt((doc.inform_attempts ?? 0) + 1, now).toISOString(),
      ...extra,
    });
    return { outcome: "reintentar" as const };
  };
  const planned = planDocument(snap);
  if (!planned.ok) {
    await deps.db.informResult(id, { outcome: "rechazado", error_code: planned.code, error_msg: planned.code });
    return { outcome: "rechazado" };
  }
  const a = await deps.auth(doc.environment);
  if (!a.ok) return await retry(a.code, a.message);
  const fch = isoToYmd(doc.cbte_fch) ?? arDate(now);
  const det: CbteDetalle = {
    ...detalleFor(snap, planned.plan, nroCaea, fch, a.auth.cuit),
    CAEA: caea,
    CbteFchHsGen: fchHsGen(new Date(doc.approved_at ?? now.toISOString())),
  };
  const ws = deps.wsfe(doc.environment);
  const r = await ws.caeaInformar(a.auth, doc.pto_vta as number, doc.cbte_tipo as number, det);
  const io = { request_xml: r.requestXml, response_xml: r.responseXml, duration_ms: r.ms };
  if (r.transport || !r.parsed) return await retry("sin_respuesta", `ARCA no respondió (${r.error ?? "sin datos"})`, io);
  const p = r.parsed;
  if (p.resultado === "A") {
    await deps.db.informResult(id, { outcome: "informado", observations: p.observaciones, ...io });
    return { outcome: "informado" };
  }
  const kind = classifyWsfeErrors(p.errors);
  if (kind === "transient" || kind === "action") return await retry(p.errors[0]?.code ?? "500", joinMsgs(p.errors), io);
  const list = [...p.errors, ...p.observaciones];
  await deps.db.informResult(id, {
    outcome: "rechazado",
    error_code: list[0]?.code ?? "rechazado",
    error_msg: joinMsgs(list),
    observations: p.observaciones,
    ...io,
  });
  return { outcome: "rechazado" };
}

/** Tipos de comprobante que puede emitir un negocio según su condición. */
export function tiposForEmitter(cond: string | null | undefined): number[] {
  // FIS-012: también las notas de débito (2, 7, 12).
  return !cond || cond === "responsable_inscripto" ? [1, 2, 3, 6, 7, 8] : [11, 12, 13];
}
