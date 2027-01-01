// @vitest-environment node
// PAY-22 (ADR-305): devolución en Mobbex, Getnet, Nave y GO Cuotas.
// Mobbex y Getnet documentan el endpoint: funciones puras + fixtures
// sintéticos (la respuesta del POST se cubre en paymentContracts.test.ts).
// Nave y GO Cuotas no: el registro dice "Se devuelve desde el panel de …".
// Sin red ni base.
import { describe, expect, it } from "vitest";
import {
  arDay,
  checkMobbexRefundTarget,
  mobbexRefundUrl,
  parseMobbexRefund,
  planMobbexRefund,
} from "@/supabase/functions/_shared/mobbexRefund";
import {
  checkGetnetRefundTarget,
  getnetCancelPath,
  getnetRefundPath,
  parseGetnetRefund,
  planGetnetRefund,
} from "@/supabase/functions/_shared/getnetRefund";
import {
  PANEL_REFUND_PROVIDERS,
  REFUND_PROVIDERS,
  buildRefundChoices,
  panelRefundMessage,
  panelRefundProviderFor,
  refundProviderFor,
} from "@/lib/payments/refundProviders";
import { loadPaymentFixture } from "../fixtures/payments/load";

const PAID_AT = "2027-01-01T13:00:00Z"; // 10:00 en Argentina
const SAME_DAY = new Date("2027-01-02T02:30:00Z"); // 23:30 del 1/1 en Argentina
const NEXT_DAY = new Date("2027-01-02T03:30:00Z"); // 00:30 del 2/1 en Argentina

describe("Mobbex · plan de la devolución", () => {
  it("día calendario argentino", () => {
    expect(arDay(PAID_AT)).toBe("2027-01-01");
    expect(arDay(SAME_DAY)).toBe("2027-01-01");
    expect(arDay(NEXT_DAY)).toBe("2027-01-02");
    expect(arDay("no-fecha")).toBeNull();
  });

  it("el monto va siempre explícito, en pesos", () => {
    expect(planMobbexRefund({ amount: 125, paid: 125, paidAt: PAID_AT, now: SAME_DAY })).toEqual({
      ok: true,
      body: { total: 125 },
      kind: "cancel",
    });
    expect(planMobbexRefund({ amount: 125, paid: 125, paidAt: PAID_AT, now: NEXT_DAY })).toMatchObject({ kind: "refund" });
    expect(planMobbexRefund({ amount: 40.5, paid: 125, paidAt: PAID_AT, now: NEXT_DAY })).toEqual({
      ok: true,
      body: { total: 40.5 },
      kind: "partial",
    });
  });

  it("parcial en el día, monto inválido o mayor a lo cobrado: no se pide", () => {
    expect(planMobbexRefund({ amount: 40, paid: 125, paidAt: PAID_AT, now: SAME_DAY })).toEqual({
      ok: false,
      code: "mobbex_partial_same_day",
    });
    expect(planMobbexRefund({ amount: 0, paid: 125, paidAt: PAID_AT, now: NEXT_DAY })).toMatchObject({ code: "invalid_amount" });
    expect(planMobbexRefund({ amount: 126, paid: 125, paidAt: PAID_AT, now: NEXT_DAY })).toMatchObject({ code: "exceed_amount" });
    expect(planMobbexRefund({ amount: 10, paid: 125, paidAt: "x", now: NEXT_DAY })).toMatchObject({ code: "needs_review:paid_at" });
  });

  it("URL del endpoint documentado", () => {
    expect(mobbexRefundUrl("op 1")).toBe("https://api.mobbex.com/p/operations/op%201/refund");
  });

  it("respuesta: sin red, 401 y 404", () => {
    expect(parseMobbexRefund(0, null, "op")).toMatchObject({ state: "failed", code: "retry_network" });
    expect(parseMobbexRefund(401, {}, "op")).toMatchObject({ code: "not_connected" });
    expect(parseMobbexRefund(404, {}, "op")).toMatchObject({ code: "payment_not_found" });
    expect(parseMobbexRefund(200, { foo: 1 }, "op")).toMatchObject({ code: "needs_review:unknown_response" });
    expect(parseMobbexRefund(200, { result: false, code: "POS:POS_ACTION_REQUIRED" }, "op")).toMatchObject({
      code: "mobbex_pos_required",
    });
  });

  it("re-consulta de la operación antes de pedir", () => {
    const fx = loadPaymentFixture("mobbex", "operation-approved").data;
    const id = fx.intent!.id;
    expect(checkMobbexRefundTarget(fx.payload, id, 12500)).toBeNull();
    expect(checkMobbexRefundTarget(fx.payload, id, 12600)).toBe("exceed_amount");
    expect(checkMobbexRefundTarget(fx.payload, "otro", 100)).toBe("needs_review:reference_mismatch");
    expect(checkMobbexRefundTarget({ result: false }, id, 100)).toBe("payment_not_found");
    const op = (code: string) => ({
      result: true,
      data: { transaction: { payment: { id: "op", reference: id, status: { code }, total: 12500 } } },
    });
    expect(checkMobbexRefundTarget(op("602"), id, 100)).toBe("already_refunded");
    expect(checkMobbexRefundTarget(op("601"), id, 100)).toBe("already_refunded");
    expect(checkMobbexRefundTarget(op("2"), id, 100)).toBe("not_paid");
    expect(checkMobbexRefundTarget(op("400"), id, 100)).toBe("not_refundable");
    expect(checkMobbexRefundTarget(op("abc"), id, 100)).toMatch(/^needs_review:payment_status_/);
  });
});

