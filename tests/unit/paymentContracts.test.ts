// @vitest-environment node
// PAY-05: test de contrato por proveedor (MP, Mobbex, Payway, Getnet) en forma
// de tabla. PAY-06 suma Nave (QR y Point), GO Cuotas, Directo y Clover; PAY-07,
// Ualá Bis, Viumi, Talo, dLocal Go y el cupón de MP (Rapipago / Pago Fácil),
// con sus devoluciones y la firma de dLocal. Cada fixture de tests/fixtures/payments/<proveedor>/<caso>.json
// pasa por el parse*/decide* real de supabase/functions/_shared y se compara
// con el estado esperado del intent y el monto leído en centavos.
// Sin red ni base: sólo lógica pura.
import { describe, expect, it } from "vitest";
import { parseMobbexRefund } from "@/supabase/functions/_shared/mobbexRefund";
import { parseGetnetRefund } from "@/supabase/functions/_shared/getnetRefund";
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
  parseRefund as paywayRefundResponse,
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
  type NaveChannel,
  type NaveEnv,
  evaluatePayment as evaluateNavePayment,
  approvedPaymentIdFromRequest,
  parseNotification as parseNaveNotification,
  paymentRequestOutcome,
  resolvePaymentCheckUrl,
} from "@/supabase/functions/_shared/nave";
import {
  decideIntentUpdate as decideGoCuotas,
  extractWebhookHint as goCuotasWebhookHint,
} from "@/supabase/functions/_shared/gocuotas";
import {
  decideIntentUpdate as decideDirecto,
  extractNotificationId as directoNotificationId,
  parseOrderResponse as parseDirectoOrder,
} from "@/supabase/functions/_shared/directo";
import {
  evaluateCloverPayment,
  payErrorOutcome as cloverPayErrorOutcome,
  parseCloverWebhook,
} from "@/supabase/functions/_shared/clover";
import {
  type Pagos360PaymentRequest,
  decidePagos360,
} from "@/supabase/functions/_shared/pagos360";
import {
  classifyRefundResponse as ualaRefundResponse,
  decideIntentUpdate as decideUala,
  parseWebhook as parseUalaWebhook,
  refundStateFromOrder as ualaRefundFromOrder,
} from "@/supabase/functions/_shared/ualabis";
import {
  decideIntentUpdate as decideViumi,
  orderAttributes as viumiOrderAttributes,
  orderTotalCents as viumiOrderTotalCents,
  parseWebhook as parseViumiWebhook,
} from "@/supabase/functions/_shared/viumi";
import {
  classifyRefundResponse as taloRefundResponse,
  decideIntentUpdate as decideTalo,
  parseWebhook as parseTaloWebhook,
  unwrap as taloUnwrap,
} from "@/supabase/functions/_shared/talo";
import {
  type DlocalCreds,
  classifyRefundResponse as dlocalRefundResponse,
  decideIntentUpdate as decideDlocal,
  expectedSignature as dlocalExpectedSignature,
  parseNotification as parseDlocalNotification,
  verifySignature as verifyDlocalSignature,
} from "@/supabase/functions/_shared/dlocalgo";
import { createHmac } from "node:crypto";
import { parseVoucher } from "@/supabase/functions/_shared/mpCupon";
import {
  buildMpManifest,
  signMpWebhook,
  verifyMpSignature,
} from "@/supabase/functions/_shared/mpSignature";
import {
  MP_SIGNATURE_DEFAULT_MODE,
  MP_SIGNATURE_TOLERANCE_SEC,
  type MpSignatureMode,
  decideMpSignature,
  parseSignatureMode,
} from "@/supabase/functions/_shared/mpWebhookSignature";
import {
  decideModo,
  parseCreatedIntention,
  parseIntentionStatus,
  parseNotification as parseModoNotification,
  parseTokenResponse as parseModoToken,
} from "@/supabase/functions/_shared/modo";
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
  /** Talo: recibido, faltante y excedente (pesos). */
  paid?: number | null;
  missing?: number;
  overpaid?: number;
  /** Id que el flujo re-consulta después (Nave: pago aprobado de la request). */
  ref?: string | null;
};
type Refund = {
  refund: NonNullable<PaymentFixture["expect"]["refund"]> | null;
  code?: string | null;
  ref?: string | null;
};
type Notice = {
  type?: string | null;
  ref: string | null;
  url?: string | null;
  hint?: Record<string, string | null>;
};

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
const need = (v: string | undefined, what: string, fx: PaymentFixture) => {
  if (!v) throw new Error(`fixture ${fx.kind} sin ${what}`);
  return v;
};

