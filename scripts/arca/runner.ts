// =============================================================================
// Runner de N comprobantes consecutivos en HOMOLOGACIÓN de ARCA (FIS-006 ·
// ADR-241). Criterio de cierre de F3: "100 comprobantes consecutivos en
// homologación sin error de integración".
//
// Va directo contra ARCA con el cliente de la Edge (_shared/arca/client.ts):
// no usa la Edge ni la base, así que no deja fiscal_documents en ningún
// tenant. Reusa las guardas del grabador (FIS-004, scripts/arca/recorder.ts):
// endpoints fijos de homologación y assertHomologacion() antes de cada
// llamada.
//
// Por comprobante: FECompUltimoAutorizado → FECAESolicitar (último + 1) →
// FECompConsultar, y compara número, CAE, importe total, fecha y documento.
// Errores transitorios y 10016 se reintentan y reconcilian (con
// FECompConsultar del número pedido, para no duplicar); cualquier rechazo,
// error de configuración o diferencia corta la corrida y la explica.
//
// La red, la firma del TRA, el cache de tickets, el reloj y la espera se
// inyectan: el CLI (scripts/arca-homo-runner.mjs) pone los reales y los tests
// el ARCA falso (tests/fixtures/arca/fakeArca.ts).
// =============================================================================
import { createWsfeClient, loginCms, type FetchLike, type SoapCall } from "../../supabase/functions/_shared/arca/client.ts";
import {
  CBTE_LABEL,
  arDate,
  breakdownCloses,
  breakdownFromSale,
  cbteTipoFor,
  pickCbteDate,
  scaleBreakdown,
  serviceDates,
  type Breakdown,
  type Letter,
  type TaxLine,
} from "../../supabase/functions/_shared/arca/comprobante.ts";
import { HUMAN_ERRORS, classifyWsfeErrors } from "../../supabase/functions/_shared/arca/errors.ts";
import { classifyWsaaFault, ticketUsable, type AccessTicket } from "../../supabase/functions/_shared/arca/wsaa.ts";
import type { ArcaMsg, CbteDetalle, WsfeAuth } from "../../supabase/functions/_shared/arca/wsfe.ts";
import { HOMO_ENDPOINTS, assertHomologacion, type TicketCache } from "./recorder.ts";

// ---------------------------------------------------------------------------
// Mezcla de casos
// ---------------------------------------------------------------------------
export type Emisor = "ri" | "monotributo";

export type CaseKind =
  | "cf" // Factura B (C si monotributo) a consumidor final
  | "cf_identificado" // B (o C) identificada por encima del tope de consumidor final
  | "a_ri" // Factura A a un responsable inscripto con 21 % y 10,5 %
  | "exento_no_gravado" // B con gravado, exento y no gravado
  | "percepcion_iibb" // A con percepción de IIBB en Tributos
  | "internos" // B con impuestos internos en Tributos
  | "servicios" // concepto 2, con fechas de servicio y vencimiento
  | "nc_parcial" // NC por una parte de una factura previa del lote
  | "nc_total"; // NC por el total de una factura previa del lote

export const KINDS_BY_EMISOR: Record<Emisor, CaseKind[]> = {
  ri: ["cf", "cf_identificado", "a_ri", "exento_no_gravado", "percepcion_iibb", "internos", "servicios", "nc_parcial", "nc_total"],
  monotributo: ["cf", "cf_identificado", "servicios", "nc_parcial", "nc_total"],
};

const isNc = (k: CaseKind) => k === "nc_parcial" || k === "nc_total";

/** PRNG determinístico (mulberry32): la misma semilla da la misma corrida. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PlanItem {
  idx: number;
  kind: CaseKind;
  letter: Letter;
  /** Factura del lote que acredita (sólo NC). */
  asocIdx?: number;
  /** Fracción del total que acredita (sólo NC parcial). */
  fraction?: number;
  /** Importes en centavos sorteados con la semilla. */
  amounts: number[];
}

export interface PlanOpts {
  count: number;
  seed: number;
  emisor: Emisor;
  /** Subconjunto de casos; vacío o null = todos los del emisor. */
  mix?: CaseKind[] | null;
}

/**
 * Plan determinístico. Los primeros casos recorren toda la mezcla (facturas
 * antes que notas de crédito) para que una corrida corta igual cubra todo;
 * el resto se sortea. Una NC sin factura previa disponible pasa a ser una
 * factura a consumidor final; cada factura se acredita a lo sumo una vez.
 */