describe("Getnet · plan de la devolución", () => {
  const PID = "3f1c2b7e-9a4d-4e6b-8c2f-5d7a1e9b0c34";
  const base = { credential: "global" as const, paymentId: PID, paid: 125, paidAt: PAID_AT };

  it("en el día y total: anulación sin cuerpo", () => {
    expect(planGetnetRefund({ ...base, amount: 125, now: SAME_DAY })).toEqual({
      ok: true,
      path: getnetCancelPath(PID),
      body: null,
      kind: "cancel",
    });
  });

  it("desde D+1: devolución con el monto en centavos (total o parcial)", () => {
    expect(planGetnetRefund({ ...base, amount: 125, now: NEXT_DAY })).toEqual({
      ok: true,
      path: getnetRefundPath(PID),
      body: { amount: 12500 },
      kind: "refund",
    });
    expect(planGetnetRefund({ ...base, amount: 40.5, now: NEXT_DAY })).toMatchObject({ body: { amount: 4050 } });
  });

  it("no se pide: parcial en el día, Geopagos, sin payment_id o monto de más", () => {
    expect(planGetnetRefund({ ...base, amount: 40, now: SAME_DAY })).toEqual({ ok: false, code: "getnet_partial_same_day" });
    expect(planGetnetRefund({ ...base, credential: "geopagos", amount: 125, now: NEXT_DAY })).toMatchObject({
      code: "provider_refund_unavailable",
    });
    expect(planGetnetRefund({ ...base, paymentId: "orden-123", amount: 125, now: NEXT_DAY })).toMatchObject({
      code: "payment_not_found",
    });
    expect(planGetnetRefund({ ...base, amount: 130, now: NEXT_DAY })).toMatchObject({ code: "exceed_amount" });
    expect(planGetnetRefund({ ...base, amount: -1, now: NEXT_DAY })).toMatchObject({ code: "invalid_amount" });
  });

  it("respuesta: estados y errores", () => {
    expect(parseGetnetRefund(201, { payment_id: PID, status: "Refunded" }, PID).state).toBe("refunded");
    expect(parseGetnetRefund(201, { status: "Pending" }, PID).state).toBe("initiated");
    expect(parseGetnetRefund(201, { status: "Raro" }, PID).code).toBe("needs_review:status_raro");
    expect(parseGetnetRefund(201, "x", PID).code).toBe("needs_review:unparsed_response");
    expect(parseGetnetRefund(401, {}, PID).code).toBe("not_connected");
    expect(parseGetnetRefund(404, {}, PID).code).toBe("payment_not_found");
    expect(parseGetnetRefund(409, {}, PID).code).toBe("refund_in_progress");
    expect(parseGetnetRefund(0, null, PID).code).toBe("retry_network");
  });

  it("re-consulta del pago antes de pedir", () => {
    expect(checkGetnetRefundTarget({ status: "APPROVED" })).toBeNull();
    expect(checkGetnetRefundTarget({ status: "CAPTURED" })).toBeNull();
    expect(checkGetnetRefundTarget({ status: "REFUNDED" })).toBe("already_refunded");
    expect(checkGetnetRefundTarget({ status: "CANCELED" })).toBe("already_refunded");
    expect(checkGetnetRefundTarget({ status: "DENIED" })).toBe("not_refundable");
    expect(checkGetnetRefundTarget({ status: "PENDING" })).toBe("not_paid");
    expect(checkGetnetRefundTarget({ status: "OTRO" })).toBe("needs_review:payment_status_otro");
    expect(checkGetnetRefundTarget(null)).toBe("payment_not_found");
  });
});

describe("registro: medios que se devuelven desde el panel", () => {
  it("una fila por proveedor, todas deshabilitadas, con fuente", () => {
    expect(Object.keys(PANEL_REFUND_PROVIDERS).sort()).toEqual(["getnet", "gocuotas", "mobbex", "nave"]);
    for (const p of Object.values(PANEL_REFUND_PROVIDERS)) {
      expect(p.enabled).toBe(false);
      expect(p.source).toMatch(/^https:\/\//);
    }
    expect(PANEL_REFUND_PROVIDERS.mobbex.api).toBe("documented");
    expect(PANEL_REFUND_PROVIDERS.getnet.api).toBe("documented");
    expect(PANEL_REFUND_PROVIDERS.nave).toMatchObject({ api: "none", partial: null });
    expect(PANEL_REFUND_PROVIDERS.gocuotas).toMatchObject({ api: "none", partial: null });
  });

  it("no se mezcla con el registro integrado de PAY-20", () => {
    for (const m of ["mobbex", "getnet", "getnet_point", "nave", "nave_point", "gocuotas"]) {
      expect(refundProviderFor(m)).toBeNull();
      expect(panelRefundProviderFor(m)).not.toBeNull();
    }
    for (const k of Object.keys(REFUND_PROVIDERS)) expect(panelRefundProviderFor(k)).toBeNull();
    expect(panelRefundProviderFor(null)).toBeNull();
  });

  it("texto del wizard", () => {
    expect(panelRefundMessage(PANEL_REFUND_PROVIDERS.nave)).toBe("Se devuelve desde el panel de Nave.");
    expect(panelRefundMessage(PANEL_REFUND_PROVIDERS.gocuotas)).toBe("Se devuelve desde el panel de GO Cuotas.");
  });

  it("buildRefundChoices explica cada medio sin reintegro integrado, sin repetir", () => {
    const o = buildRefundChoices(null, null, 500, ["cash", "nave", "nave_point", "mobbex", "getnet", "gocuotas", null]);
    expect(o.choices).toEqual([]);
    expect(o.reasons).toEqual([
      "Se devuelve desde el panel de Nave.",
      "Se devuelve desde el panel de Mobbex.",
      "Se devuelve desde el panel de Getnet.",
      "Se devuelve desde el panel de GO Cuotas.",
    ]);
    expect(buildRefundChoices(null, null, 500).reasons).toEqual([]);
  });
});
