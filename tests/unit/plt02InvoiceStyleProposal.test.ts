// @vitest-environment node
// PLT-02 · H88 (ADR-321): tool de la IA que PROPONE un diseño de comprobante.
// Sin llamadas a un LLM: se prueba la lógica pura, el handler con el cliente
// mockeado, la firma del pending_action y el esquema Zod del cliente.
import { describe, expect, it, vi } from "vitest";
import * as client from "@/lib/invoices/style";
import { A4_MODELS, TICKET_MODELS } from "@/lib/invoices/models";
import * as server from "@/supabase/functions/_shared/invoiceStyle";
import { aiToolDenied, type AiScope } from "@/supabase/functions/_shared/aiQuery";
import {
  PENDING_ACTION_TTL_MS,
  canonicalJson,
  newPendingAction,
  resolvePendingActionSecret,
  signPendingAction,
  verifyPendingAction,
} from "@/supabase/functions/_shared/aiPendingAction";
import { parsePendingInvoiceStyleAction, proposalExpired } from "@/lib/invoices/aiProposal";

const FREE = { pro: false, unbranded: false };
const PRO = { pro: true, unbranded: true };

const SAMPLES: unknown[] = [
  null,
  {},
  "basura",
  { a4_model: "moderno", ticket_model: "destacado", accent_mode: "custom", accent_custom: "#123456" },
  { a4_model: "nope", accent_mode: "custom", accent_custom: "rojo", logo_mode: "custom", logo_custom_url: "  " },
  { logo_mode: "custom", logo_custom_url: " https://x/logo.png ", legends: "Gracias", show_ninja_seal: false },
  { font_family: "serif", density: "amplia", corners: "square", separators: "none", header_style: "filled" },
  { a4_copies: 2, email_format: "ticket", pos_format: "a4", font_size: "lg", show_photos: true, ticket_photos: true },
  { ticket_model: "simple", trade_name: "x".repeat(300), legends: "y".repeat(900) },
];

describe("_shared/invoiceStyle.ts es espejo de lib/invoices/style.ts", () => {
  it("mismos modelos y mismos modelos Pro", () => {
    expect([...server.A4_MODEL_KEYS]).toEqual(A4_MODELS.map((m) => m.key));
    expect([...server.TICKET_MODEL_KEYS]).toEqual(TICKET_MODELS.map((m) => m.key));
    for (const m of A4_MODELS) expect(server.a4ModelIsPro(m.key), m.key).toBe(m.pro);
    for (const m of TICKET_MODELS) expect(server.ticketModelIsPro(m.key), m.key).toBe(m.pro);
  });

  it("mismos defaults, normalización, needsPro y recorte por plan", () => {
    expect(server.DEFAULT_INVOICE_STYLE).toEqual(client.DEFAULT_INVOICE_STYLE);
    for (const raw of SAMPLES) {
      const s = server.normalizeInvoiceStyle(raw);
      expect(s).toEqual(client.normalizeInvoiceStyle(raw));
      expect(server.invoiceStyleNeedsPro(s)).toBe(client.invoiceStyleNeedsPro(s));
      for (const ent of [FREE, PRO, { pro: true, unbranded: false }]) {
        expect(server.clampInvoiceStyle(s, ent)).toEqual(client.clampInvoiceStyle(s, ent));
      }
    }
  });
});