// MP: misma decisión para la order de un QR / Point que para la de un cupón.
const mpOrderOutcome = (fx: PaymentFixture): Outcome => {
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
  "mp.order": mpOrderOutcome,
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
  // Espejo de applyEvaluation (nave_server.ts): mismatch rechaza desde pending
  // igual que un rechazo; los estados post-pago ("other") no tocan el intent.
  "nave.payment": (fx) => {
    const intent = intentOf(fx);
    const ev = evaluateNavePayment(fx.payload, {
      intentId: intent.id,
      amount: intent.amount,
      paymentRequestId: intent.paymentRequestId ?? null,
    });
    const status: ContractStatus =
      ev.outcome === "mismatch"
        ? "rejected"
        : ev.outcome === "other"
          ? "ignore"
          : ev.outcome;
    return {
      status,
      amountCents: pesosToCents(ev.amount),
      reason:
        ev.outcome === "mismatch" ? "mismatch" : (ev.reasonCode ?? undefined),
    };
  },
  // Estado de la payment_request (no es el pago): SUCCESS_PROCESSED nunca
  // acredita por sí sola, obliga a verificar el pago aprobado (ref).
  "nave.payment_request": (fx) => {
    const o = paymentRequestOutcome(fx.payload, fx.channel ?? "qr");
    return {
      status: o === "check_payment" ? "pending" : o,
      amountCents: null,
      reason: o === "check_payment" ? "check_payment" : undefined,
      ref: approvedPaymentIdFromRequest(fx.payload),
    };
  },
  "gocuotas.order": (fx) => {
    const intent = intentOf(fx);
    const d = decideGoCuotas(fx.payload, intent.amount, intent.id);
    const cents = obj(fx.payload).amount_in_cents;
    return {
      status: d.status,
      amountCents: typeof cents === "number" ? cents : null,
      reason: d.reason,
    };
  },
  // Directo: Success aprueba aunque el capital difiera del precio (ADR-181);
  // queda marcado para revisar (reason capital_differs).
  "directo.order_status": (fx) => {
    const intent = intentOf(fx);
    if (!intent.merchantOrderId)
      throw new Error(`fixture ${fx.kind} sin merchantOrderId`);
    const d = decideDirecto(fx.payload, {
      merchantOrderId: intent.merchantOrderId,
      amount: intent.amount,
    });
    return {
      status: d.status,
      amountCents: pesosToCents(obj(fx.payload).amount),
      reason:
        d.reason ?? (d.credit?.capital_differs ? "capital_differs" : undefined),
    };
  },
  // Espejo de applyEvaluation (clover_server.ts): mismatch → rejected.
  "clover.payment": (fx) => {
    const intent = intentOf(fx);
    const ev = evaluateCloverPayment(fx.payload, {
      intentId: intent.id,
      amount: intent.amount,
    });
    return {
      status: ev.outcome === "mismatch" ? "rejected" : ev.outcome,
      amountCents: ev.amountCents,
      reason: ev.reason ?? undefined,
    };
  },
  "clover.pay_error": (fx) => {
    const o = cloverPayErrorOutcome(fx.httpStatus ?? 500, fx.payload);
    return { status: o.outcome, amountCents: null, reason: o.reason };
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
  // PAY-02 · MODO: la intención re-consultada (GET /ecommerce/payment-intention/{id}).
  "modo.payment_intention": (fx) => {
    const intent = intentOf(fx);
    const remote = parseIntentionStatus(fx.payload);
    const d = decideModo({
      expectedAmount: intent.amount,
      intentId: intent.id,
      remote,
    });
    return {
      status: d.status,
      amountCents: pesosToCents(remote.amount),
      reason: d.reason,
    };
  },
  // PAY-07 · Ualá Bis: la orden re-consultada (el monto viene en PESOS).
  "ualabis.order": (fx) => {
    const intent = intentOf(fx);
    const d = decideUala(fx.payload, {
      amount: intent.amount,
      intentId: intent.id,
      orderUuid: need(intent.orderUuid, "orderUuid", fx),
    });
    return {
      status: d.status,
      amountCents: pesosToCents(obj(fx.payload).amount),
      reason: d.reason,
    };
  },
  // Viumi: sin referencia externa; cuenta sólo la orden guardada en el intent.
  "viumi.order": (fx) => {
    const intent = intentOf(fx);
    const d = decideViumi(fx.payload, {
      amount: intent.amount,
      orderUuid: need(intent.orderUuid, "orderUuid", fx),
    });
    const attrs = viumiOrderAttributes(fx.payload)?.attrs ?? {};
    return {
      status: d.status,
      amountCents: viumiOrderTotalCents(attrs),
      reason: d.reason,
    };
  },
  // Talo: amountCents = el precio del pago, que es lo que se acredita (también
  // en un OVERPAID: la diferencia queda aparte, para devolver).
  "talo.payment": (fx) => {
    const intent = intentOf(fx);
    const d = decideTalo(fx.payload, {
      amount: intent.amount,
      intentId: intent.id,
      paymentId: need(intent.paymentId, "paymentId", fx),
    });
    return {
      status: d.status,
      amountCents: pesosToCents(obj(taloUnwrap(fx.payload)?.price).amount),
      reason: d.reason,
      paid: d.paid,
      missing: d.missing,
      overpaid: d.overpaid,
    };
  },
  "dlocalgo.payment": (fx) => {
    const intent = intentOf(fx);
    const d = decideDlocal(fx.payload, {
      amount: intent.amount,
      intentId: intent.id,
      paymentId: need(intent.paymentId, "paymentId", fx),
    });
    return {
      status: d.status,
      amountCents: pesosToCents(obj(fx.payload).amount),
      reason: d.reason,
    };
  },
  // Cupón Rapipago / Pago Fácil: es una order online de MP (ADR-180).
  "mp_cupon.order": mpOrderOutcome,
};

// PAY-07: devoluciones (respuesta del POST y estado re-consultado).
const REFUND: Record<string, (fx: PaymentFixture) => Refund> = {
  "ualabis.refund_response": (fx) => {
    const r = ualaRefundResponse(fx.httpStatus ?? 200, fx.payload);
    return { refund: r.state, code: r.code };
  },
  "ualabis.refund_order": (fx) => ({
    refund: ualaRefundFromOrder(fx.payload, fx.refundHint ?? null),
  }),
  "talo.refund_response": (fx) => {
    const r = taloRefundResponse(fx.httpStatus ?? 200, fx.payload);
    return { refund: r.state, code: r.code, ref: r.ref };
  },
  "dlocalgo.refund_response": (fx) => {
    const r = dlocalRefundResponse(fx.httpStatus ?? 200, fx.payload);
    return { refund: r.state, code: r.code, ref: r.ref };
  },
  // PAY-21: POST {v2}/payments/{id}/refunds (monto pedido en centavos).
  "payway.refund_response": (fx) => {
    const r = paywayRefundResponse(fx.httpStatus ?? 200, fx.payload, fx.expect.amountCents ?? 0);
    return { refund: r.state, code: r.code, ref: r.ref };
  },
  // PAY-22: funciones puras sin Edge todavía (enabled:false en el registro).
  "mobbex.refund_response": (fx) => {
    const r = parseMobbexRefund(fx.httpStatus ?? 200, fx.payload, fx.intent?.paymentId ?? null);
    return { refund: r.state, code: r.code, ref: r.ref };
  },
  "getnet.refund_response": (fx) => {
    const r = parseGetnetRefund(fx.httpStatus ?? 200, fx.payload, need(fx.intent?.paymentId, "paymentId", fx));
    return { refund: r.state, code: r.code, ref: r.ref };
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
  "nave.notification": (fx) => {
    const n = parseNaveNotification(fx.payload);
    if (!n) return { type: null, ref: null, url: null };
    if (n.kind === "payment_request")
      return { type: n.kind, ref: n.paymentRequestId, url: null };
    return {
      type: n.kind,
      ref: n.paymentId,
      url: resolvePaymentCheckUrl(n, fx.env ?? "prod", fx.channel ?? "qr"),
    };
  },
  "gocuotas.webhook": (fx) => {
    const h = goCuotasWebhookHint(fx.payload);
    return { ref: h.orderId, hint: { reference: h.reference } };
  },
  "directo.order_created": (fx) => ({
    ref: parseDirectoOrder(fx.payload)?.merchantOrderId ?? null,
  }),
  "directo.webhook": (fx) => ({ ref: directoNotificationId(fx.payload) }),
  "clover.webhook": (fx): Notice => {
    const w = parseCloverWebhook(fx.payload);
    if (!w) return { type: null, ref: null };
    if (w.kind === "verification")
      return { type: w.kind, ref: null, hint: { code: w.code } };
    const m = w.merchants[0];
    return {
      type: w.kind,
      ref: m?.paymentIds[0] ?? null,
      hint: { merchantId: m?.merchantId ?? null },
    };
  },
  "ualabis.webhook": (fx) => {
    const w = parseUalaWebhook(fx.payload);
    return w
      ? {
          ref: w.uuid,
          hint: { externalReference: w.externalReference, status: w.status },
        }
      : { ref: null };
  },
  "viumi.webhook": (fx) => {
    const w = parseViumiWebhook(fx.payload);
    return w
      ? {
          ref: w.uuid,
          hint: { status: w.status, paymentStatus: w.paymentStatus },
        }
      : { ref: null };
  },
  "talo.webhook": (fx) => {
    const w = parseTaloWebhook(fx.payload);
    return w
      ? { ref: w.paymentId, hint: { externalId: w.externalId } }
      : { ref: null };
  },
  // La firma se verifica aparte (async): acá sólo la pista del cuerpo.
  "dlocalgo.notification": (fx) => {
    const n = parseDlocalNotification(fx.payload);
    return { ref: n.paymentId, hint: { refundId: n.refundId } };
  },
  // PAY-02 · MODO: el aviso account-level sólo da el id a re-consultar.
  "modo.notification": (fx) => {
    const n = parseModoNotification(fx.payload);
    return n
      ? {
          ref: n.id,
          hint: { externalIntentionId: n.externalIntentionId, status: n.status },
        }
      : { ref: null };
  },
  "modo.created": (fx): Notice => {
    const c = parseCreatedIntention(fx.payload);
    return c.ok
      ? { ref: c.intention.id, hint: { initPoint: c.intention.initPoint } }
      : { ref: null, hint: { error: c.error } };
  },
  "modo.token": (fx) => ({
    ref: parseModoToken(fx.payload, Date.parse("2026-12-29T10:00:00Z"))?.token ?? null,
  }),
  // El cupón listo para mostrar: ref = ticket_url oficial de MP.
  "mp_cupon.voucher": (fx) => {
    const v = parseVoucher(fx.payload, new Date("2026-12-29T10:00:00Z"));
    return v
      ? {
          ref: v.ticket_url,
          hint: {
            method: v.payment_method,
            barcode: v.barcode_content,
            reference: v.reference,
            expiresAt: v.expires_at,
          },
        }
      : { ref: null };
  },
};

const ALL = loadAllPaymentFixtures();
const decisions = ALL.filter((f) => f.data.kind in DECIDE);
const notices = ALL.filter((f) => f.data.kind in NOTICE);
const refunds = ALL.filter((f) => f.data.kind in REFUND);
const label = (f: LoadedFixture) => `${f.provider}/${f.name}`;
const PAY05_PROVIDERS = ["mp", "mobbex", "payway", "getnet"];
const PAY06_PROVIDERS = ["nave", "gocuotas", "directo", "clover"];
const PAY07_PROVIDERS = ["ualabis", "viumi", "talo", "dlocalgo", "mp_cupon"];
const CONTRACT_PROVIDERS = [
  ...PAY05_PROVIDERS,
  "pagos360",
  "modo",
  ...PAY06_PROVIDERS,
  ...PAY07_PROVIDERS,
];

describe("PAY-05 · fixtures de pagos", () => {
  it("hay al menos 20 casos y cubren MP, Mobbex, Payway, Getnet, Pagos360, MODO, Nave, GO Cuotas, Directo, Clover, Ualá Bis, Viumi, Talo, dLocal Go y MP cupón", () => {
    expect(ALL.length).toBeGreaterThanOrEqual(20);
    expect(new Set(ALL.map((f) => f.provider))).toEqual(
      new Set(CONTRACT_PROVIDERS),
    );
  });

  it.each(ALL.map((f) => [label(f), f] as const))(
    "%s tiene _source, kind conocido y expect",
    (_l, f) => {
      expect(typeof f.data._source).toBe("string");
      expect(f.data._source.trim().length).toBeGreaterThan(0);
      expect(
        f.data.kind in DECIDE || f.data.kind in NOTICE || f.data.kind in REFUND,
      ).toBe(true);
      expect(f.data.kind.startsWith(`${f.provider}.`)).toBe(true);
      expect(f.data.expect).toBeTruthy();
    },
  );

  it("por proveedor hay al menos un aprobado y un no aprobado", () => {
    for (const p of CONTRACT_PROVIDERS) {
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
    if (fx.expect.ref !== undefined) expect(got.ref).toBe(fx.expect.ref);
    if (fx.expect.paid !== undefined) expect(got.paid).toBe(fx.expect.paid);
    if (fx.expect.missing !== undefined)
      expect(got.missing).toBe(fx.expect.missing);
    if (fx.expect.overpaid !== undefined)
      expect(got.overpaid).toBe(fx.expect.overpaid);
    // Un aprobado siempre declara y cumple el monto exacto del intent. Única
    // excepción: Directo informa el capital del crédito, que puede diferir del
    // precio (ADR-181); aprueba igual y queda marcado capital_differs.
    if (fx.expect.status === "approved" && got.reason !== "capital_differs") {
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
    if (f.data.expect.url !== undefined)
      expect(got.url).toBe(f.data.expect.url);
    if (f.data.expect.hint !== undefined)
      expect(got.hint).toEqual(f.data.expect.hint);
  });
});

describe("PAY-06 · cobertura por proveedor (Nave, GO Cuotas, Directo, Clover)", () => {
  it.each(PAY06_PROVIDERS)(
    "%s tiene aprobado, rechazado, monto distinto, referencia ajena y aviso",
    (p) => {
      const mine = decisions.filter((f) => f.provider === p).map((f) => f.data);
      expect(mine.some((fx) => fx.expect.status === "approved")).toBe(true);
      // Directo no tiene "rechazado": un crédito no otorgado llega como Cancel.
      expect(
        mine.some(
          (fx) =>
            fx.expect.status === "rejected" || fx.expect.status === "cancelled",
        ),
      ).toBe(true);
      for (const c of ["amount_mismatch", "foreign_reference"] as const) {
        const cases = mine.filter((fx) => fx.case === c);
        expect(cases.length, `${p} ${c}`).toBeGreaterThan(0);
        // Ningún caso de monto distinto o referencia ajena acredita por el
        // monto del intent (Directo aprueba marcando capital_differs).
        for (const fx of cases) {
          const got = DECIDE[fx.kind]!(fx);
          expect(
            got.status !== "approved" || got.reason === "capital_differs",
            `${p} ${c}`,
          ).toBe(true);
        }
      }
      expect(notices.some((f) => f.provider === p)).toBe(true);
    },
  );
});

describe("PAY-07 · contrato de devoluciones", () => {
  it.each(refunds.map((f) => [label(f), f] as const))("%s", (_l, f) => {
    const got = REFUND[f.data.kind]!(f.data);
    expect(got.refund).toBe(f.data.expect.refund);
    if (f.data.expect.code !== undefined)
      expect(got.code).toBe(f.data.expect.code);
    if (f.data.expect.ref !== undefined)
      expect(got.ref).toBe(f.data.expect.ref);
  });
});

describe("PAY-07 · cobertura (Ualá Bis, Viumi, Talo, dLocal Go, MP cupón)", () => {
  it.each(PAY07_PROVIDERS)(
    "%s tiene aprobado, no aprobado, monto distinto, referencia ajena y aviso",
    (p) => {
      const mine = decisions.filter((f) => f.provider === p).map((f) => f.data);
      expect(mine.some((fx) => fx.expect.status === "approved")).toBe(true);
      expect(mine.some((fx) => fx.expect.status !== "approved")).toBe(true);
      for (const c of ["amount_mismatch", "foreign_reference"] as const) {
        const cases = mine.filter((fx) => fx.case === c);
        expect(cases.length, `${p} ${c}`).toBeGreaterThan(0);
        for (const fx of cases)
          expect(DECIDE[fx.kind]!(fx).status, `${p} ${c}`).not.toBe("approved");
      }
      expect(notices.some((f) => f.provider === p)).toBe(true);
    },
  );

  // Viumi no publica devoluciones por API y el cupón se cobra en efectivo.
  it.each(["ualabis", "talo", "dlocalgo", "payway", "mobbex", "getnet"])("%s tiene devolución", (p) => {
    expect(refunds.some((f) => f.provider === p)).toBe(true);
  });

  it("Ualá: PROCCESED (typo de la doc) se trata como pagado", () => {
    const fx = loadPaymentFixture("ualabis", "order-proccesed-typo").data;
    expect(obj(fx.payload).status).toBe("PROCCESED");
    expect(DECIDE[fx.kind]!(fx).status).toBe("approved");
  });

  it("Talo: UNDERPAID queda pendiente con lo que falta; OVERPAID acredita el precio", () => {
    const under = loadPaymentFixture("talo", "payment-underpaid").data;
    const u = DECIDE[under.kind]!(under);
    expect(u.status).toBe("pending");
    expect(u.missing).toBe(5000);
    const over = loadPaymentFixture("talo", "payment-overpaid").data;
    const o = DECIDE[over.kind]!(over);
    expect(o.status).toBe("approved");
    expect(o.amountCents).toBe(Math.round(intentOf(over).amount * 100));
    expect(o.overpaid).toBe(1500);
  });
});

describe("PAY-07 · firma V2-HMAC-SHA256 de dLocal Go", () => {
  // Clave de prueba armada en el test: nunca una credencial real.
  const CREDS: DlocalCreds = {
    apiKey: "pay07-test-api-key",
    secretKey: "pay07-test-secret-key",
  };
  const header = (hex: string) => `V2-HMAC-SHA256, Signature: ${hex}`;
  const signed = ALL.filter(
    (f) => f.data.kind === "dlocalgo.notification" && f.data.signature,
  );

  const headerFor = async (fx: PaymentFixture, raw: string) => {
    switch (fx.signature) {
      case "valid":
        return header(await dlocalExpectedSignature(CREDS, raw));
      case "wrong_key":
        return header(
          await dlocalExpectedSignature(
            { ...CREDS, secretKey: "otra-clave-de-prueba" },
            raw,
          ),
        );
      case "tampered_body":
        return header(
          await dlocalExpectedSignature(CREDS, `${raw.slice(0, -1)} }`),
        );
      default:
        return `HMAC-SHA256 ${await dlocalExpectedSignature(CREDS, raw)}`;
    }
  };

  it("hay notificaciones firmadas válidas e inválidas", () => {
    expect(signed.some((f) => f.data.expect.signatureValid === true)).toBe(
      true,
    );
    expect(signed.some((f) => f.data.expect.signatureValid === false)).toBe(
      true,
    );
  });

  it.each(signed.map((f) => [label(f), f] as const))("%s", async (_l, f) => {
    const raw = JSON.stringify(f.data.payload);
    const ok = await verifyDlocalSignature(
      CREDS,
      raw,
      await headerFor(f.data, raw),
    );
    expect(ok).toBe(f.data.expect.signatureValid);
  });

  it("sin header o con la firma de un cuerpo distinto, se rechaza", async () => {
    const raw = JSON.stringify({ payment_id: "DP-54354" });
    expect(await verifyDlocalSignature(CREDS, raw, null)).toBe(false);
    const other = await dlocalExpectedSignature(
      CREDS,
      JSON.stringify({ payment_id: "DP-99999" }),
    );
    expect(await verifyDlocalSignature(CREDS, raw, header(other))).toBe(false);
  });
});

describe("PAY-09 · firma x-signature de Mercado Pago (opcional, report por defecto)", () => {
  // Clave de prueba armada en el test: nunca la clave real de la app.
  const SECRET = "pay09-test-webhook-secret";
  // Reloj fijo: los ts de los fixtures son relativos a este instante.
  const NOW = Date.parse("2026-11-17T13:00:30Z");
  const signedMp = ALL.filter(
    (f) => f.data.kind === "mp.notification" && f.data.mpSignature,
  );

  // Igual que mpWebhookHandlers: data.id de la query; si no vino, el del aviso.
  const dataIdOf = (fx: PaymentFixture): string =>
    new URLSearchParams(fx.query ?? "").get("data.id") ||
    parseOrderNotification(
      new URL(`https://hook.test/mp_webhook?${fx.query ?? ""}`),
      fx.payload,
    ).orderId ||
    "";
  const tsOf = (fx: PaymentFixture) => {
    const s = fx.mpSignature!;
    return s.tsUnit === "ms" ? `${s.ts}000` : s.ts;
  };

  /** Headers x-signature / x-request-id que manda el aviso del fixture. */
  const headersFor = async (
    fx: PaymentFixture,
  ): Promise<{ signature: string | null; requestId: string }> => {
    const s = fx.mpSignature!;
    const id = dataIdOf(fx);
    const ts = tsOf(fx);
    switch (s.case) {
      case "valid":
        return {
          signature: await signMpWebhook(SECRET, id, s.requestId, ts),
          requestId: s.requestId,
        };
      case "wrong_key":
        return {
          signature: await signMpWebhook(
            "otra-clave-de-prueba",
            id,
            s.requestId,
            ts,
          ),
          requestId: s.requestId,
        };
      case "other_request_id":
        return {
          signature: await signMpWebhook(SECRET, id, `${s.requestId}-otro`, ts),
          requestId: s.requestId,
        };
      case "other_data_id":
        return {
          signature: await signMpWebhook(SECRET, `${id}9`, s.requestId, ts),
          requestId: s.requestId,
        };
      case "missing":
        return { signature: null, requestId: s.requestId };
      case "no_ts": {
        const v1 = (await signMpWebhook(SECRET, id, s.requestId, ts)).split(
          "v1=",
        )[1];
        return { signature: `v1=${v1}`, requestId: s.requestId };
      }
    }
  };

  const decide = async (
    fx: PaymentFixture,
    mode: MpSignatureMode,
    secret: string | null = SECRET,
  ) => {
    const h = await headersFor(fx);
    return decideMpSignature({
      mode,
      secret,
      signature: h.signature,
      requestId: h.requestId,
      dataId: dataIdOf(fx),
      nowMs: NOW,
    });
  };

  it("cubre válida (s y ms), clave ajena, request-id y data.id ajenos, sin header, sin ts y fuera de ventana", () => {
    const reasons = new Set(signedMp.map((f) => f.data.expect.signatureReason));
    expect(reasons).toEqual(
      new Set([
        null,
        "signature_invalid",
        "signature_missing",
        "signature_no_ts",
        "signature_expired",
      ]),
    );
    expect(signedMp.some((f) => f.data.mpSignature!.tsUnit === "ms")).toBe(
      true,
    );
    expect(signedMp.some((f) => f.data.expect.type === "order")).toBe(true);
  });

  it("el modo por defecto es report: sin fila o con un valor desconocido nunca es enforce", () => {
    expect(MP_SIGNATURE_DEFAULT_MODE).toBe("report");
    for (const v of [
      undefined,
      null,
      "",
      "ENFORCE",
      "on",
      true,
      1,
      { mode: "enforce" },
    ]) {
      expect(parseSignatureMode(v)).toBe("report");
    }
    expect(parseSignatureMode("enforce")).toBe("enforce");
    expect(parseSignatureMode("off")).toBe("off");
  });

  it.each(
    signedMp
      .filter((f) => f.data.expect.manifest)
      .map((f) => [label(f), f] as const),
  )(
    "%s: manifest de la doc y HMAC-SHA256 hex (contra node:crypto)",
    async (_l, f) => {
      const s = f.data.mpSignature!;
      const manifest = buildMpManifest(
        dataIdOf(f.data),
        s.requestId,
        tsOf(f.data),
      );
      expect(manifest).toBe(f.data.expect.manifest);
      const v1 = createHmac("sha256", SECRET).update(manifest).digest("hex");
      expect(
        await signMpWebhook(
          SECRET,
          dataIdOf(f.data),
          s.requestId,
          tsOf(f.data),
        ),
      ).toBe(`ts=${tsOf(f.data)},v1=${v1}`);
    },
  );

  it("data.id alfanumérico (order, ts en ms) va en minúsculas: manifest y HMAC armados aparte", async () => {
    const fx = signedMp.find((f) => f.data.expect.type === "order")!.data;
    const id = dataIdOf(fx);
    const rid = fx.mpSignature!.requestId;
    const ts = tsOf(fx);
    expect(id).not.toBe(id.toLowerCase());
    expect(ts).toHaveLength(13);
    const manifest = `id:${id.toLowerCase()};request-id:${rid};ts:${ts};`;
    expect(buildMpManifest(id, rid, ts)).toBe(manifest);
    const v1 = createHmac("sha256", SECRET).update(manifest).digest("hex");
    expect(await signMpWebhook(SECRET, id, rid, ts)).toBe(`ts=${ts},v1=${v1}`);
  });

  it.each(signedMp.map((f) => [label(f), f] as const))(
    "%s: report anota el motivo y sigue; enforce sólo corta si la firma no valida; off no mira",
    async (_l, f) => {
      const reason = f.data.expect.signatureReason ?? null;
      expect(await decide(f.data, "report")).toEqual({
        action: "continue",
        reason,
      });
      expect(await decide(f.data, "enforce")).toEqual(
        reason
          ? { action: "reject", reason }
          : { action: "continue", reason: null },
      );
      expect(await decide(f.data, "off")).toEqual({
        action: "continue",
        reason: null,
      });
    },
  );

  it.each(signedMp.map((f) => [label(f), f] as const))(
    "%s sin secreto cargado: signature_missing_secret y nunca corta",
    async (_l, f) => {
      for (const mode of ["report", "enforce"] as const) {
        expect(await decide(f.data, mode, null)).toEqual({
          action: "continue",
          reason: "signature_missing_secret",
        });
      }
    },
  );

  it("ventana anti-replay: la misma firma válida vence pasados 10 min (en s y en ms)", async () => {
    expect(MP_SIGNATURE_TOLERANCE_SEC).toBe(600);
    for (const f of signedMp.filter(
      (x) =>
        x.data.mpSignature!.case === "valid" &&
        x.data.expect.signatureReason === null,
    )) {
      const h = await headersFor(f.data);
      const tsMs = Number(f.data.mpSignature!.ts) * 1000;
      const at = (nowMs: number) =>
        verifyMpSignature({
          secret: SECRET,
          signature: h.signature,
          requestId: h.requestId,
          dataId: dataIdOf(f.data),
          nowMs,
          toleranceSec: MP_SIGNATURE_TOLERANCE_SEC,
        });
      expect(await at(tsMs + 599_000), label(f)).toBe("valid");
      expect(await at(tsMs + 601_000), label(f)).toBe("expired");
      expect(await at(tsMs - 601_000), label(f)).toBe("expired");
    }
  });
});

describe("PAY-06 · Nave anti-SSRF (resolvePaymentCheckUrl)", () => {
  const PAY = "f7e6d5c4-b3a2-4c1d-8e9f-a0b1c2d3e4f5";
  const path = `/integrations/payments/${PAY}`;
  const resolve = (
    url: string,
    env: NaveEnv = "prod",
    ch: NaveChannel = "qr",
  ) =>
    resolvePaymentCheckUrl({ paymentId: PAY, paymentCheckUrl: url }, env, ch);

  it.each([
    `https://pagos.example.com${path}`,
    `https://api.ranty.io.example.com${path}`,
    `https://api.ranty.io@example.com${path}`,
    `https://example.com/?u=https://api.ranty.io${path}`,
    `http://api.ranty.io${path}`,
    `https://api.ranty.io:8443${path}`,
    `https://api.ranty.io${path}?redirect=https://example.com`,
    `https://api-sandbox.ranty.io${path}`,
    "http://169.254.169.254/latest/meta-data",
    "no-es-una-url",
  ])("rechaza %s y consulta la base confiable de Nave", (url) => {
    const got = resolve(url);
    expect(got).toBe(`https://api.ranty.io${path}`);
    expect(new URL(got!).hostname).toBe("api.ranty.io");
  });

  it("en sandbox sólo acepta hosts de sandbox", () => {
    expect(resolve(`https://api.ranty.io${path}`, "sandbox", "point")).toBe(
      `https://e3-api.ranty.io${path}`,
    );
    expect(
      resolve(`https://api-sandbox.ranty.io${path}`, "sandbox", "point"),
    ).toBe(`https://api-sandbox.ranty.io${path}`);
  });

  it("un payment_id inseguro no consulta nada", () => {
    expect(
      resolvePaymentCheckUrl(
        {
          paymentId: "../payments",
          paymentCheckUrl: `https://api.ranty.io${path}`,
        },
        "prod",
        "qr",
      ),
    ).toBeNull();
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
