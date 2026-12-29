// @vitest-environment node
// PAY-05: test de contrato por proveedor (MP, Mobbex, Payway, Getnet) en forma
// de tabla. Cada fixture de tests/fixtures/payments/<proveedor>/<caso>.json
// pasa por el parse*/decide* real de supabase/functions/_shared y se compara
// con el estado esperado del intent y el monto leído en centavos.
// Sin red ni base: sólo lógica pura.
import { describe, expect, it } from "vitest";
import {
  type MpOrder,
  amountsMatch,
  parseOrderNotification,
  resolveOrder,
} from "@/supabase/functions/_shared/mpOrders";
import { MP_PAYMENT_STATUS } from "@/supabase/functions/_shared/mpWebhookHandlers";
import {
  type MobbexPayment,
  decideMobbex,
  pickOperationFromList,
  unwrapOperation,
  webhookPaymentId,
  webhookType,
} from "@/supabase/functions/_shared/mobbex";
import {
  classifyPayResponse,
  decidePaymentStatus,
  paywayPaymentId,
  toCents,
} from "@/supabase/functions/_shared/payway";
import {
  decideIntentUpdate,
  decidePaymentIntent,
  extractOrderAmountCents,
  extractWebhookIntentId,
  extractWebhookOrderId,
} from "@/supabase/functions/_shared/getnet";
import {
  type Pagos360PaymentRequest,
  decidePagos360,
} from "@/supabase/functions/_shared/pagos360";
import {
  type ContractStatus,
  type LoadedFixture,
  type PaymentFixture,
  findCardData,
  loadAllPaymentFixtures,
  loadPaymentFixture,
} from "@/tests/fixtures/payments/load";

type Obj = Record<string, unknown>;
type Outcome = {
  status: ContractStatus;
  amountCents: number | null;
  reason?: string;
};
type Notice = { type?: string | null; ref: string | null };

const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const pesosToCents = (v: unknown): number | null => {
  const n = Number(v);
  return v === null || v === undefined || !Number.isFinite(n)
    ? null
    : Math.round(n * 100);
};
const intentOf = (fx: PaymentFixture) => {
  if (!fx.intent) throw new Error(`fixture ${fx.kind} sin intent`);
  return fx.intent;
};

const mobbexOutcome = (
  fx: PaymentFixture,
  payment: MobbexPayment | null,
): Outcome => {
  const intent = intentOf(fx);
  const d = decideMobbex({
    payment,
    intentId: intent.id,
    expectedAmount: intent.amount,
    webhookType: fx.webhookType ?? "checkout",
  });
  return {
    status: d.status ?? "ignore",
    amountCents: pesosToCents(payment?.requestedTotal ?? payment?.total),
    reason: d.reason,
  };
};

