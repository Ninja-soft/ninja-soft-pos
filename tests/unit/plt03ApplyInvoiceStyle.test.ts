// @vitest-environment node
// PLT-03 · H88 (ADR-322): aplicar desde el chat la propuesta de diseño que armó
// la IA. Se prueba el núcleo server-side (_shared/aiApplyInvoiceStyle.ts) con
// dependencias falsas y el adaptador de supabase-js con un cliente mockeado.
// Sin llamadas a un LLM ni a la base.
import { describe, expect, it, vi } from "vitest";
import {
  AI_APPLY_AUDIT_ACTION,
  applyPendingInvoiceStyle,
  parseApplyRequest,
  supabaseApplyDeps,
  type ApplyDeps,
} from "@/supabase/functions/_shared/aiApplyInvoiceStyle";
import {
  newPendingAction,
  pendingActionStatus,
  resolvePendingActionSecret,
  signPendingAction,
} from "@/supabase/functions/_shared/aiPendingAction";
import { applyInvoiceStyleRequest, parsePendingInvoiceStyleAction } from "@/lib/invoices/aiProposal";
import { buildInvoiceStyleProposal } from "@/supabase/functions/_shared/invoiceStyle";

const NOW = Date.parse("2027-01-01T12:00:00Z");
const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";
const OTHER_USER = "44444444-4444-4444-8444-444444444444";
const MSG = "55555555-5555-4555-8555-555555555555";
const PATCH = { logo_mode: "none", font_family: "serif" };

async function signed(opts: { tenant?: string; user?: string; patch?: Record<string, unknown>; now?: number } = {}) {
  const secret = await resolvePendingActionSecret("srk-de-prueba");
  const payload = newPendingAction(
    {
      kind: "invoice_style",
      proposal_id: crypto.randomUUID(),
      tenant_id: opts.tenant ?? TENANT,
      user_id: opts.user ?? USER,
      patch: opts.patch ?? PATCH,
    },
    opts.now ?? NOW,
  );
  const sig = await signPendingAction(payload, secret);
  const request = { kind: payload.kind, proposal_id: payload.proposal_id, patch: payload.patch, expires_at: payload.expires_at, sig };
  return { secret, payload, sig, request };
}

/** Dependencias falsas con estado (la "base"). */
function fakeDeps(
  secret: Uint8Array,
  request: { proposal_id: string; patch: Record<string, unknown>; expires_at: string },
  over: Partial<ApplyDeps> & { stored?: boolean; applied?: boolean; writeError?: string | null; rows?: number } = {},
) {
  const state = {
    summary: {
      tools: ["propose_invoice_style"],
      invoice_style_proposal: {
        proposal_id: request.proposal_id,
        patch: request.patch,
        blocked_fields: [],
        needs_pro: false,
        expires_at: request.expires_at,
        applied: over.applied ?? false,
      },
    } as Record<string, unknown>,
    style: { a4_model: "clasico", legends: "" } as unknown,
    writes: [] as unknown[],
    audits: [] as unknown[],
  };
  const deps: ApplyDeps = {
    tenantId: TENANT,
    userId: USER,
    secret,
    now: NOW + 60_000,
    canEdit: vi.fn(async () => true),
    findProposal: vi.fn(async () => (over.stored === false ? null : { messageId: MSG, toolSummary: state.summary })),
    claim: vi.fn(async (_id, _pid, next) => {
      const e = state.summary.invoice_style_proposal as { applied: boolean };
      if (e.applied) return false;
      state.summary = next;
      return true;
    }),
    release: vi.fn(async (_id, prev) => {
      state.summary = prev;
    }),
    readStyle: vi.fn(async () => ({ exists: true, style: state.style })),
    writeStyle: vi.fn(async (style) => {
      if (over.writeError) return { rows: 0, error: over.writeError };
      state.writes.push(style);
      state.style = style;
      return { rows: over.rows ?? 1, error: null };
    }),
    audit: vi.fn(async (row) => {
      state.audits.push(row);
      return true;
    }),
    ...over,
  };
  return { deps, state };
}

