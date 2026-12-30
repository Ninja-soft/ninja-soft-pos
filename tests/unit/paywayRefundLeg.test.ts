// @vitest-environment node
// PAY-21 (ADR-067, adenda 2): devolución por la API de Payway como pata de una
// devolución del wizard. Lógica pura de _shared/payway.ts (buildRefund,
// parseRefund, checkRefundTarget) con los fixtures del SDK oficial y el
// "ejecutar" de _shared/paywayRefundLeg.ts con base y red falsas. Sin red.
import { describe, expect, it, vi } from "vitest";
import {
  buildRefund,
  checkRefundTarget,
  parseRefund,
  paywayRefundPath,
} from "@/supabase/functions/_shared/payway";
import { executePaywayLeg, type PaywayHttp, type PaywayIntent, type PaywayLegStore } from "@/supabase/functions/_shared/paywayRefundLeg";
import { legStatus, runReturnLeg, type LegClaim, type RpcClient } from "@/supabase/functions/_shared/returnRefundLeg";
import { refundFallbackAllowed, refundProviderFor, REFUND_PROVIDERS, buildRefundChoices } from "@/lib/payments/refundProviders";
import { loadPaymentFixture } from "../fixtures/payments/load";

const INTENT = "7c3e9a1b-2d4f-4e6a-8b0c-1d2e3f4a5b6c";
const LEG = "11111111-2222-4333-8444-555555555555";
const paid = loadPaymentFixture("payway", "payment-approved").data.payload as Record<string, unknown>;
const fx = (name: string) => loadPaymentFixture("payway", name).data;

describe("buildRefund: el monto va siempre explícito y en centavos", () => {
  it("parcial y total", () => {
    expect(buildRefund(3000)).toEqual({ amount: 300000, sub_payments: [] });
    expect(buildRefund(12500)).toEqual({ amount: 1250000, sub_payments: [] });
    expect(buildRefund(0.1 + 0.2)).toEqual({ amount: 30, sub_payments: [] });
  });
  it("sin monto válido no hay cuerpo (Payway lo tomaría como anulación total)", () => {
    for (const v of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) expect(buildRefund(v)).toBeNull();
  });
  it("ruta oficial", () => {
    expect(paywayRefundPath("98765432")).toBe("/payments/98765432/refunds");
  });
});

describe("parseRefund: fixtures del SDK → estado de la pata", () => {
  it.each([
    ["refund-approved", "approved"],
    ["refund-review", "in_process"],
    ["refund-rejected", "failed"],
    ["refund-approved-other-amount", "error"],
    ["refund-invalid-status", "error"],
    ["refund-server-error", "error"],
    ["refund-amount-exceeds", "failed"],
  ])("%s → %s", (name, want) => {
    const f = fx(name);
    expect(legStatus(parseRefund(f.httpStatus ?? 200, f.payload, f.expect.amountCents ?? 0))).toBe(want);
  });

  it("sin red, cuerpo ilegible o 5xx: dudoso (no se ofrece efectivo)", () => {
    expect(parseRefund(0, null, 100).code).toBe("retry_network");
    expect(parseRefund(502, "<html>", 100).code).toBe("retry_502");
    expect(parseRefund(201, "<html>", 100).code).toBe("needs_review:unparsed_response");
    expect(parseRefund(201, { id: 1, status: "algo_nuevo" }, 100).code).toBe("needs_review:status_algo_nuevo");
  });

  it("errores firmes del request", () => {
    expect(parseRefund(401, { message: "invalid key" }, 100).code).toBe("not_connected");
    expect(parseRefund(404, { error_type: "not_found_error" }, 100).code).toBe("payment_not_found");
    expect(parseRefund(400, { error_type: "invalid_request_error", validation_errors: [{ code: "x", param: "foo" }] }, 100).code).toBe(
      "invalid_request",
    );
    expect(parseRefund(409, {}, 100).code).toBe("refund_in_progress");
    expect(parseRefund(400, { error_type: "invalid_status_error", message: "x" }, 100).code).toBe("needs_review:invalid_status");
  });

  it("los códigos que dicen 'ya salió' bloquean el respaldo en efectivo o vale", () => {
    for (const code of ["exceed_amount", "already_refunded"]) {
      expect(refundFallbackAllowed({ status: "failed", error_code: code, provider_key: "payway" })).toBe(false);
    }
    expect(refundFallbackAllowed({ status: "failed", error_code: "payway_rejected", provider_key: "payway" })).toBe(true);
  });
});