// Decisión de cada tipo de fixture con la función real del módulo _shared.
const DECIDE: Record<string, (fx: PaymentFixture) => Outcome> = {
  "mp.order": (fx) => {
    const intent = intentOf(fx);
    const order = fx.payload as MpOrder;
    const r = resolveOrder(order, {
      intentId: intent.id,
      expectedAmount: intent.amount,
    });
    const paid = order.transactions?.payments?.find(
      (p) => String(p.status ?? "").toLowerCase() === "processed",
    );
    return {
      status: r.status,
      amountCents: pesosToCents(paid?.amount),
      reason: r.reason ?? undefined,
    };
  },
  // Espejo de handleMpWebhook (topic payment) sobre el pago re-leído.
  "mp.payment": (fx) => {
    const intent = intentOf(fx);
    const pay = obj(fx.payload);
    const amountCents = pesosToCents(pay.transaction_amount);
    if (pay.external_reference !== intent.id)
      return { status: "ignore", amountCents, reason: "reference_mismatch" };
    const status = (MP_PAYMENT_STATUS[String(pay.status ?? "")] ??
      "pending") as ContractStatus;
    if (
      status === "approved" &&
      !amountsMatch(Number(pay.transaction_amount ?? NaN), intent.amount)
    ) {
      return { status: "ignore", amountCents, reason: "amount_mismatch" };
    }
    return { status, amountCents };
  },
  "mobbex.operation": (fx) => mobbexOutcome(fx, unwrapOperation(fx.payload)),
  "mobbex.operation_list": (fx) =>
    mobbexOutcome(fx, pickOperationFromList(fx.payload, null)),
  "payway.payment": (fx) => {
    const intent = intentOf(fx);
    const d = decidePaymentStatus(
      fx.payload,
      intent.amount,
      intent.siteTransactionId ?? null,
    );
    const amount = obj(fx.payload).amount;
    return {
      status: d.status,
      amountCents: typeof amount === "number" ? amount : null,
      reason: "reason" in d ? d.reason : undefined,
    };
  },
  "payway.pay_response": (fx) => {
    const intent = intentOf(fx);
    const o = classifyPayResponse(
      fx.httpStatus ?? 200,
      fx.payload,
      toCents(intent.amount),
    );
    switch (o.kind) {
      case "approved":
        return { status: "approved", amountCents: o.amountCents };
      case "rejected":
        return {
          status: "rejected",
          amountCents: null,
          reason: o.reason ?? undefined,
        };
      case "pending":
        return { status: "pending", amountCents: null, reason: o.state };
      case "amount_mismatch":
        return {
          status: "rejected",
          amountCents: o.gotCents,
          reason: "amount_mismatch",
        };
      case "error":
        return { status: "pending", amountCents: null, reason: o.reason };
    }
  },
  "getnet.order": (fx) => {
    const d = decideIntentUpdate(fx.payload, intentOf(fx).amount);
    return {
      status: d.status,
      amountCents: extractOrderAmountCents(fx.payload),
      reason: d.reason,
    };
  },
  "getnet.payment_intent": (fx) => {
    const d = decidePaymentIntent(fx.payload, intentOf(fx).amount);
    const amount = obj(obj(fx.payload).payment).amount;
    return {
      status: d.status,
      amountCents:
        typeof amount === "number" && Number.isInteger(amount) ? amount : null,
      reason: d.reason,
    };
  },
  // PAY-04: Pagos360 no tiene webhook (ADR-028); se decide sobre la solicitud
  // re-consultada (GET /payment-request/{id}).
  "pagos360.payment_request": (fx) => {
    const intent = intentOf(fx);
    const pr = fx.payload as Pagos360PaymentRequest;
    const d = decidePagos360({
      state: pr.state,
      amount: pr.first_total,
      expected: intent.amount,
      external_reference: pr.external_reference,
      intentId: intent.id,
    });
    return {
      status: d.status,
      amountCents: pesosToCents(pr.first_total),
      reason: d.reason,
    };
  },
};

// Avisos de webhook: sólo dan la pista (id a re-consultar), nunca el estado.
const NOTICE: Record<string, (fx: PaymentFixture) => Notice> = {
  "mp.notification": (fx) => {
    const n = parseOrderNotification(
      new URL(`https://hook.test/mp_webhook?${fx.query ?? ""}`),
      fx.payload,
    );
    return { type: n.type, ref: n.orderId };
  },
  "mobbex.webhook": (fx) => ({
    type: webhookType(fx.payload),
    ref: webhookPaymentId(fx.payload),
  }),
  "payway.webhook": (fx) => ({
    ref: paywayPaymentId(obj(fx.payload).payment_id),
  }),
  "getnet.webhook_order": (fx) => ({ ref: extractWebhookOrderId(fx.payload) }),
  "getnet.webhook_intent": (fx) => ({
    ref: extractWebhookIntentId(fx.payload),
  }),
};

const ALL = loadAllPaymentFixtures();
const decisions = ALL.filter((f) => f.data.kind in DECIDE);
const notices = ALL.filter((f) => f.data.kind in NOTICE);
const label = (f: LoadedFixture) => `${f.provider}/${f.name}`;