describe("pendingActionStatus", () => {
  it("ok, firma mala y vencida", async () => {
    const { secret, payload, sig } = await signed();
    expect(await pendingActionStatus(payload, sig, secret, NOW)).toBe("ok");
    expect(await pendingActionStatus({ ...payload, patch: { a4_model: "moderno" } }, sig, secret, NOW)).toBe("bad_signature");
    expect(await pendingActionStatus(payload, "x".repeat(43), secret, NOW)).toBe("bad_signature");
    expect(await pendingActionStatus(payload, sig, secret, NOW + 11 * 60_000)).toBe("expired");
    // Falsificada Y vencida: gana la firma.
    expect(await pendingActionStatus({ ...payload, tenant_id: OTHER_TENANT }, sig, secret, NOW + 11 * 60_000)).toBe(
      "bad_signature",
    );
  });
});

describe("applyPendingInvoiceStyle", () => {
  it("firma válida: escribe el patch con el cliente del usuario, marca applied y audita", async () => {
    const { secret, request } = await signed();
    const { deps, state } = fakeDeps(secret, request);
    const out = await applyPendingInvoiceStyle(request, deps);
    expect(out.status).toBe(200);
    expect(out.body.ok).toBe(true);
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0]).toMatchObject({ a4_model: "clasico", logo_mode: "none", font_family: "serif" });
    expect((state.summary.invoice_style_proposal as { applied: boolean; applied_by: string })).toMatchObject({
      applied: true,
      applied_by: USER,
    });
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]).toMatchObject({
      action: AI_APPLY_AUDIT_ACTION,
      tenant_id: TENANT,
      actor_user_id: USER,
      entity_type: "tenant_branding",
    });
  });

  it("firma mala: 403 y no toca nada", async () => {
    const { secret, request } = await signed();
    const { deps, state } = fakeDeps(secret, request);
    const out = await applyPendingInvoiceStyle({ ...request, patch: { ...request.patch, a4_model: "moderno" } }, deps);
    expect(out).toMatchObject({ status: 403, body: { error: "invalid_signature" } });
    expect(deps.findProposal).not.toHaveBeenCalled();
    expect(state.writes).toHaveLength(0);
    expect(state.audits).toHaveLength(0);
  });

  it("vencida: 410 y no escribe", async () => {
    const { secret, request } = await signed();
    const { deps, state } = fakeDeps(secret, request, { now: NOW + 11 * 60_000 });
    const out = await applyPendingInvoiceStyle(request, deps);
    expect(out).toMatchObject({ status: 410, body: { error: "proposal_expired" } });
    expect(state.writes).toHaveLength(0);
  });

  it("repetida: la segunda vez es 409 already_applied (un solo uso)", async () => {
    const { secret, request } = await signed();
    const { deps, state } = fakeDeps(secret, request);
    expect((await applyPendingInvoiceStyle(request, deps)).status).toBe(200);
    const again = await applyPendingInvoiceStyle(request, deps);
    expect(again).toMatchObject({ status: 409, body: { error: "already_applied" } });
    expect(state.writes).toHaveLength(1);
    expect(state.audits).toHaveLength(1);
  });

  it("carrera: si el CAS pierde, 409 y no escribe", async () => {
    const { secret, request } = await signed();
    const { deps, state } = fakeDeps(secret, request, { claim: vi.fn(async () => false) });
    const out = await applyPendingInvoiceStyle(request, deps);
    expect(out).toMatchObject({ status: 409, body: { error: "already_applied" } });
    expect(state.writes).toHaveLength(0);
  });

  it("de otro negocio o de otra persona: la firma no verifica en esta sesión", async () => {
    for (const other of [{ tenant: OTHER_TENANT }, { user: OTHER_USER }]) {
      const { secret, request } = await signed(other);
      const { deps, state } = fakeDeps(secret, request);
      const out = await applyPendingInvoiceStyle(request, deps);
      expect(out).toMatchObject({ status: 403, body: { error: "invalid_signature" } });
      expect(state.writes).toHaveLength(0);
    }
  });

  it("sin config.edit: 403 antes de buscar la propuesta", async () => {
    const { secret, request } = await signed();
    const { deps } = fakeDeps(secret, request, { canEdit: vi.fn(async () => false) });
    const out = await applyPendingInvoiceStyle(request, deps);
    expect(out).toMatchObject({ status: 403, body: { error: "forbidden" } });
    expect(deps.findProposal).not.toHaveBeenCalled();
  });

  it("no está en el historial propio: 404", async () => {
    const { secret, request } = await signed();
    const { deps } = fakeDeps(secret, request, { stored: false });
    expect(await applyPendingInvoiceStyle(request, deps)).toMatchObject({ status: 404 });
  });

  it("el trigger de plan rechaza: 403 feature_not_in_plan y libera la marca", async () => {
    const { secret, request } = await signed();
    const { deps, state } = fakeDeps(secret, request, { writeError: "feature_not_in_plan: tickets_pro" });
    const out = await applyPendingInvoiceStyle(request, deps);
    expect(out).toMatchObject({ status: 403, body: { error: "feature_not_in_plan" } });
    expect((state.summary.invoice_style_proposal as { applied: boolean }).applied).toBe(false);
    expect(deps.release).toHaveBeenCalledTimes(1);
    expect(state.audits).toHaveLength(0);
  });

  it("RLS no deja actualizar (0 filas): 403 y libera", async () => {
    const { secret, request } = await signed();
    const { deps, state } = fakeDeps(secret, request, { rows: 0 });
    expect(await applyPendingInvoiceStyle(request, deps)).toMatchObject({ status: 403, body: { error: "forbidden" } });
    expect((state.summary.invoice_style_proposal as { applied: boolean }).applied).toBe(false);
  });

  it("pedido mal formado: 400", async () => {
    const { secret, request } = await signed();
    const { deps } = fakeDeps(secret, request);
    for (const bad of [null, "x", { ...request, kind: "otra" }, { ...request, proposal_id: "no-uuid" }, { ...request, patch: { hack: 1 } }]) {
      expect((await applyPendingInvoiceStyle(bad, deps)).status).toBe(400);
    }
    expect(parseApplyRequest(request)).not.toBeNull();
  });
});

