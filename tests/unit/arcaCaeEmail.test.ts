// @vitest-environment node
// FIS-003 (ADR-244): reenvío del comprobante con CAE. El worker con una base
// falsa, un ARCA falso (fixtures) y un mailer falso: se manda una sola vez y
// nunca con el flag apagado. FIS-071: el worker encola y el barrido manda. La cola falsa reproduce las reglas de
// arca_cae_email_enqueue (la real la prueba tests/integration/rls-arca.test.ts).
import { describe, expect, it } from "vitest";
import { createWsfeClient, type FetchLike } from "@/supabase/functions/_shared/arca/client";
import { processDocument, type Snapshot, type WorkerDeps } from "@/supabase/functions/_shared/arca/worker";
import {
  buildCaeEmail,
  cbteLabel,
  enqueueOnCae,
  safeArcaUrl,
  sweepCaeEmails,
  type CaeEmailPayload,
  type CaeSweepDeps,
  type EnqueueResult,
} from "@/supabase/functions/_shared/arca/caeEmail";
import * as F from "../fixtures/arcaSoap";

const NOW = new Date("2026-10-13T13:00:00Z");

function snap(over: Partial<Snapshot["document"]> = {}): Snapshot {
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
  };
}

function fakeArca(routes: Record<string, string | string[]>): FetchLike {
  return async (_url, init) => {
    const op = (init.headers.SOAPAction ?? "").replace(/"/g, "").split("/").pop() ?? "";
    let r = routes[op];
    if (Array.isArray(r)) r = r.length > 1 ? (r.shift() as string) : (r[0] as string);
    if (r === undefined) throw new Error(`sin fixture para ${op}`);
    return { status: 200, text: async () => r as string };
  };
}

/** Base + cola + mailer falsos. `doc` es la fila de fiscal_documents. */
function world(opts: { flag: boolean; emailedAt: string | null; to?: string | null; environment?: string; sendFails?: boolean }) {
  const doc: { status: string; cae: string | null; approved_at: string | null; cbte_nro: number | null; qr_url: string | null } = {
    status: "enviando",
    cae: null,
    approved_at: null,
    cbte_nro: null,
    qr_url: null,
  };
  const events: { action: string; outcome: string; key?: string }[] = [];
  const queue: { id: string; to: string; status: string; p?: CaeEmailPayload }[] = [];
  const sent: CaeEmailPayload[] = [];

  // Espejo de arca_cae_email_enqueue.
  const enqueue = async (id: string): Promise<EnqueueResult> => {
    if (doc.status !== "aprobado" || !doc.cae) return { queued: false, reason: "no_aprobado" };
    if ((opts.environment ?? "produccion") !== "produccion") return { queued: false, reason: "homologacion" };
    if (!opts.flag) return { queued: false, reason: "flag_apagado" };
    const to = opts.to === undefined ? "cliente@example.com" : opts.to;
    if (!opts.emailedAt || !to) return { queued: false, reason: "sin_envio_previo" };
    if (opts.emailedAt >= (doc.approved_at ?? NOW.toISOString())) return { queued: false, reason: "enviado_con_cae" };
    const key = `cae:${id}`;
    if (events.some((e) => e.action === "email_cae" && e.outcome === "encolado" && e.key === key)) {
      return { queued: false, reason: "duplicado" };
    }
    events.push({ action: "email_cae", outcome: "encolado", key });
    const emailId = `mail-${queue.length + 1}`;
    const row: (typeof queue)[number] = { id: emailId, to, status: "pending" };
    queue.push(row);
    const r: EnqueueResult = {
      queued: true,
      email_id: emailId,
      idempotency_key: key,
      document_id: id,
      tenant_id: "t1",
      sale_id: "s1",
      sale_number: 45,
      to,
      cbte_letter: "B",
      cbte_tipo: 6,
      pto_vta: 3,
      cbte_nro: doc.cbte_nro,
      cbte_fch: "2026-10-13",
      imp_total: 121,
      cae: doc.cae,
      cae_vto: "2026-10-23",
      qr_url: doc.qr_url,
    };
    const { queued: _q, ...p } = r;
    row.p = p;
    return r;
  };

  // Un solo ARCA falso por mundo: la segunda pasada (recuperación) ve el 12 ya autorizado.
  const arca = fakeArca({
    FECompUltimoAutorizado: [F.ULTIMO(11), F.ULTIMO(12)],
    FECAESolicitar: F.CAE_APROBADO(12),
    FECompConsultar: F.CONSULTA(12, "76412345678901", "121"),
  });

  // Barrido: toma los 'pending' (espejo simple de arca_cae_email_claim).
  const mail: CaeSweepDeps = {
    claim: async (limit) => {
      const due = queue.filter((q) => q.status === "pending" && q.p).slice(0, limit);
      for (const q of due) q.status = "leased";
      return due.map((q) => ({ ...q.p!, attempt: 1 }));
    },
    send: async (p) => {
      if (opts.sendFails) throw new Error("smtp_send_timeout");
      sent.push(p);
    },
    finish: async (p, r) => {
      const row = queue.find((q) => q.id === p.email_id)!;
      row.status = r.ok ? "sent" : "failed";
      events.push({ action: "email_cae", outcome: r.ok ? "enviado" : "fallido", key: p.idempotency_key });
    },
  };

  const deps: WorkerDeps = {
    now: () => NOW,
    auth: async () => ({ ok: true, auth: { token: "T", sign: "S", cuit: "30500000003" } }),
    wsfe: () =>
      createWsfeClient({
        fetch: arca,
        endpoints: { wsaa: "http://localhost/wsaa", wsfe: "http://localhost/wsfe" },
      }),
    cuitFor: () => "30500000003",
    db: {
      snapshot: async () => snap({ cbte_nro: doc.cbte_nro, environment: (opts.environment ?? "produccion") as "produccion" }),
      markSending: async (_id, p) => void (doc.cbte_nro = p.cbte_nro as number),
      applyResult: async (_id, p) => {
        if (p.outcome === "aprobado") {
          doc.status = "aprobado";
          doc.cae = String(p.cae);
          doc.cbte_nro = p.cbte_nro as number;
          doc.qr_url = String(p.qr_url);
          doc.approved_at = NOW.toISOString();
        }
      },
      caeaIssue: async () => null,
      setQr: async () => undefined,
      informResult: async () => undefined,
      logEvent: async () => undefined,
    },
    afterApproved: (id) => enqueueOnCae({ enqueue }, id),
  };
  const sweep = () => sweepCaeEmails(mail, { deadline: Date.now() + 60_000 });
  return { deps, doc, events, queue, sent, sweep };
}

const BEFORE = "2026-10-13T12:31:00Z"; // email provisorio, antes del CAE

describe("FIS-003 · reenvío con CAE desde el worker", () => {
  it("aprobar deja 1 email en la cola y lo manda; aprobarlo otra vez no deja otro", async () => {
    const w = world({ flag: true, emailedAt: BEFORE });
    expect((await processDocument(w.deps, "doc-1")).outcome).toBe("aprobado");
    expect(w.queue).toMatchObject([{ id: "mail-1", status: "pending" }]);
    expect(w.sent).toHaveLength(0);
    await w.sweep();
    expect(w.queue).toMatchObject([{ id: "mail-1", to: "cliente@example.com", status: "sent" }]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({ idempotency_key: "cae:doc-1", cae: "76412345678901", cbte_nro: 12 });
    // Recuperación del mismo documento (vuelve a pasar por arca_apply_result).
    expect((await processDocument(w.deps, "doc-1", true)).outcome).toBe("recuperado");
    await w.sweep();
    expect(w.queue).toHaveLength(1);
    expect(w.sent).toHaveLength(1);
    expect(w.events.map((e) => e.outcome)).toEqual(["encolado", "enviado"]);
  });

  it("con el flag apagado no se encola ni se manda", async () => {
    const w = world({ flag: false, emailedAt: BEFORE });
    expect((await processDocument(w.deps, "doc-1")).outcome).toBe("aprobado");
    await w.sweep();
    expect(w.queue).toHaveLength(0);
    expect(w.sent).toHaveLength(0);
  });

  it("sin email previo, o con el comprobante ya enviado con CAE, no reenvía", async () => {
    const none = world({ flag: true, emailedAt: null });
    await processDocument(none.deps, "doc-1");
    await none.sweep();
    expect(none.sent).toHaveLength(0);
    const after = world({ flag: true, emailedAt: "2026-10-13T13:05:00Z" });
    await processDocument(after.deps, "doc-1");
    await after.sweep();
    expect(after.sent).toHaveLength(0);
  });

  it("homologación: un CAE de prueba nunca va al cliente", async () => {
    const w = world({ flag: true, emailedAt: BEFORE, environment: "homologacion" });
    await processDocument(w.deps, "doc-1");
    await w.sweep();
    expect(w.sent).toHaveLength(0);
  });

  it("si el envío falla queda 'failed' con su evento y la factura sale aprobada igual", async () => {
    const w = world({ flag: true, emailedAt: BEFORE, sendFails: true });
    expect((await processDocument(w.deps, "doc-1")).outcome).toBe("aprobado");
    await w.sweep();
    expect(w.queue[0]?.status).toBe("failed");
    expect(w.events.map((e) => e.outcome)).toEqual(["encolado", "fallido"]);
  });

  it("un error de la cola (p. ej. sin la migración) nunca rompe la aprobación", async () => {
    const w = world({ flag: true, emailedAt: BEFORE });
    const deps: WorkerDeps = {
      ...w.deps,
      afterApproved: (id) =>
        enqueueOnCae(
          {
            enqueue: async () => {
              throw new Error("function arca_cae_email_enqueue does not exist");
            },
          },
          id,
        ),
    };
    expect((await processDocument(deps, "doc-1")).outcome).toBe("aprobado");
    const thrower: WorkerDeps = { ...w.deps, afterApproved: async () => Promise.reject(new Error("boom")) };
    expect((await processDocument(thrower, "doc-1", true)).outcome).toBe("recuperado");
  });

  it("una nota de crédito no dispara el reenvío", async () => {
    let calls = 0;
    const w = world({ flag: true, emailedAt: BEFORE });
    const deps: WorkerDeps = {
      ...w.deps,
      db: { ...w.deps.db, snapshot: async () => ({ ...snap(), document: { ...snap().document, origin: "return" }, return_total: 121 }) },
      afterApproved: async () => void calls++,
    };
    await processDocument(deps, "doc-1");
    expect(calls).toBe(0);
  });
});

describe("FIS-003 · contenido del email", () => {
  const p: CaeEmailPayload = {
    email_id: "m1",
    idempotency_key: "cae:d1",
    document_id: "d1",
    tenant_id: "t1",
    sale_id: "s1",
    sale_number: 45,
    to: "cliente@example.com",
    cbte_letter: "b",
    cbte_tipo: 6,
    pto_vta: 3,
    cbte_nro: 12,
    cbte_fch: "2026-10-13",
    imp_total: "1234.5",
    cae: "76412345678901",
    cae_vto: "2026-10-23",
    qr_url: "https://www.afip.gob.ar/fe/qr/?p=abc",
  };

  it("datos de la factura y enlace de verificación de ARCA, con el nombre escapado", () => {
    const m = buildCaeEmail(p, { name: 'Kiosco <b>"Lu"</b>', accent: "#ff0000", logoUrl: null });
    expect(cbteLabel(p)).toBe("Factura B 0003-00000012");
    expect(m.subject).toContain("Factura B 0003-00000012");
    expect(m.html).toContain("76412345678901");
    expect(m.html).toContain("13/10/2026");
    expect(m.html).toContain("23/10/2026");
    expect(m.html).toContain("1.234,50");
    expect(m.html).toContain('href="https://www.afip.gob.ar/fe/qr/?p=abc"');
    expect(m.html).not.toContain("<b>");
    expect(m.text).toContain("CAE: 76412345678901");
  });

  it("sólo enlaza a ARCA: cualquier otro dominio o http se descarta", () => {
    expect(safeArcaUrl("https://www.afip.gob.ar/fe/qr/?p=1")).toBe("https://www.afip.gob.ar/fe/qr/?p=1");
    expect(safeArcaUrl("http://www.afip.gob.ar/fe/qr/")).toBeNull();
    expect(safeArcaUrl("https://afip.gob.ar.evil.com/")).toBeNull();
    expect(safeArcaUrl("javascript:alert(1)")).toBeNull();
    const m = buildCaeEmail({ ...p, qr_url: "https://evil.example/x" }, { name: "Kiosco" });
    expect(m.html).not.toContain("evil.example");
    expect(m.html).not.toContain("Verificar en ARCA");
  });
});
