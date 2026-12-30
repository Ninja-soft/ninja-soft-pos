// @vitest-environment node
// FIS-071: huecos del reenvío del comprobante con CAE (FIS-003 · ADR-244).
//   1. un envío fallido no se reintentaba;
//   2. si la Edge moría, el email quedaba 'pending' para siempre;
//   3. carrera con send_receipt_email (dos emails o ninguno);
//   4. un comprobante CAEA (contingencia) no disparaba el reenvío;
//   5. un SMTP colgado se comía hasta 25 s del tick de arca_wsfe.
// Lo del lado TS (barrido, timeout, enganche CAEA, sello de send_receipt_email)
// se prueba acá con una cola falsa que reproduce arca_cae_email_claim /
// arca_cae_email_finish; las reglas reales (lease, backoff, tope, guarda contra
// send_receipt_email) las prueba tests/integration/rls-arca.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createWsfeClient, type FetchLike } from "@/supabase/functions/_shared/arca/client";
import { processDocument, type Snapshot, type WorkerDeps } from "@/supabase/functions/_shared/arca/worker";
import {
  CAE_EMAIL_MAX_ATTEMPTS,
  buildCaeEmail,
  caeEmailBackoffMinutes,
  enqueueOnCae,
  sweepCaeEmails,
  type CaeEmailPayload,
  type CaeSweepDeps,
} from "@/supabase/functions/_shared/arca/caeEmail";
import * as F from "../fixtures/arcaSoap";

const T0 = Date.parse("2026-10-13T13:00:00Z");

function payload(over: Partial<CaeEmailPayload> = {}): CaeEmailPayload {
  return {
    email_id: "mail-1",
    idempotency_key: "cae:doc-1",
    document_id: "doc-1",
    tenant_id: "t1",
    sale_id: "s1",
    sale_number: 45,
    to: "cliente@example.com",
    cbte_letter: "B",
    cbte_tipo: 6,
    pto_vta: 3,
    cbte_nro: 12,
    cbte_fch: "2026-10-13",
    imp_total: 121,
    cae: "76412345678901",
    cae_vto: "2026-10-23",
    qr_url: null,
    emission_type: "CAE",
    ...over,
  };
}

/** Espejo de la cola SQL: lease, backoff y tope de intentos. */
function queue(rows: CaeEmailPayload[], clock: { now: number }) {
  const LEASE = 120_000;
  const state = rows.map((p) => ({
    p,
    status: "pending" as "pending" | "sent" | "failed",
    attempts: 0,
    next: clock.now as number | null,
    error: null as string | null,
  }));
  const finished: { id: string; attempt: number; ok: boolean }[] = [];
  const deps: Omit<CaeSweepDeps, "send"> = {
    claim: async (limit) => {
      const out: CaeEmailPayload[] = [];
      for (const r of state) {
        if (out.length >= limit) break;
        const due = r.next !== null && r.next <= clock.now && r.attempts < CAE_EMAIL_MAX_ATTEMPTS;
        if ((r.status === "pending" || r.status === "failed") && due) {
          r.status = "pending";
          r.attempts += 1;
          r.next = clock.now + LEASE;
          out.push({ ...r.p, attempt: r.attempts });
        }
      }
      return out;
    },
    finish: async (p, res) => {
      const r = state.find((x) => x.p.email_id === p.email_id)!;
      finished.push({ id: p.email_id, attempt: p.attempt ?? 0, ok: res.ok });
      if (p.attempt !== r.attempts || r.status !== "pending") return; // lease perdido
      if (res.ok) {
        r.status = "sent";
        r.next = null;
      } else {
        r.status = "failed";
        r.error = res.error;
        r.next = r.attempts >= CAE_EMAIL_MAX_ATTEMPTS ? null : clock.now + caeEmailBackoffMinutes(r.attempts) * 60_000;
      }
    },
  };
  return { deps, state, finished };
}

