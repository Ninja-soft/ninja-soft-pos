// @vitest-environment node
// PAY-20: pata de reintegro de una devolución por Talo, Ualá Bis o dLocal Go
// (supabase/functions/_shared/returnRefundLeg.ts) con los fixtures de contrato
// de PAY-07: la respuesta del medio pasa por su classifyRefundResponse real y
// se traduce al estado de mp_refunds. Sin red ni base.
import { describe, expect, it, vi } from "vitest";
import { legStatus, returnRefundId, runReturnLeg, type LegOutcome, type RpcClient } from "@/supabase/functions/_shared/returnRefundLeg";
import { classifyRefundResponse as taloRefund, planReturnRefund } from "@/supabase/functions/_shared/talo";
import { classifyRefundResponse as ualaRefund } from "@/supabase/functions/_shared/ualabis";
import { classifyRefundResponse as dlocalRefund } from "@/supabase/functions/_shared/dlocalgo";
import { loadPaymentFixture } from "../fixtures/payments/load";

const classify: Record<string, (status: number, body: unknown) => LegOutcome> = {
  talo: taloRefund,
  ualabis: ualaRefund,
  dlocalgo: dlocalRefund,
};

const fx = (provider: string, name: string) => {
  const f = loadPaymentFixture(provider, name).data;
  return classify[provider]!(f.httpStatus ?? 200, f.payload);
};

describe("estado de la pata según la respuesta del medio (fixtures PAY-07)", () => {
  it.each([
    ["talo", "refund-success", "approved"],
    ["talo", "refund-pending", "in_process"],
    ["talo", "refund-rejected", "failed"],
    ["ualabis", "refund-initiated", "in_process"],
    ["ualabis", "refund-not-valid", "failed"],
    ["dlocalgo", "refund-success", "approved"],
    ["dlocalgo", "refund-pending", "in_process"],
    ["dlocalgo", "refund-server-error", "error"],
  ])("%s %s → %s", (provider, name, want) => {
    expect(legStatus(fx(provider, name))).toBe(want);
  });

  it("dudoso o en curso → error (se reintenta, no se pasa a efectivo)", () => {
    expect(legStatus({ state: "failed", code: "retry_network" })).toBe("error");
    expect(legStatus({ state: "failed", code: "refund_in_progress" })).toBe("error");
    expect(legStatus({ state: "not_refunded", code: null })).toBe("failed");
  });
});

describe("Talo: monto de la devolución contra el pago re-consultado", () => {
  const paid = loadPaymentFixture("talo", "payment-success").data.payload;

  it("todo lo cobrado sin otra devolución → FULL; una parte → PARTIAL", () => {
    expect(planReturnRefund(paid, 25000)).toEqual({ ok: true, type: "FULL", amount: 25000 });
    expect(planReturnRefund(paid, 4000.5)).toEqual({ ok: true, type: "PARTIAL", amount: 4000.5 });
  });

  it("no pasa lo cobrado ni acepta montos inválidos", () => {
    expect(planReturnRefund(paid, 25000.01)).toEqual({ ok: false, error: "amount_exceeds_refundable" });
    expect(planReturnRefund(paid, 0)).toEqual({ ok: false, error: "invalid_amount" });
    const pending = loadPaymentFixture("talo", "payment-pending").data.payload;
    expect(planReturnRefund(pending, 100).ok).toBe(false);
  });
});

describe("runReturnLeg", () => {
  const ctx = { refundId: "11111111-1111-4111-8111-111111111111", tenantId: "t", userId: "u", provider: "talo" as const, intentId: "i1" };
  const claim = { id: ctx.refundId, amount: 300, intent_id: "i1", provider_key: "talo", sale_id: "s1", payment_id: "p1", idempotency_key: `${ctx.refundId}:0` };

  function admin(claimData: unknown) {
    const calls: { fn: string; args: Record<string, unknown> }[] = [];
    const client: RpcClient = {
      rpc: (fn, args) => {
        calls.push({ fn, args });
        return Promise.resolve({ data: fn === "_mp_refund_claim" ? claimData : { status: args.p_status }, error: null });
      },
    };
    return { client, calls };
  }

  it("toma la pata del medio, pide la devolución y la cierra con el estado del medio", async () => {
    const a = admin(claim);
    const out = await runReturnLeg(a.client, ctx, async (leg) => {
      expect(leg.amount).toBe(300);
      return fx("talo", "refund-success");
    });
    expect(a.calls[0]).toMatchObject({ fn: "_mp_refund_claim", args: { p_id: ctx.refundId, p_provider: "talo" } });
    expect(a.calls[1]).toMatchObject({ fn: "_mp_refund_finish", args: { p_status: "approved", p_error_code: null } });
    expect(out).toMatchObject({ http: 200, body: { status: "approved", refund_id: ctx.refundId } });
  });

  it("rechazo del medio: failed con su código (habilita efectivo o vale)", async () => {
    const a = admin(claim);
    const out = await runReturnLeg(a.client, ctx, async () => fx("talo", "refund-rejected"));
    expect(a.calls[1]!.args).toMatchObject({ p_status: "failed", p_error_code: "refund amount exceeds paid amount" });
    expect(out.body).toMatchObject({ status: "failed", error: "refund amount exceeds paid amount" });
  });

  it("si execute tira, la pata no queda en 'processing': error reintentable", async () => {
    const a = admin(claim);
    const out = await runReturnLeg(a.client, ctx, async () => {
      throw new Error("boom");
    });
    expect(a.calls[1]!.args).toMatchObject({ p_status: "error", p_error_code: "retry_network" });
    expect(out.body.status).toBe("error");
  });

  it("otra pata u otro cobro: no llama al medio", async () => {
    const a = admin({ ...claim, intent_id: "otro" });
    const execute = vi.fn();
    const out = await runReturnLeg(a.client, ctx, execute);
    expect(execute).not.toHaveBeenCalled();
    expect(out.body).toMatchObject({ status: "failed", error: "intent_mismatch" });
  });

  it("claim rechazado: no llama al medio ni cierra", async () => {
    for (const [err, http] of [["forbidden", 403], ["in_progress", 409], ["provider_mismatch", 409], ["refund_not_found", 404]] as const) {
      const a = admin({ error: err });
      const execute = vi.fn();
      const out = await runReturnLeg(a.client, ctx, execute);
      expect(execute).not.toHaveBeenCalled();
      expect(a.calls).toHaveLength(1);
      expect(out).toMatchObject({ http, body: { error: err } });
    }
    const done = await runReturnLeg(admin({ error: "already_final", status: "approved", mp_refund_id: "R" }).client, ctx, vi.fn());
    expect(done.body).toMatchObject({ status: "approved", unchanged: true });
  });

  it("sólo acepta un uuid como return_refund_id", () => {
    expect(returnRefundId({ return_refund_id: ctx.refundId })).toBe(ctx.refundId);
    expect(returnRefundId({ return_refund_id: "x" })).toBeNull();
    expect(returnRefundId({})).toBeNull();
  });
});
