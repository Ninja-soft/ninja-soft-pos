// @vitest-environment node
// =============================================================================
// Banco de caos de la cola fiscal (FIS-008 · ADR-240).
//
// Varias corridas del worker sobre los mismos comprobantes, con el reloj
// avanzando: una base en memoria que persiste entre corridas y copia la
// semántica de las RPC de prod (arca_claim, arca_mark_sending,
// arca_apply_result con dead-letter, arca_caea_issue,
// arca_caea_inform_result, el índice único fiscal_documents_number_uq), un
// reloj falso y el ARCA falso programable (tests/fixtures/arca/fakeArca.ts).
//
// Invariante después de cada corrida, por serie (PV + tipo): ningún número
// aprobado dos veces, ningún CAE local que ARCA no tenga, y cada número que
// ARCA autorizó es de un comprobante aprobado o de uno que lo guarda para
// recuperarlo. Al asentarse, lo aprobado es exactamente 1..N sin saltos.
//
// Nunca sale a la red: la URL es de un host inexistente y el fetch es falso.
// =============================================================================
import { describe, expect, it } from "vitest";
import { createWsfeClient, loginCms } from "@/supabase/functions/_shared/arca/client";
import { arDate, ymdToIso } from "@/supabase/functions/_shared/arca/comprobante";
import { classifyWsaaFault, ticketUsable } from "@/supabase/functions/_shared/arca/wsaa";
import {
  informCaeaDocument,
  processDocument,
  type AuthOutcome,
  type CaeaIssued,
  type Snapshot,
  type WorkerDeps,
} from "@/supabase/functions/_shared/arca/worker";
import { CHAOS_TIMEOUTS, DEFAULT_TIMEOUTS, wsfeTimeoutsFromArgs } from "@/scripts/arca/chaos";
import { createFakeArca, type FakeArca } from "../fixtures/arca/fakeArca";
import * as F from "../fixtures/arcaSoap";

const ENDPOINTS = { wsaa: "http://arca-falso.invalid/ws/services/LoginCms", wsfe: "http://arca-falso.invalid/wsfev1/service.asmx" };
/** En proceso: un timeout de 30 ms ya es "ARCA no contestó". */
const FAST = { queryTimeoutMs: 30, emitTimeoutMs: 30 };
const MIN = 60_000;
const CUIT = "30500000003"; // sintética, la de tests/fixtures/arcaSoap.ts

interface Doc {
  id: string;
  sale_id: string;
  pto_vta: number;
  cbte_tipo: number;
  cbte_nro: number | null;
  cbte_fch: string | null;
  imp_total: number;
  status: string;
  attempts: number;
  emission_type: "CAE" | "CAEA";
  cae: string | null;
  cae_vto: string | null;
  qr_url: string | null;
  approved_at: number | null;
  next_attempt_at: number;
  claimed_at: number | null;
  dead_letter_at: number | null;
  last_error_code: string | null;
  inform_status: string | null;
  inform_attempts: number;
  inform_next_at: number | null;
  created_at: number;
}

interface Ev {
  doc: string;
  action: string;
  outcome: string;
  attempt: number;
  error_code: string | null;
}

interface BenchOpts {
  start: string;
  pv?: number;
  initialLast?: Record<string, number>;
  caea?: { pto_vta: number; caea: string; desde: string; hasta: string };
  maxAttempts?: number;
}