describe("FIS-071 · gap 1: un envío fallido se reintenta con backoff y tope", () => {
  it("falla, espera el backoff y sale en el próximo barrido", async () => {
    const clock = { now: T0 };
    const q = queue([payload()], clock);
    let fail = true;
    const sent: string[] = [];
    const deps: CaeSweepDeps = {
      ...q.deps,
      send: async (p) => {
        if (fail) throw new Error("smtp 421");
        sent.push(p.email_id);
      },
    };
    expect(await sweepCaeEmails(deps, { deadline: T0 + 40_000, now: () => clock.now })).toMatchObject({ claimed: 1, sent: 0, failed: 1 });
    expect(q.state[0]).toMatchObject({ status: "failed", attempts: 1, error: "smtp 421" });
    // Antes del backoff no se toma.
    expect((await sweepCaeEmails(deps, { deadline: T0 + 40_000, now: () => clock.now })).claimed).toBe(0);
    clock.now += caeEmailBackoffMinutes(1) * 60_000;
    fail = false;
    expect(await sweepCaeEmails(deps, { deadline: clock.now + 40_000, now: () => clock.now })).toMatchObject({ claimed: 1, sent: 1 });
    expect(q.state[0]).toMatchObject({ status: "sent", attempts: 2 });
    expect(sent).toEqual(["mail-1"]);
  });

  it("backoff creciente y acotado; agotados los intentos queda 'failed' para siempre", async () => {
    const mins = [1, 2, 3, 4].map(caeEmailBackoffMinutes);
    for (let i = 1; i < mins.length; i++) expect(mins[i]!).toBeGreaterThan(mins[i - 1]!);
    expect(caeEmailBackoffMinutes(99)).toBe(caeEmailBackoffMinutes(CAE_EMAIL_MAX_ATTEMPTS));
    expect(CAE_EMAIL_MAX_ATTEMPTS).toBeGreaterThanOrEqual(3);
    expect(CAE_EMAIL_MAX_ATTEMPTS).toBeLessThanOrEqual(10);
    const clock = { now: T0 };
    const q = queue([payload()], clock);
    const deps: CaeSweepDeps = { ...q.deps, send: async () => Promise.reject(new Error("down")) };
    for (let i = 0; i < CAE_EMAIL_MAX_ATTEMPTS + 3; i++) {
      await sweepCaeEmails(deps, { deadline: clock.now + 40_000, now: () => clock.now });
      clock.now += 24 * 3600_000;
    }
    expect(q.state[0]).toMatchObject({ status: "failed", attempts: CAE_EMAIL_MAX_ATTEMPTS, next: null });
  });

  it("un fallo no frena el resto del barrido ni lo hace lanzar", async () => {
    const clock = { now: T0 };
    const q = queue([payload({ email_id: "a" }), payload({ email_id: "b", document_id: "doc-2" })], clock);
    const deps: CaeSweepDeps = {
      ...q.deps,
      send: async (p) => {
        if (p.email_id === "a") throw new Error("rebote");
      },
      finish: async (p, r) => {
        await q.deps.finish(p, r);
        if (p.email_id === "b") throw new Error("finish caído");
      },
    };
    expect(await sweepCaeEmails(deps, { deadline: T0 + 40_000, now: () => clock.now })).toMatchObject({ claimed: 2, sent: 1, failed: 1 });
    const broken: CaeSweepDeps = { ...deps, claim: async () => Promise.reject(new Error("rpc caída")) };
    expect(await sweepCaeEmails(broken, { deadline: T0 + 40_000, now: () => clock.now })).toMatchObject({ claimed: 0, error: "rpc caída" });
  });
});

describe("FIS-071 · gap 2: lease, un 'pending' huérfano se retoma", () => {
  it("si la Edge muere después del claim, al vencer el lease otro barrido lo manda; el cierre viejo no pisa", async () => {
    const clock = { now: T0 };
    const q = queue([payload()], clock);
    const [leased] = await q.deps.claim(1); // la Edge que murió
    expect(leased).toMatchObject({ attempt: 1 });
    const sent: number[] = [];
    const deps: CaeSweepDeps = { ...q.deps, send: async (p) => void sent.push(p.attempt ?? 0) };
    expect((await sweepCaeEmails(deps, { deadline: T0 + 40_000, now: () => clock.now })).claimed).toBe(0);
    clock.now += 121_000;
    expect((await sweepCaeEmails(deps, { deadline: clock.now + 40_000, now: () => clock.now })).sent).toBe(1);
    expect(sent).toEqual([2]);
    await q.deps.finish(leased!, { ok: false, error: "tarde" });
    expect(q.state[0]).toMatchObject({ status: "sent" });
  });
});