export function buildPlan(o: PlanOpts): PlanItem[] {
  const allowed = KINDS_BY_EMISOR[o.emisor];
  const kinds = o.mix && o.mix.length ? o.mix : allowed;
  for (const k of kinds) if (!allowed.includes(k)) throw new Error(`El caso ${k} no aplica a un emisor ${o.emisor}`);
  const rnd = prng(o.seed);
  const facturas = kinds.filter((k) => !isNc(k));
  const ncs = kinds.filter(isNc);
  const order = [...facturas, ...ncs];
  const credited = new Set<number>();
  const plan: PlanItem[] = [];
  const letterFor = (k: CaseKind): Letter => (o.emisor === "monotributo" ? "C" : k === "a_ri" || k === "percepcion_iibb" ? "A" : "B");
  const amounts = () => Array.from({ length: 3 }, () => 1_000 + Math.floor(rnd() * 499_000)); // $10 a $5.000
  for (let i = 0; i < o.count; i++) {
    let kind = i < order.length ? (order[i] as CaseKind) : (kinds[Math.floor(rnd() * kinds.length)] as CaseKind);
    const item: PlanItem = { idx: i, kind, letter: letterFor(kind), amounts: amounts() };
    if (isNc(kind)) {
      const candidates = plan.filter((p) => !isNc(p.kind) && !credited.has(p.idx));
      if (candidates.length === 0) {
        kind = facturas.includes("cf") || facturas.length === 0 ? "cf" : (facturas[0] as CaseKind);
        item.kind = kind;
        item.letter = letterFor(kind);
      } else {
        const target = candidates[Math.floor(rnd() * candidates.length)] as PlanItem;
        credited.add(target.idx);
        item.asocIdx = target.idx;
        item.letter = target.letter;
        if (kind === "nc_parcial") item.fraction = 0.2 + Math.round(rnd() * 60) / 100;
      }
    }
    plan.push(item);
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Armado del comprobante
// ---------------------------------------------------------------------------
const pesos = (c: number) => Math.round(c) / 100;
const cents = (v: number | string | null | undefined) => Math.round(Number(v ?? 0) * 100);

const iva = (rate: number, baseC: number, id: number): TaxLine => ({
  kind: "iva",
  tax: "iva",
  rate_code: String(rate),
  rate,
  base: pesos(baseC),
  amount: pesos(Math.round((baseC * rate) / 100)),
  arca_id: id,
});
const sinIva = (id: 1 | 2, baseC: number): TaxLine => ({ kind: "iva", tax: "iva", rate_code: null, rate: 0, base: pesos(baseC), amount: 0, arca_id: id });
const tributo = (kind: "perception" | "internos", tax: string, rate: number, baseC: number, name: string): TaxLine => ({
  kind,
  tax,
  rate_code: String(rate),
  rate,
  base: pesos(baseC),
  amount: pesos(Math.round((baseC * rate) / 100)),
  arca_id: null,
  name,
});
const sumLines = (lines: TaxLine[]) => lines.reduce((a, l) => a + cents(l.base) * (l.kind === "iva" ? 1 : 0) + cents(l.amount), 0);

export interface RunnerDoc {
  tipo: number;
  nro: string;
  cond: number;
}

export interface Built {
  tipo: number;
  concepto: 1 | 2;
  doc: RunnerDoc;
  breakdown: Breakdown;
  serv?: { desde: string; hasta: string; vto: string };
}

export interface BuildCtx {
  receptorCuitA: string;
  dni: string;
  cfThreshold: number;
}

/** Importes y documento de una factura del plan (las NC se arman sobre su factura). */
export function buildFactura(p: PlanItem, ctx: BuildCtx, fch: string): Built {
  const [x, y, z] = p.amounts as [number, number, number];
  const cf: RunnerDoc = { tipo: 99, nro: "0", cond: 5 };
  const tipo = cbteTipoFor(p.letter, "factura") as number;
  let lines: TaxLine[] = [];
  let doc = cf;
  let concepto: 1 | 2 = 1;
  let total: number;
  switch (p.kind) {
    case "cf_identificado": {
      // Por encima del tope de identificación (tax_parameters.cf_id_threshold).
      const base = Math.ceil((ctx.cfThreshold * 100) / 1.21) + x;
      lines = p.letter === "C" ? [] : [iva(21, base, 5)];
      total = p.letter === "C" ? ctx.cfThreshold * 100 + x : sumLines(lines);
      doc = { tipo: 96, nro: ctx.dni, cond: 5 };
      break;
    }
    case "a_ri":
      lines = [iva(21, x, 5), iva(10.5, y, 4)];
      doc = { tipo: 80, nro: ctx.receptorCuitA, cond: 1 };
      total = sumLines(lines);
      break;
    case "exento_no_gravado":
      lines = [iva(21, x, 5), sinIva(2, y), sinIva(1, z)];
      total = sumLines(lines);
      break;
    case "percepcion_iibb":
      lines = [iva(21, x, 5), tributo("perception", "iibb", 3, x, "Percepción IIBB")];
      doc = { tipo: 80, nro: ctx.receptorCuitA, cond: 1 };
      total = sumLines(lines);
      break;
    case "internos":
      lines = [iva(21, x, 5), tributo("internos", "internos", 8, x, "Impuestos internos")];
      total = sumLines(lines);
      break;
    case "servicios":
      concepto = 2;
      lines = p.letter === "C" ? [] : [iva(21, x, 5)];
      total = p.letter === "C" ? x : sumLines(lines);
      break;
    default:
      lines = p.letter === "C" ? [] : [iva(21, x, 5)];
      total = p.letter === "C" ? x : sumLines(lines);
  }
  const breakdown = breakdownFromSale(p.letter, { total: pesos(total) }, lines);
  const built: Built = { tipo, concepto, doc, breakdown };
  if (concepto === 2) built.serv = serviceDates({ service_from: `${fch.slice(0, 4)}-${fch.slice(4, 6)}-01` }, fch);
  return built;
}

export function detalle(b: Built, nro: number, fch: string, asoc?: CbteDetalle["CbtesAsoc"]): CbteDetalle {
  return {
    ...b.breakdown,
    Concepto: b.concepto,
    DocTipo: b.doc.tipo,
    DocNro: b.doc.nro,
    CbteDesde: nro,
    CbteHasta: nro,
    CbteFch: fch,
    ...(b.serv ? { FchServDesde: b.serv.desde, FchServHasta: b.serv.hasta, FchVtoPago: b.serv.vto } : {}),
    MonId: "PES",
    MonCotiz: 1,
    CondicionIVAReceptorId: b.doc.cond,
    ...(asoc ? { CbtesAsoc: asoc } : {}),
  };
}

// ---------------------------------------------------------------------------
// Corrida
// ---------------------------------------------------------------------------
export interface RunnerDeps {
  fetch: FetchLike;
  source: "homologacion" | "dry-run";
  /** CUIT del certificado (no va al reporte). */
  cuit: string;
  signTra(service: string): string | null;
  tickets: TicketCache;
  count: number;
  pv?: number;
  seed?: number;
  emisor?: Emisor;
  mix?: CaseKind[] | null;
  /** Receptor de las A (por defecto la CUIT del certificado, como el grabador). */
  receptorCuitA?: string;
  /** DNI de la B identificada. */
  dni?: string;
  /** Tope de identificación a consumidor final, en pesos. */
  cfThreshold?: number;
  /** Reintentos por comprobante (transitorios + 10016). */
  maxRetries?: number;
  /** Espera base entre reintentos (se duplica). */
  retryDelayMs?: number;
  queryTimeoutMs?: number;
  emitTimeoutMs?: number;
  /** Modo caos (FIS-008, --chaos): sólo se informa en el reporte; los timeouts llegan arriba. */
  chaos?: boolean;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export type StopKind = "rechazo" | "configuracion" | "integracion" | "transporte";

export interface StopInfo {
  idx: number | null;
  case: CaseKind | null;
  tipo: number | null;
  nro: number | null;
  stage: string;
  kind: StopKind;
  codes: ArcaMsg[];
  reason: string;
  action: string | null;
}

export interface ItemResult {
  idx: number;
  case: CaseKind;
  tipo: number;
  label: string;
  nro: number;
  fch: string;
  total: number;
  cae: string;
  observaciones: string[];
  retries: number;
  reconciled: boolean;
  /** -1 si se reconcilió con FECompConsultar (sin latencia de CAE). */
  msSolicitar: number;
  msTotal: number;
  asoc?: { tipo: number; nro: number };
}

export interface SeriesResult {
  tipo: number;
  label: string;
  /** Último autorizado antes de la corrida. */
  before: number;
  from: number | null;
  to: number | null;
  count: number;
  /** Último autorizado al terminar (FECompUltimoAutorizado). */
  after: number | null;
}

export interface RunReport {
  version: 1;
  source: RunnerDeps["source"];
  startedAt: string;
  finishedAt: string;
  pv: number;
  emisor: Emisor;
  seed: number;
  chaos: boolean;
  mix: CaseKind[];
  requested: number;
  approved: number;
  withObservations: number;
  consecutive: boolean;
  summary: string;
  stopped: StopInfo | null;
  retries: { transport: number; transient: number; numbering: number; reconciled: number };
  latencyMs: { solicitar: { p50: number; p95: number }; comprobante: { p50: number; p95: number } };
  series: SeriesResult[];
  items: ItemResult[];
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i] as number;
}

class Stop extends Error {
  info: Omit<StopInfo, "idx" | "case" | "tipo" | "nro"> & Partial<StopInfo>;
  constructor(info: Omit<StopInfo, "idx" | "case" | "tipo" | "nro"> & Partial<StopInfo>) {
    super(info.reason);
    this.info = info;
  }
}

/** Los textos de ARCA pueden repetir una CUIT o un DNI: no van al reporte. */
export function scrubText(s: string): string {
  return s.replace(/\b\d{2}-?\d{8}-?\d\b/g, "<cuit>").replace(/\b\d{7,8}\b(?![.,]\d)/g, "<doc>");
}
function scrubStop(s: StopInfo): StopInfo {
  return {
    ...s,
    reason: scrubText(s.reason),
    action: s.action == null ? null : scrubText(s.action),
    codes: s.codes.map((c) => ({ code: c.code, msg: scrubText(c.msg) })),
  };
}

const human = (codes: ArcaMsg[]) => {
  for (const c of codes) {
    const h = HUMAN_ERRORS[c.code];
    if (h) return h;
  }
  return null;
};
const fmtCodes = (codes: ArcaMsg[]) => codes.map((c) => `${c.code} ${c.msg}`.trim()).join(" · ") || "sin códigos";

export async function runHomologacion(deps: RunnerDeps): Promise<RunReport> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pv = deps.pv ?? 1;
  const seed = deps.seed ?? 1;
  const emisor = deps.emisor ?? "ri";
  const maxRetries = deps.maxRetries ?? 3;
  const retryDelay = deps.retryDelayMs ?? 2_000;
  const cuit = deps.cuit.replace(/\D/g, "");
  const ctx: BuildCtx = {
    receptorCuitA: (deps.receptorCuitA ?? cuit).replace(/\D/g, ""),
    dni: (deps.dni ?? "20111222").replace(/\D/g, ""),
    cfThreshold: deps.cfThreshold ?? 10_000_000,
  };
  if (!(Number.isInteger(deps.count) && deps.count > 0 && deps.count <= 1000)) throw new Error("count tiene que ser un entero entre 1 y 1000");

  const guarded: FetchLike = (url, init) => {
    assertHomologacion(url);
    return deps.fetch(url, init);
  };
  const ws = createWsfeClient({
    fetch: guarded,
    endpoints: HOMO_ENDPOINTS,
    queryTimeoutMs: deps.queryTimeoutMs ?? 20_000,
    emitTimeoutMs: deps.emitTimeoutMs ?? 40_000,
  });

  const plan = buildPlan({ count: deps.count, seed, emisor, mix: deps.mix });
  const mix = [...new Set(plan.map((p) => p.kind))];
  const startedAt = now().toISOString();
  const items: ItemResult[] = [];
  const byIdx = new Map<number, { item: ItemResult; built: Built }>();
  const series = new Map<number, SeriesResult>();
  const retries = { transport: 0, transient: 0, numbering: 0, reconciled: 0 };
  let stopped: StopInfo | null = null;
  let lastFch: string | null = null;

  const isTransport = (c: SoapCall<unknown>) => c.transport || !c.parsed;
  const backoff = (attempt: number) => sleep(retryDelay * 2 ** Math.max(0, attempt - 1));

  /** Consulta con reintentos de transporte. */
  async function consultar(auth: WsfeAuth, tipo: number, nro: number) {
    for (let a = 0; ; a++) {
      const c = await ws.consultar(auth, pv, tipo, nro);
      if (!isTransport(c)) return c.parsed!;
      if (a >= maxRetries) throw new Stop({ stage: "FECompConsultar", kind: "transporte", codes: [], reason: `FECompConsultar sin respuesta (${c.error}) después de ${a + 1} intentos`, action: "ARCA no contesta: volvé a correr más tarde (los aprobados quedan; el runner retoma desde el último autorizado)." });
      retries.transport++;
      await backoff(a + 1);
    }
  }

  async function ultimo(auth: WsfeAuth, tipo: number): Promise<number> {
    for (let a = 0; ; a++) {
      const u = await ws.ultimo(auth, pv, tipo);
      if (!isTransport(u) && u.parsed!.errors.length === 0 && u.parsed!.nro != null) return u.parsed!.nro;
      if (!isTransport(u) && u.parsed!.errors.length) {
        const k = classifyWsfeErrors(u.parsed!.errors);
        if (k !== "transient") {
          const h = human(u.parsed!.errors);
          throw new Stop({ stage: "FECompUltimoAutorizado", kind: "configuracion", codes: u.parsed!.errors, reason: `FECompUltimoAutorizado de ${CBTE_LABEL[tipo]} dio error: ${fmtCodes(u.parsed!.errors)}`, action: h?.action ?? "Revisá el punto de venta (--pv) y la autorización de wsfe del certificado." });
        }
        retries.transient++;
      } else if (isTransport(u)) retries.transport++;
      else throw new Stop({ stage: "FECompUltimoAutorizado", kind: "integracion", codes: [], reason: `FECompUltimoAutorizado de ${CBTE_LABEL[tipo]} contestó sin CbteNro (respuesta ilegible)`, action: null });
      if (a >= maxRetries) throw new Stop({ stage: "FECompUltimoAutorizado", kind: "transporte", codes: [], reason: `FECompUltimoAutorizado sin respuesta (${u.error ?? "error transitorio"}) después de ${a + 1} intentos`, action: "ARCA no contesta: volvé a correr más tarde." });
      await backoff(a + 1);
    }
  }

  try {
    // --- ARCA arriba ----------------------------------------------------------------
    const d = await ws.dummy();
    if (isTransport(d) || !d.parsed!.ok) {
      throw new Stop({ stage: "FEDummy", kind: "transporte", codes: [], reason: `FEDummy no dio OK (${d.error ?? `app ${d.parsed?.app} · db ${d.parsed?.db} · auth ${d.parsed?.auth}`})`, action: "Homologación de ARCA está caída o lenta: probá más tarde." });
    }

    // --- WSAA -----------------------------------------------------------------------
    let ticket: AccessTicket | null = deps.tickets.get("wsfe");
    if (!ticket || !ticketUsable(ticket.expirationTime, now())) {
      const cms = deps.signTra("wsfe");
      if (!cms) throw new Stop({ stage: "WSAA", kind: "configuracion", codes: [], reason: "Sin certificado para firmar el pedido de acceso", action: "Definí ARCA_CERT_PATH y ARCA_KEY_PATH." });
      const r = await loginCms(guarded, HOMO_ENDPOINTS.wsaa, cms, 30_000);
      if (r.transport || !r.result) throw new Stop({ stage: "WSAA", kind: "transporte", codes: [], reason: `WSAA sin respuesta (${r.error})`, action: "Probá de nuevo en unos minutos." });
      if (!r.result.ok) {
        const code = r.result.code ?? "";
        const h = HUMAN_ERRORS[classifyWsaaFault(code) === "already" ? "coe.alreadyAuthenticated" : code];
        throw new Stop({ stage: "WSAA", kind: "configuracion", codes: [{ code, msg: r.result.message ?? "" }], reason: h?.title ?? `WSAA rechazó el acceso (${code})`, action: h?.action ?? null });
      }
      ticket = r.result.ticket;
      deps.tickets.set("wsfe", ticket);
    }
    const auth: WsfeAuth = { token: ticket.token, sign: ticket.sign, cuit };

    // --- comprobantes ---------------------------------------------------------------
    for (const p of plan) {
      const t0 = Date.now();
      const today = arDate(now());
      const orig = p.asocIdx != null ? byIdx.get(p.asocIdx) : undefined;
      let built: Built;
      let tipo: number;
      let asoc: CbteDetalle["CbtesAsoc"];
      if (orig) {
        tipo = cbteTipoFor(p.letter, "nc") as number;
        const fullTotal = orig.built.breakdown.ImpTotal;
        const target = p.kind === "nc_total" ? fullTotal : pesos(Math.max(1, Math.round(cents(fullTotal) * (p.fraction ?? 0.5))));
        built = { ...orig.built, tipo, breakdown: scaleBreakdown(orig.built.breakdown, target) };
        asoc = [{ Tipo: orig.item.tipo, PtoVta: pv, Nro: orig.item.nro, Cuit: cuit, CbteFch: orig.item.fch }];
      } else {
        built = buildFactura(p, ctx, today);
        tipo = built.tipo;
      }
      const at = { idx: p.idx, case: p.kind, tipo };
      const fch = pickCbteDate(today, today, lastFch, built.concepto);
      if (built.serv && fch !== today) built = { ...built, serv: serviceDates({ service_from: `${fch.slice(0, 4)}-${fch.slice(4, 6)}-01` }, fch) };
      if (!breakdownCloses(built.breakdown)) {
        throw new Stop({ ...at, nro: null, stage: "armado", kind: "integracion", codes: [], reason: `Los importes del caso ${p.kind} no cierran (bug del runner)`, action: null });
      }

      let s0 = series.get(tipo);
      let itemRetries = 0;
      let reconciled = false;
      let result: { nro: number; cae: string; obs: ArcaMsg[]; ms: number } | null = null;
      /** Número mandado cuyo resultado quedó incierto (timeout sin rastro en la consulta). */
      let inFlight: number | null = null;

      for (let attempt = 0; result == null; attempt++) {
        if (attempt > maxRetries) {
          throw new Stop({ ...at, nro: null, stage: "FECAESolicitar", kind: "transporte", codes: [], reason: `Sin CAE después de ${attempt} intentos (transitorios o numeración)`, action: "ARCA está inestable: volvé a correr más tarde." });
        }
        const u: number = await ultimo(auth, tipo);
        if (!s0) {
          s0 = { tipo, label: CBTE_LABEL[tipo] ?? String(tipo), before: u, from: null, to: null, count: 0, after: null };
          series.set(tipo, s0);
        }
        const expected = (s0.to ?? s0.before) + 1;
        if (inFlight != null && u === inFlight) {
          // ARCA autorizó tarde el pedido incierto: es del runner, no de otro proceso.
          const c = await consultar(auth, tipo, inFlight);
          if (c.found && c.cae && cents(c.impTotal) === cents(built.breakdown.ImpTotal)) {
            retries.reconciled++;
            reconciled = true;
            result = { nro: inFlight, cae: c.cae, obs: [], ms: -1 };
            break;
          }
          throw new Stop({ ...at, nro: inFlight, stage: "FECompConsultar", kind: "integracion", codes: c.errors, reason: `ARCA tiene autorizado ${s0.label} ${inFlight} (el pedido que quedó sin respuesta) pero la consulta no coincide con lo enviado`, action: "Revisalo con FECompConsultar antes de volver a correr." });
        }
        const nro: number = u + 1;
        if (nro !== expected) {
          throw new Stop({ ...at, nro, stage: "FECompUltimoAutorizado", kind: "integracion", codes: [], reason: `La serie ${s0.label} pv ${pv} avanzó por fuera del runner: ARCA dice último ${u} y el runner esperaba ${expected - 1}`, action: "Otro proceso emitió en el mismo punto de venta: usá un --pv exclusivo para el runner." });
        }
        const det = detalle(built, nro, fch, asoc);
        const sol = await ws.solicitar(auth, pv, tipo, det);

        if (isTransport(sol)) {
          // Resultado incierto: ¿ARCA lo autorizó igual?
          retries.transport++;
          itemRetries++;
          const c = await consultar(auth, tipo, nro);
          if (c.found && c.cae && cents(c.impTotal) === cents(det.ImpTotal)) {
            retries.reconciled++;
            reconciled = true;
            result = { nro, cae: c.cae, obs: [], ms: -1 };
            break;
          }
          inFlight = nro;
          log(`  ..   #${p.idx + 1} ${s0.label} ${nro}: ${sol.error}, ARCA no lo tiene; reintento`);
          await backoff(attempt + 1);
          continue;
        }

        const r = sol.parsed!;
        if (r.errors.length) {
          const k = classifyWsfeErrors(r.errors);
          if (k === "numbering") {
            retries.numbering++;
            itemRetries++;
            const c = await consultar(auth, tipo, nro);
            if (c.found && c.cae && cents(c.impTotal) === cents(det.ImpTotal)) {
              retries.reconciled++;
              reconciled = true;
              result = { nro, cae: c.cae, obs: [], ms: -1 };
              break;
            }
            log(`  ..   #${p.idx + 1} ${s0.label} ${nro}: 10016, no está autorizado; vuelvo a pedir el último autorizado`);
            continue;
          }
          if (k === "transient") {
            retries.transient++;
            itemRetries++;
            await backoff(attempt + 1);
            continue;
          }
          const h = human(r.errors);
          throw new Stop({ ...at, nro, stage: "FECAESolicitar", kind: k === "action" ? "configuracion" : "rechazo", codes: r.errors, reason: `ARCA rechazó ${s0.label} ${nro} (${p.kind}): ${fmtCodes(r.errors)}`, action: h?.action ?? "Rechazo de datos de un caso que el runner arma válido: revisá el request del caso (es un error de integración)." });
        }
        if (r.resultado !== "A" || !r.cae) {
          const codes = [...r.observaciones, ...r.events];
          const h = human(codes);
          throw new Stop({ ...at, nro, stage: "FECAESolicitar", kind: "rechazo", codes, reason: `ARCA no aprobó ${s0.label} ${nro} (${p.kind}, resultado ${r.resultado ?? "?"}): ${fmtCodes(codes)}`, action: h?.action ?? "Rechazo de datos de un caso que el runner arma válido: revisá el request del caso (es un error de integración)." });
        }
        if (r.cbteDesde != null && r.cbteDesde !== nro) {
          throw new Stop({ ...at, nro, stage: "FECAESolicitar", kind: "integracion", codes: [], reason: `ARCA aprobó el número ${r.cbteDesde} y se pidió ${nro}`, action: null });
        }
        result = { nro, cae: r.cae, obs: r.observaciones, ms: sol.ms };
      }

      // --- verificación con FECompConsultar ----------------------------------------
      const c = await consultar(auth, tipo, result.nro);
      const diffs: string[] = [];
      if (!c.found) diffs.push("FECompConsultar no lo encuentra");
      else {
        if (c.cae !== result.cae) diffs.push(`CAE ${c.cae} ≠ ${result.cae}`);
        if (cents(c.impTotal) !== cents(built.breakdown.ImpTotal)) diffs.push(`total ${c.impTotal} ≠ ${built.breakdown.ImpTotal}`);
        if (c.cbteFch && c.cbteFch !== fch) diffs.push(`fecha ${c.cbteFch} ≠ ${fch}`);
        if (c.docNro != null && String(Number(c.docNro)) !== String(Number(built.doc.nro))) diffs.push(`documento ${c.docNro} ≠ ${built.doc.nro}`);
        if (c.resultado && c.resultado !== "A") diffs.push(`resultado ${c.resultado}`);
      }
      if (diffs.length) {
        throw new Stop({ ...at, nro: result.nro, stage: "FECompConsultar", kind: "integracion", codes: c.errors, reason: `${s0!.label} ${result.nro} aprobado pero no coincide con FECompConsultar: ${diffs.join("; ")}`, action: null });
      }

      s0!.from ??= result.nro;
      s0!.to = result.nro;
      s0!.count++;
      lastFch = fch;
      const item: ItemResult = {
        idx: p.idx,
        case: p.kind,
        tipo,
        label: s0!.label,
        nro: result.nro,
        fch,
        total: built.breakdown.ImpTotal,
        cae: result.cae,
        observaciones: result.obs.map((o) => o.code),
        retries: itemRetries,
        reconciled,
        msSolicitar: result.ms,
        msTotal: Date.now() - t0,
        ...(orig ? { asoc: { tipo: orig.item.tipo, nro: orig.item.nro } } : {}),
      };
      items.push(item);
      byIdx.set(p.idx, { item, built });
      log(`  OK   ${String(p.idx + 1).padStart(3)}/${deps.count} ${s0!.label} ${String(pv).padStart(5, "0")}-${String(result.nro).padStart(8, "0")} ${p.kind} $${item.total.toFixed(2)}${item.observaciones.length ? ` obs ${item.observaciones.join(",")}` : ""}${itemRetries ? ` (${itemRetries} reintento/s)` : ""}`);
    }

    // --- cierre: ningún número salteado ni de más ------------------------------------
    for (const s of series.values()) {
      s.after = await ultimo(auth, s.tipo);
      if (s.after !== (s.to ?? s.before)) {
        throw new Stop({ idx: null, case: null, tipo: s.tipo, nro: s.after, stage: "cierre", kind: "integracion", codes: [], reason: `Al terminar, el último ${s.label} es ${s.after} y el runner aprobó hasta ${s.to ?? s.before}`, action: "Hubo un número de más en la serie: revisalo con FECompConsultar." });
      }
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    stopped = { idx: null, case: null, tipo: null, nro: null, ...e.info };
    log(`  FAIL ${stopped.reason}${stopped.action ? `\n       → ${stopped.action}` : ""}`);
  }

  const approved = items.length;
  const emitMs = items.filter((i) => i.msSolicitar >= 0).map((i) => i.msSolicitar);
  if (stopped) stopped = scrubStop(stopped);
  const contiguous = [...series.values()].every((s) => s.count === 0 || (s.from === s.before + 1 && s.to === s.before + s.count));
  const consecutive = stopped == null && approved === deps.count && contiguous;
  const summary = consecutive
    ? `${approved}/${deps.count} consecutivos`
    : `CORTÓ en ${approved}/${deps.count}${stopped ? `: ${stopped.reason}` : ": numeración con huecos"}`;
  return {
    version: 1,
    source: deps.source,
    startedAt,
    finishedAt: now().toISOString(),
    pv,
    emisor,
    seed,
    chaos: deps.chaos ?? false,
    mix,
    requested: deps.count,
    approved,
    withObservations: items.filter((i) => i.observaciones.length > 0).length,
    consecutive,
    summary,
    stopped,
    retries,
    latencyMs: {
      // Los reconciliados no tienen latencia de CAE (el pedido quedó sin respuesta).
      solicitar: { p50: percentile(emitMs, 50), p95: percentile(emitMs, 95) },
      comprobante: { p50: percentile(items.map((i) => i.msTotal), 50), p95: percentile(items.map((i) => i.msTotal), 95) },
    },
    series: [...series.values()],
    items,
  };
}

/** Reporte en markdown (sin CUIT, token ni sign: nunca están en el RunReport). */
export function reportMarkdown(r: RunReport): string {
  const lines = [
    `# Runner ARCA homologación · ${r.startedAt.slice(0, 10)}`,
    "",
    `**${r.summary}**`,
    "",
    `- Fuente: ${r.source} · punto de venta ${r.pv} · emisor ${r.emisor} · semilla ${r.seed}${r.chaos ? " · modo caos (timeouts cortos)" : ""}`,
    `- Inicio ${r.startedAt} · fin ${r.finishedAt}`,
    `- Aprobados: ${r.approved} de ${r.requested} · con observaciones: ${r.withObservations}`,
    `- Reintentos: transporte ${r.retries.transport} · transitorios ${r.retries.transient} · numeración (10016) ${r.retries.numbering} · reconciliados con FECompConsultar ${r.retries.reconciled}`,
    `- Latencia FECAESolicitar: p50 ${r.latencyMs.solicitar.p50} ms · p95 ${r.latencyMs.solicitar.p95} ms`,
    `- Latencia por comprobante (último + CAE + consulta): p50 ${r.latencyMs.comprobante.p50} ms · p95 ${r.latencyMs.comprobante.p95} ms`,
    `- Casos: ${r.mix.join(", ")}`,
    "",
    "## Series",
    "",
    "| Tipo | Último antes | Desde | Hasta | Aprobados | Último después |",
    "|---|---:|---:|---:|---:|---:|",
    ...r.series.map((s) => `| ${s.label} | ${s.before} | ${s.from ?? "—"} | ${s.to ?? "—"} | ${s.count} | ${s.after ?? "—"} |`),
    "",
  ];
  if (r.stopped) {
    lines.push(
      "## Corte",
      "",
      `- Etapa: ${r.stopped.stage} · tipo de corte: ${r.stopped.kind}${r.stopped.idx != null ? ` · comprobante #${r.stopped.idx + 1} (${r.stopped.case})` : ""}`,
      `- Motivo: ${r.stopped.reason}`,
      ...(r.stopped.action ? [`- Qué hacer: ${r.stopped.action}`] : []),
      "",
    );
  }
  lines.push(
    "## Comprobantes",
    "",
    "| # | Caso | Comprobante | Fecha | Total | Obs. | Reintentos | ms |",
    "|---:|---|---|---|---:|---|---:|---:|",
    ...r.items.map(
      (i) =>
        `| ${i.idx + 1} | ${i.case}${i.asoc ? ` (de ${CBTE_LABEL[i.asoc.tipo]} ${i.asoc.nro})` : ""} | ${i.label} ${String(r.pv).padStart(5, "0")}-${String(i.nro).padStart(8, "0")} | ${i.fch} | ${i.total.toFixed(2)} | ${i.observaciones.join(", ") || "—"} | ${i.retries}${i.reconciled ? " (reconciliado)" : ""} | ${i.msTotal} |`,
    ),
    "",
  );
  return lines.join("\n");
}