function createBench(o: BenchOpts) {
  let now = Date.parse(o.start);
  const pv = o.pv ?? 3;
  const tipo = 6;
  const initialLast = o.initialLast ?? {};
  const arca: FakeArca = createFakeArca({ initialLast });
  const docs: Doc[] = [];
  const events: Ev[] = [];
  const caeaSeries = new Map<string, number>();
  let ticket: { token: string; sign: string; expires_at: string } | null = null;
  let seq = 0;
  const maxAttempts = o.maxAttempts ?? 10;

  const get = (id: string) => {
    const d = docs.find((x) => x.id === id);
    if (!d) throw new Error(`no existe ${id}`);
    return d;
  };
  const key = (d: { pto_vta: number; cbte_tipo: number }) => `${d.pto_vta}-${d.cbte_tipo}`;
  const iso = (ms: number) => new Date(ms).toISOString();

  /** Una venta B a consumidor final de $121 (100 + IVA 21%) en la cola. */
  function sell(): string {
    const id = `doc-${++seq}`;
    docs.push({
      id,
      sale_id: `sale-${seq}`,
      pto_vta: pv,
      cbte_tipo: tipo,
      cbte_nro: null,
      cbte_fch: null,
      imp_total: 121,
      status: "pendiente",
      attempts: 0,
      emission_type: "CAE",
      cae: null,
      cae_vto: null,
      qr_url: null,
      approved_at: null,
      next_attempt_at: now,
      claimed_at: null,
      dead_letter_at: null,
      last_error_code: null,
      inform_status: null,
      inform_attempts: 0,
      inform_next_at: null,
      created_at: now + seq, // orden estable, como created_at, id
    });
    return id;
  }

  // arca_claim: pendiente vencido o enviando colgado (> 3 min), uno por serie
  // y ninguno si otro de la serie está enviando hace menos de 3 minutos.
  function claim(limit = 10): { id: string; recovering: boolean }[] {
    const out: { id: string; recovering: boolean }[] = [];
    const taken = new Set<string>();
    const cands = docs
      .filter((d) => (d.status === "pendiente" && d.next_attempt_at <= now) || (d.status === "enviando" && (d.claimed_at ?? 0) < now - 3 * MIN))
      .sort((a, b) => a.created_at - b.created_at);
    for (const d of cands) {
      const k = key(d);
      if (taken.has(k)) continue;
      if (docs.some((x) => x.id !== d.id && key(x) === k && x.status === "enviando" && (x.claimed_at ?? 0) >= now - 3 * MIN)) continue;
      taken.add(k);
      out.push({ id: d.id, recovering: d.status === "enviando" });
      d.status = "enviando";
      d.claimed_at = now;
      d.attempts += 1;
      if (out.length >= limit) break;
    }
    return out;
  }

  function snapshot(id: string): Snapshot | null {
    const d = docs.find((x) => x.id === id);
    if (!d) return null;
    // FIS-001: last_fch cuenta los aprobados y los que esperan resultado con número.
    const fchs = docs
      .filter((x) => key(x) === key(d) && x.cbte_fch && (x.status === "aprobado" || (x.id !== d.id && x.cbte_nro != null && ["pendiente", "enviando", "requiere_accion"].includes(x.status))))
      .map((x) => x.cbte_fch as string)
      .sort();
    return {
      document: {
        id: d.id,
        tenant_id: "t1",
        sale_id: d.sale_id,
        origin: "sale",
        environment: "homologacion",
        cbte_letter: "B",
        cbte_tipo: d.cbte_tipo,
        pto_vta: d.pto_vta,
        cbte_nro: d.cbte_nro,
        cbte_fch: d.cbte_fch,
        imp_total: d.imp_total,
        doc_tipo: null,
        doc_nro: null,
        status: d.status,
        attempts: d.attempts,
        emission_type: d.emission_type,
        inform_attempts: d.inform_attempts,
        cae: d.cae,
        approved_at: d.approved_at == null ? null : iso(d.approved_at),
      },
      sale: {
        id: d.sale_id,
        created_at: iso(d.created_at),
        total: d.imp_total,
        cbte_letter: "B",
        receptor: { iva_condition: "consumidor_final", arca_condition_id: 5, arca_doc_type: 99, doc_number: "0" },
      },
      tax_lines: [{ kind: "iva", tax: "iva", rate_code: "21", rate: 21, base: 100, amount: 21, arca_id: 5 }],
      has_services: false,
      has_goods: true,
      return_total: null,
      credited_total: 0,
      assoc: null,
      emitter: { cuit: CUIT, iva_condition: "responsable_inscripto" },
      last_fch: fchs.length ? (fchs[fchs.length - 1] as string) : null,
      // FIS-008 (20270205100000): el número que guarda ya lo aprobó otro de la serie.
      nro_taken: d.cbte_nro != null && docs.some((x) => x.id !== d.id && key(x) === key(d) && x.status === "aprobado" && x.cbte_nro === d.cbte_nro),
      settings: {
        max_attempts: maxAttempts,
        auth_mode: "propio",
        caea_enabled: Boolean(o.caea),
        caea_pto_vta: o.caea?.pto_vta ?? null,
        caea_timeout_seconds: 10,
      },
    };
  }

  const db: WorkerDeps["db"] = {
    snapshot: async (id) => snapshot(id),
    // arca_mark_sending: sólo si sigue enviando.
    markSending: async (id, p) => {
      const d = get(id);
      if (d.status !== "enviando") return;
      d.cbte_nro = p.cbte_nro as number;
      d.cbte_fch = p.cbte_fch as string;
      d.claimed_at = now;
    },
    // arca_apply_result (dead-letter al llegar a max_attempts) + índice único
    // fiscal_documents_number_uq (un número aprobado por serie).
    applyResult: async (id, p) => {
      const d = get(id);
      const outcome = String(p.outcome);
      if (!["aprobado", "rechazado", "reintentar", "requiere_accion"].includes(outcome)) throw new Error("invalid_outcome");
      if (outcome === "aprobado") {
        const nro = (p.cbte_nro as number | undefined) ?? d.cbte_nro;
        if (docs.some((x) => x.id !== d.id && x.status === "aprobado" && key(x) === key(d) && x.cbte_nro === nro)) {
          throw new Error('duplicate key value violates unique constraint "fiscal_documents_number_uq"');
        }
      }
      let status = outcome;
      let dead = false;
      if (outcome === "reintentar") {
        if (d.attempts >= maxAttempts) {
          status = "requiere_accion";
          dead = true;
        } else status = "pendiente";
      }
      const keep = p.keep_number === true;
      d.status = status;
      d.claimed_at = null;
      if (outcome === "aprobado") {
        d.cbte_nro = (p.cbte_nro as number | undefined) ?? d.cbte_nro;
        d.cbte_fch = (p.cbte_fch as string | undefined) ?? d.cbte_fch;
        d.cae = p.cae as string;
        d.cae_vto = p.cae_vto as string;
        d.qr_url = p.qr_url as string;
        d.approved_at = now;
      } else if (!keep) {
        d.cbte_nro = null;
        d.cbte_fch = null;
      }
      if (status === "pendiente") d.next_attempt_at = p.next_attempt_at ? Date.parse(String(p.next_attempt_at)) : now + MIN;
      if (dead) d.dead_letter_at = now;
      d.last_error_code = outcome === "aprobado" ? null : dead ? String(p.error_code ?? "reintentos_agotados") : ((p.error_code as string) ?? null);
      events.push({ doc: id, action: String(p.action ?? "FECAESolicitar"), outcome: dead ? "dead_letter" : outcome, attempt: d.attempts, error_code: (p.error_code as string) ?? null });
    },
    // arca_caea_issue: número siguiente de la serie CAEA del PV de contingencia.
    caeaIssue: async (id): Promise<CaeaIssued | null> => {
      const d = get(id);
      const c = o.caea;
      if (!c || !["enviando", "pendiente"].includes(d.status)) return null;
      const today = ymdToIso(arDate(new Date(now))) as string;
      if (today < c.desde || today > c.hasta) return null;
      const sk = `${c.pto_vta}-${d.cbte_tipo}`;
      const nro = (caeaSeries.get(sk) ?? 0) + 1;
      caeaSeries.set(sk, nro);
      Object.assign(d, {
        status: "aprobado",
        emission_type: "CAEA",
        pto_vta: c.pto_vta,
        cbte_nro: nro,
        cbte_fch: today,
        cae: c.caea,
        cae_vto: c.hasta,
        approved_at: now,
        inform_status: "pendiente",
        inform_attempts: 0,
        inform_next_at: now,
        claimed_at: null,
        last_error_code: null,
      });
      events.push({ doc: id, action: "CAEA", outcome: "contingencia", attempt: d.attempts, error_code: null });
      return { caea: c.caea, caea_id: "caea-1", pto_vta: c.pto_vta, cbte_nro: nro, cbte_fch: today, fch_vig_hasta: c.hasta };
    },
    setQr: async (id, url) => void (get(id).qr_url = url),
    // arca_caea_inform_result
    informResult: async (id, p) => {
      const d = get(id);
      const outcome = String(p.outcome);
      d.inform_status = outcome === "reintentar" ? "pendiente" : outcome;
      d.inform_attempts += 1;
      d.inform_next_at = outcome === "reintentar" ? (p.next_attempt_at ? Date.parse(String(p.next_attempt_at)) : now + 5 * MIN) : null;
      if (outcome === "rechazado") d.status = "requiere_accion";
      events.push({ doc: id, action: "FECAEARegInformativo", outcome, attempt: d.inform_attempts, error_code: (p.error_code as string) ?? null });
    },
    logEvent: async (id, p) => void events.push({ doc: id, action: String(p.action), outcome: "info", attempt: get(id).attempts, error_code: (p.error_code as string) ?? null }),
  };

  // authFor de arca_wsfe/index.ts: ticket cacheado (12 h), loginCms y el caso
  // coe.alreadyAuthenticated (sin ticket guardado: requiere acción, no reintenta).
  async function authFor(): Promise<AuthOutcome> {
    if (ticket && ticketUsable(ticket.expires_at, new Date(now))) return { ok: true, auth: { token: ticket.token, sign: ticket.sign, cuit: CUIT } };
    const r = await loginCms(arca.fetch, ENDPOINTS.wsaa, "Q01TLURFLVBSVUVCQQ==", FAST.queryTimeoutMs);
    if (r.transport || !r.result) return { ok: false, kind: "transient", code: "sin_respuesta", message: `WSAA no respondió (${r.error ?? "sin datos"})` };
    if (r.result.ok) {
      ticket = { token: r.result.ticket.token, sign: r.result.ticket.sign, expires_at: r.result.ticket.expirationTime };
      return { ok: true, auth: { token: ticket.token, sign: ticket.sign, cuit: CUIT } };
    }
    const kind = classifyWsaaFault(r.result.code);
    if (kind === "already") {
      if (ticket && ticketUsable(ticket.expires_at, new Date(now), 60_000)) return { ok: true, auth: { token: ticket.token, sign: ticket.sign, cuit: CUIT } };
      return { ok: false, kind: "action", code: "ta_ya_emitido", message: "ARCA ya entregó un permiso de acceso vigente que no está guardado" };
    }
    return { ok: false, kind, code: r.result.code, message: r.result.message };
  }

  /** Una corrida del cron (runTenant): reclamar y procesar, después informar CAEA vencidos. */
  async function tick() {
    const authCache = new Map<string, Promise<AuthOutcome>>();
    const deps: WorkerDeps = {
      now: () => new Date(now),
      db,
      auth: (env) => {
        let p = authCache.get(env);
        if (!p) authCache.set(env, (p = authFor()));
        return p;
      },
      wsfe: () => createWsfeClient({ fetch: arca.fetch, endpoints: ENDPOINTS, ...FAST }),
      cuitFor: () => CUIT,
    };
    const processed: { id: string; outcome: string; detail?: string }[] = [];
    for (const c of claim()) {
      try {
        processed.push({ id: c.id, ...(await processDocument(deps, c.id, c.recovering)) });
      } catch (e) {
        // Como runTenant: el error se loguea y el comprobante queda enviando.
        processed.push({ id: c.id, outcome: "error", detail: String(e) });
      }
    }
    const informed: { id: string; outcome: string }[] = [];
    for (const d of docs.filter((x) => x.emission_type === "CAEA" && x.inform_status === "pendiente" && (x.inform_next_at ?? Infinity) <= now)) {
      informed.push({ id: d.id, ...(await informCaeaDocument(deps, d.id)) });
    }
    checkInvariant();
    return { processed, informed };
  }

  /** Lo que ARCA autorizó, por serie: número → CAE. */
  function arcaSeries(k: string): Map<number, string> {
    const m = new Map<number, string>();
    for (const [ik, v] of arca.issued) {
      const parts = ik.split("-");
      if (`${parts[0]}-${parts[1]}` === k) m.set(Number(parts[2]), v.cae);
    }
    return m;
  }

  function checkInvariant(settled = false) {
    const keys = new Set([...docs.filter((d) => d.emission_type === "CAE").map(key), ...[...arca.issued.keys()].map((k) => k.split("-").slice(0, 2).join("-"))]);
    for (const k of keys) {
      const base = initialLast[k] ?? 0;
      const approved = docs.filter((d) => d.emission_type === "CAE" && d.status === "aprobado" && key(d) === k);
      const nros = approved.map((d) => d.cbte_nro as number);
      // 1. Ningún número aprobado dos veces.
      expect(new Set(nros).size, `serie ${k}: número aprobado dos veces (${nros.join(",")})`).toBe(nros.length);
      const auth = arcaSeries(k);
      // 2. Cada CAE local es uno que ARCA dio para ese número.
      for (const d of approved) expect(auth.get(d.cbte_nro as number), `serie ${k} nro ${d.cbte_nro}: CAE que ARCA no tiene`).toBe(d.cae);
      // 3. Ningún número salteado: lo que ARCA autorizó es base+1..último y cada
      //    uno es de un aprobado o de uno que lo guarda para recuperarlo.
      const last = arca.last.get(k) ?? base;
      expect([...auth.keys()].sort((a, b) => a - b), `serie ${k}: ARCA con saltos`).toEqual(Array.from({ length: last - base }, (_, i) => base + 1 + i));
      for (const n of auth.keys()) {
        const owner = docs.filter((d) => key(d) === k && d.emission_type === "CAE" && d.cbte_nro === n && (d.status === "aprobado" || ["pendiente", "enviando"].includes(d.status)));
        if (settled) {
          expect(owner.filter((d) => d.status === "aprobado"), `serie ${k}: el ${n} autorizado no quedó aprobado en un único comprobante`).toHaveLength(1);
        } else {
          expect(owner.length, `serie ${k}: el ${n} autorizado no es de ningún comprobante`).toBeGreaterThan(0);
        }
      }
    }
    // CAEA: números únicos y correlativos por serie; ninguno informado dos veces.
    const caeaKeys = new Set(docs.filter((d) => d.emission_type === "CAEA").map(key));
    for (const k of caeaKeys) {
      const n = docs.filter((d) => d.emission_type === "CAEA" && key(d) === k).map((d) => d.cbte_nro as number).sort((a, b) => a - b);
      expect(n, `serie CAEA ${k}`).toEqual(Array.from({ length: n.length }, (_, i) => i + 1));
    }
    for (const [k, times] of arca.informed) expect(times, `CAEA ${k} informado ${times} veces`).toBe(1);
  }

  /** Corre el cron, saltando el reloj al próximo vencimiento, hasta que no quede nada. */
  async function runUntilSettled(maxTicks = 40) {
    const timeline: Awaited<ReturnType<typeof tick>>[] = [];
    for (let i = 0; i < maxTicks; i++) {
      const r = await tick();
      timeline.push(r);
      if (r.processed.length || r.informed.length) continue;
      const due = [
        ...docs.filter((d) => d.status === "pendiente").map((d) => d.next_attempt_at),
        ...docs.filter((d) => d.status === "enviando").map((d) => (d.claimed_at ?? now) + 3 * MIN + 1),
        ...docs.filter((d) => d.inform_status === "pendiente").map((d) => d.inform_next_at ?? Infinity),
      ].filter((t) => t > now && Number.isFinite(t));
      if (!due.length) break;
      now = Math.min(...due);
    }
    checkInvariant(true);
    return timeline;
  }

  return {
    arca,
    docs,
    events,
    sell,
    tick,
    runUntilSettled,
    get,
    advance: (ms: number) => void (now += ms),
    now: () => now,
    calls: (op: string) => arca.calls.filter((c) => c.op === op).length,
  };
}