describe("checkRefundTarget: el pago re-consultado", () => {
  it("el del intent, aprobado y que cubre el monto → se puede pedir", () => {
    expect(checkRefundTarget(paid, INTENT, 300000)).toBeNull();
    expect(checkRefundTarget(paid, INTENT, 1250000)).toBeNull();
  });
  it("otro intent, ya devuelto, rechazado, monto menor o estado raro → no se pide", () => {
    expect(checkRefundTarget(paid, "otro", 100)).toBe("needs_review:site_transaction_mismatch");
    expect(checkRefundTarget({ ...paid, status: "refunded" }, INTENT, 100)).toBe("already_refunded");
    expect(checkRefundTarget({ ...paid, status: "annulled" }, INTENT, 100)).toBe("already_refunded");
    expect(checkRefundTarget({ ...paid, status: "rejected" }, INTENT, 100)).toBe("not_refundable");
    expect(checkRefundTarget(paid, INTENT, 1250001)).toBe("exceed_amount");
    expect(checkRefundTarget({ ...paid, status: "nuevo" }, INTENT, 100)).toBe("needs_review:payment_status_nuevo");
    expect(checkRefundTarget({ error_type: "not_found_error" }, INTENT, 100)).toBe("payment_not_found");
  });
});

// ── executePaywayLeg con base y red falsas ───────────────────────────────────

function fakeStore(over: Partial<PaywayLegStore> = {}) {
  const rows: Record<string, unknown>[] = [];
  const store: PaywayLegStore & { rows: typeof rows; audits: unknown[] } = {
    rows,
    audits: [],
    priorRows: vi.fn(async () => ({ data: [], error: null })),
    intentRows: vi.fn(async () => ({ data: rows.map((r) => ({ amount: Number(r.amount), status: String(r.status), error_code: (r.error_code as string) ?? null })), error: null })),
    insertRow: vi.fn(async (r) => {
      rows.push({ ...r, id: "row-1" });
      return { id: "row-1", error: null };
    }),
    updateRow: vi.fn(async (id, patch) => {
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, patch);
      return { error: null };
    }),
    audit: vi.fn(async (e) => {
      store.audits.push(e);
      return { error: null };
    }),
    ...over,
  };
  return store;
}

function fakeHttp(post: { status: number; body: unknown } | Error, get: { status: number; body: unknown } = { status: 200, body: paid }) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const http: PaywayHttp = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET") return get;
    if (post instanceof Error) throw post;
    return post;
  };
  return { http, calls };
}

const leg: LegClaim = {
  id: LEG,
  amount: 3000,
  intent_id: INTENT,
  provider_key: "payway",
  sale_id: "sale-1",
  payment_id: "pay-1",
  idempotency_key: `${LEG}:0`,
};
const run = (store: PaywayLegStore, http: PaywayHttp, intent: PaywayIntent = { id: INTENT, status: "approved", amount: 12500, mp_payment_id: "98765432" }) =>
  executePaywayLeg({ store, http, tenantId: "t-1", userId: "u-1", intent, leg, sandbox: true });