describe("FIS-071 · gap 5: el envío no se come el tick de arca_wsfe", () => {
  it("un SMTP colgado corta en el timeout corto y queda para reintentar", async () => {
    const clock = { now: T0 };
    const q = queue([payload()], clock);
    const deps: CaeSweepDeps = { ...q.deps, send: () => new Promise<void>(() => undefined) };
    const t = Date.now();
    const r = await sweepCaeEmails(deps, { deadline: T0 + 40_000, now: () => clock.now, sendTimeoutMs: 50 });
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(r).toMatchObject({ claimed: 1, failed: 1 });
    expect(q.state[0]?.error).toMatch(/timeout/);
  });

  it("el timeout por defecto es corto (mucho menos que los 25 s del SMTP)", async () => {
    const { CAE_EMAIL_SEND_TIMEOUT_MS } = await import("@/supabase/functions/_shared/arca/caeEmail");
    expect(CAE_EMAIL_SEND_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it("sin presupuesto para un envío completo no toma ninguno (no gasta intentos)", async () => {
    const clock = { now: T0 };
    const q = queue([payload()], clock);
    const deps: CaeSweepDeps = { ...q.deps, send: async () => undefined };
    expect(await sweepCaeEmails(deps, { deadline: T0 + 5_000, now: () => clock.now, sendTimeoutMs: 10_000 })).toMatchObject({ claimed: 0 });
    expect(q.state[0]).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("aprobar en el worker sólo encola: el envío no corre dentro del procesamiento del comprobante", async () => {
    const enqueued: string[] = [];
    const w = worker({
      afterApproved: (id) =>
        enqueueOnCae(
          {
            enqueue: async (d) => {
              enqueued.push(d);
              return { queued: true, ...payload({ document_id: d }) };
            },
          },
          id,
        ),
    });
    expect((await processDocument(w.deps, "doc-1")).outcome).toBe("aprobado");
    expect(enqueued).toEqual(["doc-1"]);
    expect(await enqueueOnCae({ enqueue: async () => Promise.reject(new Error("sin migración")) }, "doc-1")).toMatchObject({
      outcome: "omitido",
    });
  });
});

describe("FIS-071 · gap 4: un comprobante CAEA también dispara el reenvío", () => {
  it("emitido en contingencia (CAEA) llama a afterApproved después de dejar el QR", async () => {
    const calls: string[] = [];
    const order: string[] = [];
    const w = worker({
      caea: true,
      afterApproved: async (id) => {
        order.push("after");
        calls.push(id);
      },
      onSetQr: () => order.push("qr"),
    });
    expect((await processDocument(w.deps, "doc-1")).outcome).toBe("caea");
    expect(calls).toEqual(["doc-1"]);
    expect(order).toEqual(["qr", "after"]);
  });

  it("el email de un CAEA dice CAEA, no CAE", () => {
    const m = buildCaeEmail(payload({ emission_type: "CAEA", cae: "21234567890123" }), { name: "Kiosco" });
    expect(m.text).toContain("CAEA: 21234567890123");
    expect(m.text).toContain("Vencimiento del CAEA");
    expect(m.subject).toContain("CAEA");
    const c = buildCaeEmail(payload(), { name: "Kiosco" });
    expect(c.text).toContain("CAE: 76412345678901");
    expect(c.text).not.toContain("CAEA");
  });
});

describe("FIS-071 · gap 3: send_receipt_email sella el envío cuando empieza", () => {
  it("receipt_emailed_at = inicio del envío (antes del SMTP), no el final", () => {
    const src = readFileSync(join(__dirname, "..", "..", "supabase", "functions", "send_receipt_email", "index.ts"), "utf8");
    const start = src.indexOf("const sendStartedAt");
    const firstSend = src.indexOf("await sendViaNinja(");
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(firstSend);
    expect(src).toMatch(/receipt_emailed_at: sendStartedAt/);
    expect(src).not.toMatch(/receipt_emailed_at: new Date\(\)/);
  });
});

// ---------------------------------------------------------------------------
// Worker con base y ARCA falsos (mismo armado que tests/unit/arcaCaeEmail.test.ts)
// ---------------------------------------------------------------------------
function snap(caea: boolean): Snapshot {
  return {
    document: {
      id: "doc-1",
      tenant_id: "t1",
      sale_id: "s1",
      origin: "sale",
      environment: "produccion",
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
    settings: { max_attempts: 10, auth_mode: "propio", caea_enabled: caea, caea_pto_vta: caea ? 9 : null, caea_timeout_seconds: 10 },
  };
}

function worker(o: { caea?: boolean; afterApproved: WorkerDeps["afterApproved"]; onSetQr?: () => void }) {
  const routes: Record<string, string | string[]> = {
    FECompUltimoAutorizado: [F.ULTIMO(11), F.ULTIMO(12)],
    FECAESolicitar: F.CAE_APROBADO(12),
    FECompConsultar: F.CONSULTA(12, "76412345678901", "121"),
  };
  const arca: FetchLike = async (_url, init) => {
    const op = (init.headers.SOAPAction ?? "").replace(/"/g, "").split("/").pop() ?? "";
    let r = routes[op];
    if (Array.isArray(r)) r = r.length > 1 ? (r.shift() as string) : (r[0] as string);
    if (r === undefined) throw new Error(`sin fixture para ${op}`);
    return { status: 200, text: async () => r as string };
  };
  const deps: WorkerDeps = {
    now: () => new Date(T0),
    // Con CAEA, ARCA no responde el acceso: sale por contingencia.
    auth: async () =>
      o.caea
        ? { ok: false, kind: "transient", code: "sin_respuesta", message: "WSAA no respondió" }
        : { ok: true, auth: { token: "T", sign: "S", cuit: "30500000003" } },
    wsfe: () => createWsfeClient({ fetch: arca, endpoints: { wsaa: "http://localhost/wsaa", wsfe: "http://localhost/wsfe" } }),
    cuitFor: () => "30500000003",
    db: {
      snapshot: async () => snap(Boolean(o.caea)),
      markSending: async () => undefined,
      applyResult: async () => undefined,
      caeaIssue: async () =>
        o.caea
          ? ({ caea: "21234567890123", caea_id: "c1", pto_vta: 9, cbte_nro: 1, cbte_fch: "2026-10-13", fch_vig_hasta: "2026-10-31" } as never)
          : null,
      setQr: async () => void o.onSetQr?.(),
      informResult: async () => undefined,
      logEvent: async () => undefined,
    },
    afterApproved: o.afterApproved,
  };
  return { deps };
}
