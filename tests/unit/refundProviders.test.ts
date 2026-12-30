// PAY-20: registro de medios que reintegran una devolución por el medio
// original (Mercado Pago, Talo, Ualá Bis, dLocal Go) y armado de las opciones
// del wizard.
import { describe, expect, it } from "vitest";
import {
  REFUND_PROVIDERS,
  buildRefundChoices,
  maxRefundAmount,
  refundErrorMessage,
  refundFallbackAllowed,
  refundProviderFor,
  refundReceipt,
  refundStatusLabel,
  type ProviderRefundOptions,
  type RefundablePayment,
} from "@/lib/payments/refundProviders";
import { MP_REFUND_STATUS_LABEL, type MpRefundOptions } from "@/lib/payments/mpRefund";

const pay = (over: Partial<RefundablePayment> = {}): RefundablePayment => ({
  payment_id: "p1",
  intent_id: "i1",
  provider_key: "talo",
  paid: 1000,
  refunded: 0,
  refundable: 1000,
  expired: false,
  paid_at: "2026-12-20T12:00:00Z",
  ...over,
});

const provOpts = (payments: RefundablePayment[], over: Partial<ProviderRefundOptions> = {}): ProviderRefundOptions => ({
  feature: true,
  is_supervisor: false,
  providers: { talo: true, ualabis: true, dlocalgo: true },
  payments,
  ...over,
});

describe("registro de medios", () => {
  it("tiene los cinco medios con su Edge, si devuelven una parte y su plazo", () => {
    expect(Object.keys(REFUND_PROVIDERS).sort()).toEqual(["dlocalgo", "mercadopago", "payway", "talo", "ualabis"]);
    expect(REFUND_PROVIDERS.payway).toMatchObject({ edge: "payway", partial: true }); // PAY-21
    expect(REFUND_PROVIDERS.mercadopago).toMatchObject({ edge: "mp_refund", partial: true, windowDays: 180 });
    expect(REFUND_PROVIDERS.talo).toMatchObject({ edge: "talo", partial: true });
    expect(REFUND_PROVIDERS.ualabis).toMatchObject({ edge: "ualabis", partial: false });
    expect(REFUND_PROVIDERS.dlocalgo).toMatchObject({ edge: "dlocalgo", partial: false });
  });

  it("resuelve el medio por el provider_key del intent", () => {
    expect(refundProviderFor("mercadopago_point")?.key).toBe("mercadopago");
    expect(refundProviderFor("ualabis")?.key).toBe("ualabis");
    expect(refundProviderFor("payway")?.key).toBe("payway"); // PAY-21
    expect(refundProviderFor("getnet")).toBeNull();
    expect(refundProviderFor(null)).toBeNull();
  });

  it("available: plazo, saldo y cobro completo", () => {
    const uala = REFUND_PROVIDERS.ualabis;
    expect(uala.available(pay({ provider_key: "ualabis" }), 1000)).toEqual({ ok: true });
    expect(uala.available(pay({ provider_key: "ualabis" }), 1500)).toEqual({ ok: true });
    const partial = uala.available(pay({ provider_key: "ualabis" }), 400);
    expect(partial.ok).toBe(false);
    expect(!partial.ok && partial.reason).toMatch(/sólo devuelve el cobro completo/);
    expect(REFUND_PROVIDERS.talo.available(pay(), 400)).toEqual({ ok: true });
    const done = REFUND_PROVIDERS.talo.available(pay({ refundable: 0 }), 400);
    expect(!done.ok && done.reason).toMatch(/ya fue reintegrado/);
    const old = REFUND_PROVIDERS.mercadopago.available(pay({ expired: true }), 400);
    expect(!old.ok && old.reason).toMatch(/180 días/);
  });

  it("tope: parcial hasta lo devuelto; completo, el cobro entero o nada", () => {
    expect(maxRefundAmount(REFUND_PROVIDERS.talo, 400, pay())).toBe(400);
    expect(maxRefundAmount(REFUND_PROVIDERS.talo, 1500, pay())).toBe(1000);
    expect(maxRefundAmount(REFUND_PROVIDERS.dlocalgo, 1500, pay())).toBe(1000);
    expect(maxRefundAmount(REFUND_PROVIDERS.dlocalgo, 400, pay())).toBe(0);
    expect(maxRefundAmount(REFUND_PROVIDERS.talo, 400, null)).toBe(0);
  });
});

