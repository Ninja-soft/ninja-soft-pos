// @vitest-environment node
// PAY-04: lógica pura de Pagos360 (supabase/functions/_shared/pagos360.ts).
// Pagos360 no tiene webhook (ADR-028): el intent se decide sobre la solicitud
// re-consultada. Fixtures sintéticos en tests/fixtures/payments/pagos360/.
import { describe, expect, it } from "vitest";
import {
  PAGOS360_API,
  PAGOS360_SANDBOX_API,
  type Pagos360PaymentRequest,
  buildPaymentRequest,
  decidePagos360,
  firstDueDateAr,
  pagos360AmountMatches,
  pagos360Base,
  pickCheckoutUrl,
} from "@/supabase/functions/_shared/pagos360";
import { loadPaymentFixture } from "@/tests/fixtures/payments/load";

const INTENT = "3f1c9a7e-5b2d-4e8f-a6c4-9d0b7e2f1a35";

const decideFixture = (name: string) => {
  const fx = loadPaymentFixture("pagos360", name).data;
  const pr = fx.payload as Pagos360PaymentRequest;
  return decidePagos360({
    state: pr.state,
    amount: pr.first_total,
    expected: fx.intent!.amount,
    external_reference: pr.external_reference,
    intentId: fx.intent!.id,
  });
};

describe("PAY-04 · decidePagos360", () => {
  it("paid con monto exacto → approved", () => {
    expect(decideFixture("payment-request-paid")).toEqual({
      status: "approved",
      state: "paid",
    });
  });

  it("paid con monto 1 centavo menor → no acredita (rejected)", () => {
    const d = decideFixture("payment-request-paid-amount-short");
    expect(d.status).toBe("rejected");
    expect(d.reason).toBe("amount_mismatch");
  });

  it("paid 1 centavo arriba o abajo nunca acredita, aunque el float engañe", () => {
    // 10 - 9.99 = 0.00999… en float: con Math.abs(diff) < 0.01 acreditaba.
    for (const [amount, expected] of [
      [9.99, 10],
      [10.01, 10],
      [1499.99, 1500],
      [0.1 + 0.2, 0.31],
    ] as const) {
      const d = decidePagos360({ state: "paid", amount, expected, intentId: INTENT });
      expect(d.status, `${amount} vs ${expected}`).toBe("rejected");
    }
  });

  it("paid con diferencia sub-centavo (tolerancia 0,01) → approved", () => {
    expect(
      decidePagos360({ state: "paid", amount: 0.1 + 0.2, expected: 0.3, intentId: INTENT }).status,
    ).toBe("approved");
    expect(
      decidePagos360({ state: "paid", amount: "1500.00", expected: "1500", intentId: INTENT })
        .status,
    ).toBe("approved");
  });

  it("paid sin monto → rejected (nunca acredita sin first_total)", () => {
    for (const amount of [undefined, null, "", "abc"]) {
      expect(
        decidePagos360({ state: "paid", amount, expected: 1500, intentId: INTENT }).status,
      ).toBe("rejected");
    }
  });

  it("paid con external_reference de otro intent → pending (no acredita)", () => {
    expect(decideFixture("payment-request-paid-other-reference")).toEqual({
      status: "pending",
      state: "paid",
      reason: "reference_mismatch",
    });
  });

  it("paid sin external_reference en la respuesta → decide por monto (comportamiento previo)", () => {
    expect(
      decidePagos360({ state: "paid", amount: 1500, expected: 1500, intentId: INTENT }).status,
    ).toBe("approved");
  });

  it.each([
    ["payment-request-expired", "expired"],
    ["payment-request-canceled", "canceled"],
    ["payment-request-reverted", "reverted"],
  ])("%s → cancelled", (name, state) => {
    expect(decideFixture(name)).toEqual({ status: "cancelled", state });
  });

  it("cancelled (grafía inglesa) también cancela", () => {
    expect(
      decidePagos360({ state: "cancelled", amount: 1, expected: 1, intentId: INTENT }).status,
    ).toBe("cancelled");
  });

  it("solicitud recién creada (pending) → pending", () => {
    expect(decideFixture("payment-request-created")).toEqual({
      status: "pending",
      state: "pending",
    });
  });

  it("estado desconocido o vacío → pending; normaliza mayúsculas", () => {
    expect(
      decidePagos360({ state: "in_process", amount: 1, expected: 1, intentId: INTENT }).status,
    ).toBe("pending");
    expect(
      decidePagos360({ state: undefined, amount: 1, expected: 1, intentId: INTENT }).status,
    ).toBe("pending");
    expect(
      decidePagos360({ state: "PAID", amount: 1, expected: 1, intentId: INTENT }),
    ).toEqual({ status: "approved", state: "paid" });
  });
});

describe("PAY-04 · helpers de Pagos360", () => {
  it("pagos360Base elige sandbox o producción", () => {
    expect(pagos360Base(true)).toBe(PAGOS360_SANDBOX_API);
    expect(pagos360Base(false)).toBe(PAGOS360_API);
    expect(pagos360Base(null)).toBe("https://api.pagos360.com");
    expect(pagos360Base(undefined)).toBe("https://api.pagos360.com");
  });

  it("buildPaymentRequest arma el body con external_reference = intent", () => {
    expect(
      buildPaymentRequest({
        intentId: INTENT,
        amount: 1234.567,
        title: "Venta mostrador",
        firstDueDate: "30-12-2026",
      }),
    ).toEqual({
      payment_request: {
        description: "Venta mostrador",
        first_due_date: "30-12-2026",
        first_total: 1234.57,
        payer_name: "Consumidor final",
        external_reference: INTENT,
      },
    });
  });

  it("buildPaymentRequest: título por defecto y recorte a 120", () => {
    const def = buildPaymentRequest({ intentId: INTENT, amount: 1, firstDueDate: "x" });
    expect(def.payment_request.description).toBe("Venta NinjaPos");
    const long = buildPaymentRequest({
      intentId: INTENT,
      amount: 1,
      title: "a".repeat(200),
      firstDueDate: "x",
    });
    expect(long.payment_request.description).toHaveLength(120);
  });

  it("firstDueDateAr devuelve mañana en hora argentina (DD-MM-YYYY)", () => {
    // 2026-12-29 23:30 AR = 2026-12-30 02:30 UTC → mañana AR = 30-12-2026.
    expect(firstDueDateAr(Date.UTC(2026, 11, 30, 2, 30))).toBe("30-12-2026");
    // 2026-12-31 12:00 AR → 01-01-2027.
    expect(firstDueDateAr(Date.UTC(2026, 11, 31, 15, 0))).toBe("01-01-2027");
  });

  it("pickCheckoutUrl prefiere checkout_url y cae a form_url", () => {
    expect(pickCheckoutUrl({ checkout_url: "https://c", form_url: "https://f" })).toBe("https://c");
    expect(pickCheckoutUrl({ form_url: "https://f" })).toBe("https://f");
    expect(pickCheckoutUrl({})).toBe("");
    expect(pickCheckoutUrl(null)).toBe("");
  });

  it("pagos360AmountMatches compara en centavos", () => {
    expect(pagos360AmountMatches(1500, 1500)).toBe(true);
    expect(pagos360AmountMatches(1499.99, 1500)).toBe(false);
    expect(pagos360AmountMatches(NaN, 1500)).toBe(false);
  });
});