const SERIES = "3-6";
const HTTP_503 = { status: 503, body: "<html>Service Unavailable</html>" };

describe("banco de caos de la cola fiscal (FIS-008)", () => {
  it("501 dos veces y después OK: un solo CAE con el número N, con backoff de 1 y 2 minutos", async () => {
    const b = createBench({ start: "2026-10-13T13:00:00Z", initialLast: { [SERIES]: 41 } });
    b.arca.enqueue("FECAESolicitar", { xml: F.CAE_TRANSITORIO });
    b.arca.enqueue("FECAESolicitar", { xml: F.CAE_TRANSITORIO });
    const id = b.sell();
    const t0 = b.now();

    const r1 = await b.tick();
    expect(r1.processed[0]).toMatchObject({ outcome: "reintentar", detail: "501" });
    expect(b.get(id)).toMatchObject({ status: "pendiente", cbte_nro: null, next_attempt_at: t0 + 1 * MIN });
    // Antes del backoff no se toca.
    b.advance(30_000);
    expect((await b.tick()).processed).toHaveLength(0);

    await b.runUntilSettled();
    expect(b.get(id)).toMatchObject({ status: "aprobado", cbte_nro: 42, attempts: 3 });
    expect(b.calls("FECAESolicitar")).toBe(3);
    expect(b.arca.issued.size).toBe(1);
    expect(b.arca.last.get(SERIES)).toBe(42);
    // Tercer intento a los 1 + 2 minutos.
    expect(b.get(id).approved_at).toBe(t0 + 3 * MIN);
    expect(b.events.filter((e) => e.doc === id).map((e) => e.outcome)).toEqual(["reintentar", "reintentar", "aprobado"]);
  });

  it("timeout en FECAESolicitar con ARCA que sí lo autorizó: se recupera con FECompConsultar sin duplicar el número", async () => {
    const b = createBench({ start: "2026-10-13T13:00:00Z", initialLast: { [SERIES]: 41 } });
    b.arca.enqueue("FECAESolicitar", { timeout: true, commit: true });
    const a = b.sell();

    const r1 = await b.tick();
    expect(r1.processed[0]).toMatchObject({ id: a, outcome: "reintentar", detail: "sin_respuesta" });
    // ARCA ya tiene el 42; el comprobante lo guarda para recuperarlo.
    expect(b.arca.last.get(SERIES)).toBe(42);
    expect(b.get(a)).toMatchObject({ status: "pendiente", cbte_nro: 42, cae: null });

    // Entra otra venta de la misma serie mientras tanto: toma el 43, no el 42.
    const c = b.sell();
    await b.runUntilSettled();
    expect(b.get(a)).toMatchObject({ status: "aprobado", cbte_nro: 42, cae: b.arca.issued.get("3-6-42")?.cae });
    expect(b.get(c)).toMatchObject({ status: "aprobado", cbte_nro: 43 });
    // El 42 se pidió una sola vez: la recuperación no lo volvió a mandar.
    expect(b.arca.calls.filter((x) => x.op === "FECAESolicitar" && x.body.includes("<ar:CbteDesde>42<"))).toHaveLength(1);
    expect(b.calls("FECompConsultar")).toBe(1);
    expect(b.arca.issued.size).toBe(2);
  });

  it("timeout sin autorización: se reusa el mismo número", async () => {
    const b = createBench({ start: "2026-10-13T13:00:00Z", initialLast: { [SERIES]: 41 } });
    b.arca.enqueue("FECAESolicitar", { timeout: true });
    const a = b.sell();

    await b.tick();
    expect(b.arca.last.get(SERIES)).toBe(41);
    expect(b.get(a)).toMatchObject({ status: "pendiente", cbte_nro: 42 });

    await b.runUntilSettled();
    expect(b.get(a)).toMatchObject({ status: "aprobado", cbte_nro: 42, attempts: 2 });
    // Recuperación: ARCA dice 41 < 42, no hay nada que consultar; se manda de nuevo el 42.
    expect(b.calls("FECompConsultar")).toBe(0);
    expect(b.arca.calls.filter((x) => x.op === "FECAESolicitar").map((x) => x.body.match(/<ar:CbteDesde>(\d+)</)?.[1])).toEqual(["42", "42"]);
    expect(b.arca.issued.size).toBe(1);
  });

  it("timeout sin autorización y otra venta de la serie antes del reintento: ninguna adopta el CAE de la otra", async () => {
    const b = createBench({ start: "2026-10-13T13:00:00Z", initialLast: { [SERIES]: 41 } });
    b.arca.enqueue("FECAESolicitar", { timeout: true });
    const a = b.sell();
    await b.tick();
    expect(b.get(a)).toMatchObject({ status: "pendiente", cbte_nro: 42 });

    // La segunda venta (mismo importe, consumidor final) sale antes del backoff de la primera y toma el 42.
    const c = b.sell();
    const r2 = await b.tick();
    expect(r2.processed).toEqual([{ id: c, outcome: "aprobado" }]);
    expect(b.get(c)).toMatchObject({ status: "aprobado", cbte_nro: 42 });

    // La primera no puede quedarse con el 42 (es de la otra venta): pide el 43.
    const timeline = await b.runUntilSettled();
    expect(timeline.flatMap((t) => t.processed).filter((p) => p.outcome === "error")).toEqual([]);
    expect(b.get(a)).toMatchObject({ status: "aprobado", cbte_nro: 43 });
    expect(b.get(a).cae).not.toBe(b.get(c).cae);
    expect(b.arca.issued.size).toBe(2);
  });

  it("WSAA coe.alreadyAuthenticated sin ticket guardado: requiere acción y no se reintenta solo", async () => {
    const b = createBench({ start: "2026-10-13T13:00:00Z", initialLast: { [SERIES]: 41 } });
    b.arca.enqueue("loginCms", { xml: F.WSAA_FAULT_ALREADY, status: 500 });
    const id = b.sell();

    const r1 = await b.tick();
    expect(r1.processed[0]).toMatchObject({ outcome: "requiere_accion", detail: "ta_ya_emitido" });
    // Pasan 13 horas de cron: nadie lo vuelve a tomar ni vuelve a pedir acceso.
    for (let i = 0; i < 13; i++) {
      b.advance(60 * MIN);
      expect((await b.tick()).processed).toHaveLength(0);
    }
    expect(b.calls("loginCms")).toBe(1);
    expect(b.calls("FECAESolicitar")).toBe(0);
    expect(b.get(id)).toMatchObject({ status: "requiere_accion", attempts: 1, cbte_nro: null, dead_letter_at: null, last_error_code: "ta_ya_emitido" });
    expect(b.arca.last.get(SERIES)).toBe(41);
  });

  it("10 fallos seguidos: dead-letter al décimo, con el backoff 1-60 min, sin consumir números", async () => {
    const b = createBench({ start: "2026-10-13T13:00:00Z", initialLast: { [SERIES]: 41 } });
    // ARCA caído de varias formas: HTTP 503, timeout y error 502 de WSFE.
    const fails = [HTTP_503, { timeout: true as const }, { xml: F.ULTIMO_ERR("502", "Error interno de aplicacion") }];
    for (let i = 0; i < 10; i++) b.arca.enqueue("FECompUltimoAutorizado", fails[i % 3]!);
    const id = b.sell();
    const t0 = b.now();

    await b.runUntilSettled(30);
    const d = b.get(id);
    expect(d).toMatchObject({ status: "requiere_accion", attempts: 10, cbte_nro: null, cae: null });
    expect(d.dead_letter_at).toBe(t0 + (1 + 2 + 4 + 8 + 16 + 32 + 60 + 60 + 60) * MIN);
    const evs = b.events.filter((e) => e.doc === id);
    expect(evs.map((e) => e.outcome)).toEqual([...Array(9).fill("reintentar"), "dead_letter"]);
    expect(evs.map((e) => e.error_code)).toEqual(["sin_respuesta", "sin_respuesta", "502", "sin_respuesta", "sin_respuesta", "502", "sin_respuesta", "sin_respuesta", "502", "sin_respuesta"]);
    expect(b.calls("FECAESolicitar")).toBe(0);

    // ARCA vuelve: el dead-letter no se reintenta solo (lo reprocesa una persona).
    b.advance(24 * 60 * MIN);
    expect((await b.tick()).processed).toHaveLength(0);
    expect(b.arca.last.get(SERIES)).toBe(41);
  });

  it("CAEA habilitado con ARCA caído de forma cierta: sale por CAEA y se informa después", async () => {
    const b = createBench({
      start: "2026-10-18T13:00:00Z",
      initialLast: { [SERIES]: 41 },
      caea: { pto_vta: 90, caea: "31423456789012", desde: "2026-10-16", hasta: "2026-10-31" },
    });
    // WSFE caído: el último autorizado no contesta (antes de pedir CAE: cierto)
    // y el primer informe también falla.
    b.arca.enqueue("FECompUltimoAutorizado", { timeout: true });
    b.arca.enqueue("FECAEARegInformativo", HTTP_503);
    const id = b.sell();

    const r1 = await b.tick();
    expect(r1.processed[0]).toMatchObject({ outcome: "caea", detail: "sin_respuesta" });
    expect(r1.informed).toEqual([{ id, outcome: "reintentar" }]);
    expect(b.get(id)).toMatchObject({ status: "aprobado", emission_type: "CAEA", pto_vta: 90, cbte_nro: 1, cae: "31423456789012", cbte_fch: "2026-10-18", inform_status: "pendiente" });
    expect(b.get(id).qr_url).toContain("https://www.afip.gob.ar/fe/qr/");
    expect(b.calls("FECAESolicitar")).toBe(0);

    // ARCA vuelve: el informe sale en la vuelta siguiente y una venta nueva va por CAE normal.
    const c = b.sell();
    await b.runUntilSettled();
    expect(b.get(id)).toMatchObject({ inform_status: "informado", inform_attempts: 2 });
    expect(b.arca.informed.get("90-6-1")).toBe(1);
    expect(b.get(c)).toMatchObject({ status: "aprobado", emission_type: "CAE", pto_vta: 3, cbte_nro: 42 });
    // El CAEA no consumió número de la serie CAE.
    expect(b.arca.last.get(SERIES)).toBe(42);
  });

  it("timeout del FECAESolicitar con CAEA habilitado: incierto, no sale por CAEA (nunca dos comprobantes por una venta)", async () => {
    const b = createBench({
      start: "2026-10-18T13:00:00Z",
      initialLast: { [SERIES]: 41 },
      caea: { pto_vta: 90, caea: "31423456789012", desde: "2026-10-16", hasta: "2026-10-31" },
    });
    b.arca.enqueue("FECAESolicitar", { timeout: true, commit: true });
    b.arca.enqueue("FECompUltimoAutorizado", { xml: F.ULTIMO(41) }); // la del primer intento
    b.arca.enqueue("FECompUltimoAutorizado", { timeout: true }); // la recuperación tampoco contesta
    const id = b.sell();

    await b.tick();
    await b.runUntilSettled();
    expect(b.get(id)).toMatchObject({ status: "aprobado", emission_type: "CAE", cbte_nro: 42 });
    expect(b.docs.filter((d) => d.emission_type === "CAEA")).toHaveLength(0);
    expect(b.arca.issued.size).toBe(1);
  });
});

describe("modo --chaos del runner (FIS-008)", () => {
  it("sin --chaos usa los timeouts de la Edge", () => {
    expect(wsfeTimeoutsFromArgs([])).toEqual({ ...DEFAULT_TIMEOUTS, chaos: false });
  });

  it("--chaos acorta el pedido de CAE y deja margen a las consultas", () => {
    const t = wsfeTimeoutsFromArgs(["--chaos"]);
    expect(t).toEqual({ ...CHAOS_TIMEOUTS, chaos: true });
    expect(t.emitTimeoutMs).toBeLessThan(t.queryTimeoutMs);
    expect(wsfeTimeoutsFromArgs(["--chaos", "--chaos-emit-ms=120"]).emitTimeoutMs).toBe(120);
  });

  it("rechaza un timeout absurdo", () => {
    expect(() => wsfeTimeoutsFromArgs(["--chaos", "--chaos-emit-ms=5"])).toThrow(/entre 50/);
    expect(() => wsfeTimeoutsFromArgs(["--chaos", "--chaos-emit-ms=90000"])).toThrow(/entre 50/);
  });
});