describe("opciones del wizard", () => {
  const mp: MpRefundOptions = {
    feature: true,
    enabled: true,
    is_supervisor: false,
    window_days: 180,
    payments: [pay({ payment_id: "mp1", intent_id: "mpi", provider_key: "mercadopago", paid: 500, refundable: 500 })],
  };

  it("junta Mercado Pago y los otros medios", () => {
    const r = buildRefundChoices(mp, provOpts([pay({ payment_id: "t1" })]), 1500);
    expect(r.choices.map((c) => [c.provider.key, c.payment.payment_id, c.max])).toEqual([
      ["mercadopago", "mp1", 500],
      ["talo", "t1", 1000],
    ]);
    expect(r.reasons).toEqual([]);
    expect(r.isSupervisor).toBe(false);
  });

  it("devolución parcial de una venta Ualá: no ofrece el reintegro parcial y explica por qué", () => {
    const r = buildRefundChoices(null, provOpts([pay({ provider_key: "ualabis" })]), 400);
    expect(r.choices).toEqual([]);
    expect(r.reasons).toHaveLength(1);
    expect(r.reasons[0]).toMatch(/Ualá Bis sólo devuelve el cobro completo/);
    expect(r.reasons[0]).toMatch(/efectivo o con un vale/);
  });

  it("devolución total de una venta dLocal Go: se ofrece por el cobro completo", () => {
    const r = buildRefundChoices(null, provOpts([pay({ provider_key: "dlocalgo" })]), 1000);
    expect(r.choices).toHaveLength(1);
    expect(r.choices[0]).toMatchObject({ max: 1000 });
    expect(r.choices[0]!.provider.key).toBe("dlocalgo");
  });

  it("sin la feature del plan o del medio, explica y no ofrece", () => {
    const noPlan = buildRefundChoices(null, provOpts([pay()], { feature: false }), 1000);
    expect(noPlan.choices).toEqual([]);
    expect(noPlan.reasons[0]).toMatch(/no incluye el reintegro por Talo/);
    const noTalo = buildRefundChoices(null, provOpts([pay()], { providers: { talo: false } }), 1000);
    expect(noTalo.choices).toEqual([]);
    expect(noTalo.reasons[0]).toMatch(/no incluye Talo/);
  });

  it("MP con el ajuste apagado sigue explicándolo como antes", () => {
    const r = buildRefundChoices({ ...mp, enabled: false }, provOpts([pay()]), 1000);
    expect(r.choices.map((c) => c.provider.key)).toEqual(["talo"]);
    expect(r.reasons[0]).toMatch(/no habilitó el reintegro por Mercado Pago/);
  });

  it("supervisor en cualquiera de las dos RPC: no pide PIN", () => {
    expect(buildRefundChoices({ ...mp, is_supervisor: true }, null, 100).isSupervisor).toBe(true);
    expect(buildRefundChoices(null, provOpts([], { is_supervisor: true }), 100).isSupervisor).toBe(true);
  });
});

describe("textos por medio", () => {
  it("estado: Mercado Pago igual que antes; los otros con su nombre", () => {
    for (const s of Object.keys(MP_REFUND_STATUS_LABEL) as (keyof typeof MP_REFUND_STATUS_LABEL)[]) {
      expect(refundStatusLabel(s)).toEqual(MP_REFUND_STATUS_LABEL[s]);
    }
    expect(refundStatusLabel("failed", REFUND_PROVIDERS.talo).label).toBe("Talo no pudo");
    expect(refundStatusLabel("in_process", REFUND_PROVIDERS.ualabis).label).toBe("Ualá Bis lo está procesando");
  });

  it("errores honestos", () => {
    expect(refundErrorMessage("provider_refund_full_only", REFUND_PROVIDERS.ualabis)).toMatch(/cobro completo/);
    expect(refundErrorMessage("retry_503", REFUND_PROVIDERS.talo)).toMatch(/reintentá/);
    expect(refundErrorMessage("feature_not_in_plan: reintegro_mp", REFUND_PROVIDERS.dlocalgo)).toMatch(/dLocal Go/);
    expect(refundErrorMessage("algo raro", REFUND_PROVIDERS.talo)).toMatch(/efectivo o con un vale/);
    // Mercado Pago: el mapa de siempre.
    expect(refundErrorMessage("insufficient_balance")).toMatch(/saldo suficiente/);
  });

  it("comprobante: sólo aceptado y con referencia", () => {
    expect(refundReceipt({ amount: 300, status: "approved", mp_refund_id: "R1" }, REFUND_PROVIDERS.talo)).toMatchObject({
      title: "Reintegro por Talo",
      id: "R1",
      amount: 300,
    });
    expect(refundReceipt({ amount: 300, status: "failed", mp_refund_id: "R1" }, REFUND_PROVIDERS.talo)).toBeNull();
    expect(refundReceipt({ amount: 300, status: "approved", mp_refund_id: "R1" })?.title).toBe("Reintegro por Mercado Pago");
  });
});

describe("respaldo en efectivo o vale", () => {
  it("Talo / Ualá / dLocal: no si la plata pudo haber salido", () => {
    expect(refundFallbackAllowed({ status: "failed", error_code: "talo_refund_failed", provider_key: "talo" })).toBe(true);
    expect(refundFallbackAllowed({ status: "pending", error_code: null, provider_key: "ualabis" })).toBe(true);
    for (const code of ["amount_exceeds_refundable", "refund amount exceeds paid amount", "needs_review:prior_attempt", "stale_processing"]) {
      expect(refundFallbackAllowed({ status: "failed", error_code: code, provider_key: "talo" }), code).toBe(false);
    }
    expect(refundFallbackAllowed({ status: "error", error_code: "retry_503", provider_key: "dlocalgo" })).toBe(false);
  });
  it("Mercado Pago como antes", () => {
    expect(refundFallbackAllowed({ status: "failed", error_code: "insufficient_balance" })).toBe(true);
  });
  it("mensajes de revisión", () => {
    expect(refundErrorMessage("refund_needs_review", REFUND_PROVIDERS.talo)).toMatch(/no se paga en efectivo/i);
    expect(refundErrorMessage("amount_exceeds_refundable", REFUND_PROVIDERS.talo)).toMatch(/ya fue devuelto/);
  });
});