describe("buildInvoiceStyleProposal", () => {
  it("un acento ilegible sobre papel blanco se ajusta (oscurecido)", () => {
    const p = server.buildInvoiceStyleProposal({ accent: "#FFFDF0" }, {}, "#FF4B22", PRO);
    expect(p.proposal.accent_mode).toBe("custom");
    expect(p.proposal.accent_custom).not.toBe("#FFFDF0");
    expect(server.contrastOnWhite(p.proposal.accent_custom!)).toBeGreaterThanOrEqual(server.MIN_ACCENT_CONTRAST);
    expect(p.adjusted.map((a) => a.field)).toContain("accent");
  });

  it("un acento que no es #rrggbb se ajusta al de la marca", () => {
    const p = server.buildInvoiceStyleProposal({ accent: "rojo fuego" }, {}, "#FF4B22", PRO);
    expect(p.proposal.accent_mode).toBe("brand");
    expect(p.adjusted[0]).toMatchObject({ field: "accent", to: "#FF4B22" });
    expect(p.diff).toEqual([]);
  });

  it("el acento de la marca no pide color propio ni plan Pro", () => {
    const p = server.buildInvoiceStyleProposal({ accent: "#ff4b22" }, {}, "#FF4B22", FREE);
    expect(p.proposal.accent_mode).toBe("brand");
    expect(p.needs_pro).toBe(false);
    expect(p.blocked_fields).toEqual([]);
  });

  it("un modelo Pro sin plan queda en blocked_fields y fuera del patch", () => {
    const p = server.buildInvoiceStyleProposal({ model: "moderno", rounded: false, show_logo: false }, {}, null, FREE);
    expect(p.needs_pro).toBe(true);
    expect(p.blocked_fields).toEqual(expect.arrayContaining(["a4_model", "corners"]));
    expect(p.proposal.a4_model).toBe("moderno");
    expect(p.patch).toEqual({ logo_mode: "none" });
    const model = p.diff.find((d) => d.field === "a4_model")!;
    expect(model).toMatchObject({ from: "clasico", to: "moderno", blocked: true, feature: "tickets_pro" });
  });

  it("con plan Pro todo entra en el patch", () => {
    const p = server.buildInvoiceStyleProposal(
      { model: "minimal", font: "serif", legend: "Gracias por su compra", footer: "Cambios en 30 días" },
      { a4_model: "clasico" },
      null,
      PRO,
    );
    expect(p.blocked_fields).toEqual([]);
    expect(p.patch).toEqual({ a4_model: "minimal", font_family: "serif", legends: "Gracias por su compra\nCambios en 30 días" });
  });

  it("valores desconocidos no cambian nada y se informan", () => {
    const p = server.buildInvoiceStyleProposal({ model: "rococo", font: "comic" }, { a4_model: "moderno" }, null, PRO);
    expect(p.diff).toEqual([]);
    expect(p.adjusted.map((a) => a.field)).toEqual(["model", "font"]);
  });
});

function mockAdmin(row: unknown, feats: Record<string, boolean>) {
  const update = vi.fn();
  const insert = vi.fn();
  const upsert = vi.fn();
  const eq = vi.fn(() => ({ maybeSingle: async () => ({ data: row, error: null }) }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select, update, insert, upsert }));
  const rpc = vi.fn(
    async (_fn: string, a: Record<string, unknown>): Promise<{ data: unknown; error: unknown }> => ({
      data: feats[String(a.p_key)] ?? false,
      error: null,
    }),
  );
  return { admin: { from, rpc }, update, insert, upsert, eq, rpc };
}

describe("handler del tool (cliente mockeado)", () => {
  const OWNER: AiScope = {
    caps: new Set(["config.edit", "sales.view", "products.view"]),
    allStores: true,
  };
  const CASHIER: AiScope = { caps: new Set(["sales.view", "sales.create", "cash.view", "products.view"]), allStores: false };

  it("un cajero no ve el tool; quien edita la config, sí", () => {
    const visible = (s: AiScope) => [server.PROPOSE_INVOICE_STYLE_TOOL].filter((t) => aiToolDenied(t.name, s) === null);
    expect(visible(CASHIER)).toEqual([]);
    expect(aiToolDenied("propose_invoice_style", CASHIER)).toMatch(/permiso/);
    expect(visible(OWNER).map((t) => t.name)).toEqual(["propose_invoice_style"]);
  });

  it("sólo lee (diseño, marca y plan del tenant) y nunca escribe", async () => {
    const m = mockAdmin({ invoice_style: { a4_model: "clasico" }, accent: "#2563EB", logo_url: null }, { tickets_pro: false });
    const out = await server.runProposeInvoiceStyle(m.admin, "t-1", { model: "corporativo", accent: "#2563eb" });
    expect(m.eq).toHaveBeenCalledWith("tenant_id", "t-1");
    expect(m.rpc).toHaveBeenCalledWith("tenant_has_feature_for", { p_tenant: "t-1", p_key: "tickets_pro" });
    expect(m.update).not.toHaveBeenCalled();
    expect(m.insert).not.toHaveBeenCalled();
    expect(m.upsert).not.toHaveBeenCalled();
    expect(out.blocked_fields).toEqual(["a4_model"]);
    expect(out.proposal.accent_mode).toBe("brand");
    expect(out.brand).toEqual({ accent: "#2563EB", logo_url: null });
  });

  it("si no se puede leer el plan, falla cerrado (todo Pro bloqueado)", async () => {
    const m = mockAdmin(null, {});
    m.admin.rpc = vi.fn(async (): Promise<{ data: unknown; error: unknown }> => ({ data: null, error: { message: "boom" } }));
    const out = await server.runProposeInvoiceStyle(m.admin, "t-1", { font: "mono" });
    expect(out.blocked_fields).toEqual(["font_family"]);
    expect(out.patch).toEqual({});
  });
});