describe("executePaywayLeg", () => {
  it("aprobada: fila en payway_refunds, POST con el monto en centavos, auditoría", async () => {
    const store = fakeStore();
    const f = fx("refund-approved");
    const { http, calls } = fakeHttp({ status: f.httpStatus!, body: f.payload });
    const o = await run(store, http);
    expect(o).toEqual({ state: "refunded", code: null, ref: "4455661" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /payments/98765432", "POST /payments/98765432/refunds"]);
    expect(calls[1]!.body).toEqual({ amount: 300000, sub_payments: [] });
    expect(store.rows[0]).toMatchObject({
      tenant_id: "t-1",
      intent_id: INTENT,
      return_refund_id: LEG,
      payment_id: "98765432",
      amount: 3000,
      status: "refunded",
      refund_ref: "4455661",
    });
    expect(store.audits).toHaveLength(1);
    expect(store.audits[0]).toMatchObject({ entity_id: "row-1", action: "payway_refund_refunded" });
  });

  it("intent sin cobro aprobado o sin id de Payway: no se pide nada", async () => {
    const store = fakeStore();
    const { http, calls } = fakeHttp({ status: 201, body: {} });
    expect(await run(store, http, { id: INTENT, status: "pending", amount: 12500, mp_payment_id: "98765432" })).toMatchObject({ code: "not_refundable" });
    expect(await run(store, http, { id: INTENT, status: "approved", amount: 12500, mp_payment_id: null })).toMatchObject({ code: "not_refundable" });
    expect(calls).toHaveLength(0);
    expect(store.insertRow).not.toHaveBeenCalled();
  });

  it("reintento con una fila que pudo salir: no vuelve a mandar", async () => {
    for (const prior of [
      { id: "r0", status: "refunded", refund_ref: "77" },
      { id: "r0", status: "initiated" },
      { id: "r0", status: "requested" },
      { id: "r0", status: "failed", error_code: "retry_network" },
    ]) {
      const store = fakeStore({ priorRows: async () => ({ data: [prior], error: null }) });
      const { http, calls } = fakeHttp({ status: 201, body: {} });
      const o = await run(store, http);
      expect(calls, prior.status).toHaveLength(0);
      expect(legStatus(o)).not.toBe("failed");
    }
  });

  it("reintento tras un rechazo firme: se puede pedir de nuevo", async () => {
    const store = fakeStore({ priorRows: async () => ({ data: [{ id: "r0", status: "failed", error_code: "payway_rejected" }], error: null }) });
    const f = fx("refund-approved");
    const { http, calls } = fakeHttp({ status: 201, body: f.payload });
    expect((await run(store, http)).state).toBe("refunded");
    expect(calls).toHaveLength(2);
  });

  it("no se pudo leer lo ya pedido → revisar, sin pedir", async () => {
    const store = fakeStore({ priorRows: async () => ({ data: null, error: { message: "boom" } }) });
    const { http, calls } = fakeHttp({ status: 201, body: {} });
    const o = await run(store, http);
    expect(o.code).toBe("needs_review:prior_read");
    expect(legStatus(o)).toBe("error");
    expect(calls).toHaveLength(0);
  });

  it("el pago re-consultado no es el del intent o ya se devolvió → no se pide", async () => {
    for (const [body, code] of [
      [{ ...paid, site_transaction_id: "otro" }, "needs_review:site_transaction_mismatch"],
      [{ ...paid, status: "refunded" }, "already_refunded"],
    ] as const) {
      const store = fakeStore();
      const { http, calls } = fakeHttp({ status: 201, body: {} }, { status: 200, body });
      expect((await run(store, http)).code).toBe(code);
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
      expect(store.insertRow).not.toHaveBeenCalled();
    }
  });

  it("GET sin red o 5xx: dudoso sin pedir; 404: firme", async () => {
    const store = fakeStore();
    const failingGet: PaywayHttp = async () => {
      throw new Error("net");
    };
    expect((await run(store, failingGet)).code).toBe("retry_network");
    const { http } = fakeHttp({ status: 201, body: {} }, { status: 503, body: null });
    expect((await run(store, http)).code).toBe("retry_503");
    const { http: h404 } = fakeHttp({ status: 201, body: {} }, { status: 404, body: { error_type: "not_found_error" } });
    expect((await run(store, h404)).code).toBe("payment_not_found");
    expect(store.insertRow).not.toHaveBeenCalled();
  });

  it("tope local: lo que salió o pudo salir del cobro + esta pata no pasa lo cobrado", async () => {
    const f = fx("refund-approved");
    for (const [rows, want] of [
      [[{ amount: 9600, status: "refunded" }], "exceed_amount"],
      [[{ amount: 9600, status: "failed", error_code: "retry_network" }], "exceed_amount"],
      [[{ amount: 9600, status: "failed", error_code: "payway_rejected" }], null],
      [[{ amount: 9500, status: "refunded" }], null],
    ] as const) {
      const store = fakeStore({ intentRows: async () => ({ data: [...rows], error: null }) });
      const { http, calls } = fakeHttp({ status: 201, body: f.payload });
      const o = await run(store, http);
      expect(o.code, JSON.stringify(rows)).toBe(want);
      expect(calls.some((c) => c.method === "POST")).toBe(want === null);
    }
    const broken = fakeStore({ intentRows: async () => ({ data: null, error: { message: "x" } }) });
    const { http } = fakeHttp({ status: 201, body: f.payload });
    expect((await run(broken, http)).code).toBe("needs_review:cap_read");
  });

  it("otra devolución en curso del mismo cobro (índice único) → no se pide", async () => {
    const store = fakeStore({ insertRow: async () => ({ id: null, error: { code: "23505" } }) });
    const { http, calls } = fakeHttp({ status: 201, body: {} });
    const o = await run(store, http);
    expect(o.code).toBe("refund_in_progress");
    expect(legStatus(o)).toBe("error");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("POST sin red: la fila queda failed retry_network y la pata en error", async () => {
    const store = fakeStore();
    const { http } = fakeHttp(new Error("timeout"));
    const o = await run(store, http);
    expect(o.code).toBe("retry_network");
    expect(legStatus(o)).toBe("error");
    expect(store.rows[0]).toMatchObject({ status: "failed", error_code: "retry_network" });
  });

  it("falla al grabar la fila o la auditoría tras la respuesta → needs_review con la referencia", async () => {
    const f = fx("refund-approved");
    for (const which of ["ledger", "audit"] as const) {
      const store = fakeStore(
        which === "ledger"
          ? { updateRow: async () => ({ error: { message: "x" } }) }
          : { audit: async () => ({ error: { message: "x" } }) },
      );
      const { http } = fakeHttp({ status: 201, body: f.payload });
      const o = await run(store, http);
      expect(o).toEqual({ state: "failed", code: `needs_review:${which}_write_refunded`, ref: "4455661" });
      expect(legStatus(o)).toBe("error");
    }
  });
});

describe("runReturnLeg con Payway", () => {
  const claim = {
    id: LEG,
    amount: 3000,
    intent_id: INTENT,
    provider_key: "payway",
    sale_id: "sale-1",
    payment_id: "pay-1",
    idempotency_key: `${LEG}:0`,
  };
  const admin = (claimData: unknown) => {
    const calls: { fn: string; args: Record<string, unknown> }[] = [];
    const c: RpcClient = {
      rpc: (fn, args) => {
        calls.push({ fn, args });
        return Promise.resolve({ data: fn === "_mp_refund_claim" ? claimData : { status: args.p_status }, error: null });
      },
    };
    return { c, calls };
  };

  it("claim con medio e intent → ejecutar → finish approved", async () => {
    const { c, calls } = admin(claim);
    const f = fx("refund-approved");
    const { http } = fakeHttp({ status: 201, body: f.payload });
    const store = fakeStore();
    const out = await runReturnLeg(c, { refundId: LEG, tenantId: "t-1", userId: "u-1", provider: "payway", intentId: INTENT }, (l) =>
      executePaywayLeg({ store, http, tenantId: "t-1", userId: "u-1", intent: { id: INTENT, status: "approved", amount: 12500, mp_payment_id: 98765432 }, leg: l, sandbox: false }),
    );
    expect(calls[0]).toMatchObject({ fn: "_mp_refund_claim", args: { p_provider: "payway", p_intent: INTENT } });
    expect(calls[1]).toMatchObject({ fn: "_mp_refund_finish", args: { p_status: "approved", p_mp_refund_id: "4455661" } });
    expect(out).toMatchObject({ http: 200, body: { status: "approved", refund_id: LEG } });
  });

  it("pata trabada (stale_processing) o de otro intent: nunca se llama a Payway", async () => {
    for (const err of ["stale_processing", "intent_mismatch", "provider_mismatch"]) {
      const { c, calls } = admin({ error: err });
      const exec = vi.fn();
      const out = await runReturnLeg(c, { refundId: LEG, tenantId: "t-1", userId: "u-1", provider: "payway", intentId: INTENT }, exec);
      expect(exec).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(out.http).toBe(409);
    }
  });
});

describe("registro del front", () => {
  it("Payway devuelve el total o una parte por su Edge", () => {
    expect(refundProviderFor("payway")).toBe(REFUND_PROVIDERS.payway);
    expect(REFUND_PROVIDERS.payway).toMatchObject({ edge: "payway", partial: true });
  });

  it("se ofrece en una devolución parcial si el plan incluye Payway", () => {
    const pay = {
      payment_id: "p1",
      intent_id: INTENT,
      provider_key: "payway",
      paid: 1000,
      refunded: 0,
      refundable: 1000,
      expired: false,
      paid_at: "2027-01-01T00:00:00Z",
    };
    const on = buildRefundChoices(null, { feature: true, is_supervisor: true, providers: { payway: true }, payments: [pay] }, 300);
    expect(on.choices).toHaveLength(1);
    expect(on.choices[0]).toMatchObject({ max: 300 });
    const off = buildRefundChoices(null, { feature: true, is_supervisor: true, providers: { payway: false }, payments: [pay] }, 300);
    expect(off.choices).toHaveLength(0);
    expect(off.reasons.join(" ")).toMatch(/Payway/);
  });
});