describe("supabaseApplyDeps (adaptador)", () => {
  function chain(result: unknown) {
    const calls: [string, unknown[]][] = [];
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "limit", "update", "insert"]) {
      q[m] = (...a: unknown[]) => {
        calls.push([m, a]);
        return q;
      };
    }
    q.maybeSingle = async () => result;
    q.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
    return { q, calls };
  }

  it("busca con el cliente del usuario, marca con CAS y escribe branding con el usuario", async () => {
    const find = chain({ data: { id: MSG, tool_summary: { invoice_style_proposal: { proposal_id: "p" } } }, error: null });
    const cas = chain({ data: [{ id: MSG }], error: null });
    const write = chain({ data: [{ tenant_id: TENANT }], error: null });
    const userFrom = vi.fn((t: string) => (t === "ai_messages" ? find.q : write.q));
    const adminFrom = vi.fn((_t: string) => cas.q);
    const deps = supabaseApplyDeps({ from: adminFrom }, { from: userFrom }, {
      tenantId: TENANT,
      userId: USER,
      secret: new Uint8Array(32),
      canEdit: async () => true,
    });
    expect(await deps.findProposal("p")).toMatchObject({ messageId: MSG });
    expect(userFrom).toHaveBeenCalledWith("ai_messages");
    expect(await deps.claim(MSG, "p", {})).toBe(true);
    expect(cas.calls).toContainEqual(["eq", ["tool_summary->invoice_style_proposal->>applied", "false"]]);
    expect(cas.calls).toContainEqual(["eq", ["tenant_id", TENANT]]);
    expect(await deps.writeStyle({} as never, true)).toEqual({ rows: 1, error: null });
    expect(userFrom).toHaveBeenCalledWith("tenant_branding");
    // admin nunca escribe tenant_branding.
    expect(adminFrom.mock.calls.every(([t]) => t !== "tenant_branding")).toBe(true);
  });

  it("CAS sin filas = ya aplicada", async () => {
    const cas = chain({ data: [], error: null });
    const deps = supabaseApplyDeps({ from: () => cas.q }, { from: () => cas.q }, {
      tenantId: TENANT,
      userId: USER,
      secret: new Uint8Array(32),
      canEdit: async () => true,
    });
    expect(await deps.claim(MSG, "p", {})).toBe(false);
  });
});

describe("cliente: cuerpo del pedido de aplicar", () => {
  it("sólo manda los campos firmados", async () => {
    const p = buildInvoiceStyleProposal({ model: "clasico", show_logo: false }, {}, "#2563EB", { pro: false, unbranded: false });
    const a = parsePendingInvoiceStyleAction({
      kind: "invoice_style",
      proposal_id: "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f",
      patch: p.patch,
      expires_at: new Date(NOW + 600_000).toISOString(),
      sig: "s".repeat(43),
      preview: { ...p, brand: null },
    })!;
    const body = applyInvoiceStyleRequest(a);
    expect(body.action).toBe("apply_pending_action");
    expect(Object.keys(body.pending_action).sort()).toEqual(["expires_at", "kind", "patch", "proposal_id", "sig"]);
  });
});