describe("pending_action firmado", () => {
  const base = { kind: "invoice_style" as const, proposal_id: crypto.randomUUID(), tenant_id: "t-1", user_id: "u-1", patch: { a4_model: "minimal" } };

  it("firma con vencimiento de 10 minutos y verifica", async () => {
    const secret = await resolvePendingActionSecret("srk-de-prueba");
    const now = Date.parse("2027-01-01T12:00:00Z");
    const p = newPendingAction(base, now);
    expect(Date.parse(p.expires_at) - now).toBe(PENDING_ACTION_TTL_MS);
    const sig = await signPendingAction(p, secret);
    expect(await verifyPendingAction(p, sig, secret, now)).toBe(true);
    expect(await verifyPendingAction({ ...p, patch: { a4_model: "moderno" } }, sig, secret, now)).toBe(false);
    expect(await verifyPendingAction({ ...p, tenant_id: "t-2" }, sig, secret, now)).toBe(false);
    expect(await verifyPendingAction(p, sig, secret, now + PENDING_ACTION_TTL_MS + 1)).toBe(false);
    expect(await verifyPendingAction(p, sig, await resolvePendingActionSecret("otra"), now)).toBe(false);
  });

  it("la firma no depende del orden de las claves", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [1, { f: 1, e: 2 }] } })).toBe('{"a":{"c":[1,{"e":2,"f":1}],"d":2},"b":1}');
  });
});

describe("esquema Zod del pending_action (cliente)", () => {
  function action(overrides: Record<string, unknown> = {}, previewOverrides: Record<string, unknown> = {}) {
    const p = server.buildInvoiceStyleProposal({ model: "moderno", show_logo: false }, {}, "#FF4B22", FREE);
    return {
      kind: "invoice_style",
      proposal_id: "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f",
      patch: p.patch,
      expires_at: "2027-01-01T12:10:00.000Z",
      sig: "a".repeat(43),
      preview: {
        proposal: p.proposal,
        diff: p.diff,
        needs_pro: p.needs_pro,
        blocked_fields: p.blocked_fields,
        adjusted: p.adjusted,
        brand: { accent: "#FF4B22", logo_url: null },
        ...previewOverrides,
      },
      ...overrides,
    };
  }

  it("acepta la propuesta que arma el servidor", () => {
    const a = parsePendingInvoiceStyleAction(action());
    expect(a).not.toBeNull();
    expect(a!.preview.blocked_fields).toEqual(["a4_model"]);
    expect(proposalExpired(a!, Date.parse("2027-01-01T12:00:00Z"))).toBe(false);
    expect(proposalExpired(a!, Date.parse("2027-01-01T12:10:01Z"))).toBe(true);
  });

  it("rechaza lo inválido", () => {
    const p = action().preview.proposal;
    expect(parsePendingInvoiceStyleAction(null)).toBeNull();
    expect(parsePendingInvoiceStyleAction(action({ kind: "delete_sale" }))).toBeNull();
    expect(parsePendingInvoiceStyleAction(action({ proposal_id: "x" }))).toBeNull();
    // Campo desconocido o valor fuera del esquema en el patch.
    expect(parsePendingInvoiceStyleAction(action({ patch: { a4_model: "rococo" } }))).toBeNull();
    expect(parsePendingInvoiceStyleAction(action({ patch: { owner_id: "x" } }))).toBeNull();
    // Propuesta con un color que no es #rrggbb o con claves de más.
    expect(parsePendingInvoiceStyleAction(action({}, { proposal: { ...p, accent_custom: "red" } }))).toBeNull();
    expect(parsePendingInvoiceStyleAction(action({}, { proposal: { ...p, html: "<script>" } }))).toBeNull();
    // El patch trae algo bloqueado o que no coincide con la propuesta.
    expect(parsePendingInvoiceStyleAction(action({ patch: { a4_model: "moderno" } }))).toBeNull();
    expect(parsePendingInvoiceStyleAction(action({ patch: { logo_mode: "brand" } }))).toBeNull();
  });
});