describe("PAY-05 · fixtures de pagos", () => {
  it("hay al menos 20 casos y cubren MP, Mobbex, Payway, Getnet y Pagos360", () => {
    expect(ALL.length).toBeGreaterThanOrEqual(20);
    expect(new Set(ALL.map((f) => f.provider))).toEqual(
      new Set(["getnet", "mobbex", "mp", "pagos360", "payway"]),
    );
  });

  it.each(ALL.map((f) => [label(f), f] as const))(
    "%s tiene _source, kind conocido y expect",
    (_l, f) => {
      expect(typeof f.data._source).toBe("string");
      expect(f.data._source.trim().length).toBeGreaterThan(0);
      expect(f.data.kind in DECIDE || f.data.kind in NOTICE).toBe(true);
      expect(f.data.kind.startsWith(`${f.provider}.`)).toBe(true);
      expect(f.data.expect).toBeTruthy();
    },
  );

  it("por proveedor hay al menos un aprobado y un no aprobado", () => {
    for (const p of ["mp", "mobbex", "payway", "getnet", "pagos360"]) {
      const statuses = decisions
        .filter((f) => f.provider === p)
        .map((f) => f.data.expect.status);
      expect(statuses, p).toContain("approved");
      expect(
        statuses.some((s) => s !== "approved"),
        p,
      ).toBe(true);
    }
  });

  it("los fixtures están congelados", () => {
    const fx = loadPaymentFixture("mp", "order-qr-approved").data;
    expect(Object.isFrozen(fx)).toBe(true);
    expect(Object.isFrozen(fx.payload)).toBe(true);
    expect(() => {
      (fx.expect as { status?: string }).status = "rejected";
    }).toThrow();
  });
});

describe("PAY-05 · contrato de decisión (parse*/decide* de _shared)", () => {
  it.each(decisions.map((f) => [label(f), f] as const))("%s", (_l, f) => {
    const fx = f.data;
    const got = DECIDE[fx.kind]!(fx);
    expect(got.status).toBe(fx.expect.status);
    if (fx.expect.amountCents !== undefined)
      expect(got.amountCents).toBe(fx.expect.amountCents);
    if (fx.expect.reason !== undefined)
      expect(got.reason).toBe(fx.expect.reason);
    if (fx.expect.status === "approved") {
      // Un aprobado siempre declara y cumple el monto exacto del intent.
      expect(fx.expect.amountCents).toBe(Math.round(intentOf(fx).amount * 100));
    }
  });
});

describe("PAY-05 · contrato de avisos de webhook", () => {
  it.each(notices.map((f) => [label(f), f] as const))("%s", (_l, f) => {
    const got = NOTICE[f.data.kind]!(f.data);
    expect(got.ref).toBe(f.data.expect.ref);
    if (f.data.expect.type !== undefined)
      expect(got.type).toBe(f.data.expect.type);
  });
});

describe("PAY-05 · anti-PAN / anti-CVV en fixtures", () => {
  it.each(ALL.map((f) => [label(f), f] as const))(
    "%s no trae número de tarjeta ni CVV",
    (_l, f) => {
      expect(findCardData(f.raw)).toEqual([]);
    },
  );

  it("el detector marca un PAN completo y un security_code", () => {
    // Tarjeta de prueba pública (Visa de sandbox), armada en el test: nunca en un fixture.
    const pan = ["4507", "9900", "0000", "4905"].join("");
    expect(findCardData(JSON.stringify({ card_number: pan }))).toHaveLength(1);
    expect(
      findCardData(JSON.stringify({ card: { security_code: "123" } })),
    ).toEqual(["cvv:security_code"]);
    expect(
      findCardData(
        JSON.stringify({
          bin: "450799",
          last_four_digits: "4905",
          id: 98765432,
        }),
      ),
    ).toEqual([]);
  });
});
