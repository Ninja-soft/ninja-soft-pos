// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  brandLabel,
  mpSettlementLine,
  normalizeCloverPayment,
  normalizeDirectoOrder,
  normalizeDlocalPayment,
  normalizeGoCuotasOrder,
  normalizeMobbexOperation,
  normalizeModoIntention,
  normalizeMpPayment,
  normalizeNavePayment,
  normalizePagos360Request,
  normalizePaywayPayment,
  normalizeProcessorPayment,
  normalizeTaloPayment,
  normalizeUalaOrder,
  normalizeViumiOrder,
  type ProcessorPaymentData,
  scrubProcessorRaw,
} from "@/supabase/functions/_shared/processorData";
import { findCardData, loadPaymentFixture } from "../fixtures/payments/load";
import {
  cloverPayment,
  dlocalPaidOtherBalance,
  dlocalPaidWithBalance,
  goCuotasOrder,
  mpAccountMoneyPayment,
  mpCreditPayment,
  mpMoneyTransfer,
  mpRejectedPayment,
  navePayment,
  paywayPayment,
  taloSuccessWithCommission,
  ualaApprovedOrder,
  ualaRefundedOrder,
} from "../fixtures/processorPayments";

const NOW = new Date("2026-10-12T12:00:00Z");

describe("normalizeMpPayment", () => {
  it("toma comisiones e impuestos del vendedor desde charges_details", () => {
    const d = normalizeMpPayment(mpCreditPayment, NOW);
    expect(d.external_id).toBe("91234567890");
    expect(d.status).toBe("approved");
    expect(d.status_label).toBe("Aprobado");
    expect(d.gross).toBe(12000);
    expect(d.fee_total).toBe(732);
    expect(d.taxes_total).toBe(323.4);
    expect(d.net).toBe(10944.6);
    // El cupón lo paga Mercado Pago, no el vendedor.
    expect(d.fees.map((f) => f.label)).toEqual([
      "Comisión de Mercado Pago",
      "IVA sobre la comisión",
      "Retención de Ingresos Brutos",
    ]);
    expect(d.installments).toBe(3);
    expect(d.installment_amount).toBe(4000);
    expect(d.card).toEqual({ brand: "Visa", last4: "3704", first6: "450995", holder: "APRO" });
    expect(d.authorization).toBe("301234");
    expect(d.order_id).toBe("1234567");
    expect(d.payer?.doc).toBe("DNI 30111222");
    expect(d.released).toBe(false);
    expect(d.release_date).toBe("2026-10-24T18:03:12.000Z");
  });

  it("usa fee_details y taxes_amount en el formato viejo y marca acreditado", () => {
    const d = normalizeMpPayment(mpAccountMoneyPayment, NOW);
    expect(d.fee_total).toBe(40);
    expect(d.taxes_total).toBe(10);
    expect(d.net).toBe(4950);
    expect(d.released).toBe(true);
    expect(d.card).toBeNull();
    expect(d.timeline.at(-1)?.label).toBe("Dinero acreditado");
  });

  it("sin money_release_status decide por la fecha", () => {
    const { money_release_status: _omit, ...p } = mpCreditPayment;
    expect(normalizeMpPayment(p, NOW).released).toBe(false);
    expect(normalizeMpPayment(p, new Date("2026-11-01T00:00:00Z")).released).toBe(true);
  });

  it("tolera basura", () => {
    expect(normalizeMpPayment(null).status).toBe("unknown");
    expect(normalizeMpPayment("x").fees).toEqual([]);
  });
});

describe("mpSettlementLine", () => {
  it("arma la línea con clave estable, neto y acreditación", () => {
    const l = mpSettlementLine(mpCreditPayment, NOW)!;
    expect(l.line_key).toBe("mp:91234567890");
    expect(l.gross).toBe(12000);
    expect(l.fee).toBe(732);
    expect(l.taxes).toBe(323.4);
    expect(l.net).toBe(10944.6);
    expect(l.released).toBe(false);
    expect(l.external_reference).toBe(mpCreditPayment.external_reference);
    expect(l.card_brand).toBe("Visa");
    expect(l.operation_at).toBe("2026-10-10T18:03:12.000Z");
  });

  it("descarta pagos rechazados y transferencias salientes", () => {
    expect(mpSettlementLine(mpRejectedPayment, NOW)).toBeNull();
    expect(mpSettlementLine(mpMoneyTransfer, NOW)).toBeNull();
  });

  it("dinero en cuenta sin tarjeta usa la marca del medio", () => {
    expect(mpSettlementLine(mpAccountMoneyPayment, NOW)!.card_brand).toBe("Dinero en cuenta");
  });
});

describe("otros procesadores", () => {
  it("Payway: centavos, cupón y autorización", () => {
    const d = normalizePaywayPayment(paywayPayment);
    expect(d.gross).toBe(15500.5);
    expect(d.installments).toBe(6);
    expect(d.cupon).toBe("0042");
    expect(d.authorization).toBe("abc123");
    expect(d.comercio).toBe("12345678");
    expect(d.card?.first6).toBe("450799");
    expect(d.currency).toBe("ARS");
    expect(d.fees).toEqual([]);
    expect(d.net).toBe(15500.5);
  });

  it("Nave: débito con marca y últimos 4", () => {
    const d = normalizeNavePayment(navePayment);
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(2500);
    expect(d.payment_type).toBe("debit");
    expect(d.card?.brand).toBe("Maestro");
    expect(d.card?.last4).toBe("1111");
    expect(d.authorization).toBe("998877");
  });

  it("Clover: suma la propina y lee el cupón del lote", () => {
    const d = normalizeCloverPayment(cloverPayment);
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(1600);
    expect(d.card?.brand).toBe("Mastercard");
    expect(d.lote).toBe("15");
    expect(d.authorization).toBe("OK1234");
  });

  it("GO Cuotas: orden entregada = aprobada", () => {
    const d = normalizeGoCuotasOrder(goCuotasOrder);
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(30000);
    expect(d.installments).toBe(4);
    expect(d.payer?.email).toBe("c@x.com");
  });

  it("despacha por provider_key y conserva el canal", () => {
    expect(normalizeProcessorPayment("mercadopago_point", mpCreditPayment, NOW).provider).toBe("mercadopago_point");
    expect(normalizeProcessorPayment("modo", {}).status).toBe("unknown");
    expect(normalizeProcessorPayment("otro", { status: "approved" }).status).toBe("unknown");
  });

  it("nombres de marca", () => {
    expect(brandLabel("master")).toBe("Mastercard");
    expect(brandLabel("debcabal")).toBe("Cabal");
    expect(brandLabel(null)).toBeNull();
  });
});

// ── PAY-11: normalizadores de los medios que faltaban ────────────────────────
describe("PAY-11 · normalizadores de Mobbex, MODO, Pagos360, Ualá Bis, Viumi, Talo, dLocal Go y Directo", () => {
  const fx = (provider: string, name: string) => loadPaymentFixture(provider, name).data.payload;
  const noPan = (d: ProcessorPaymentData) => expect(findCardData(JSON.stringify(d))).toEqual([]);

  it("Mobbex: operación aprobada con lo pedido por el checkout (sin sumar la financiación)", () => {
    const d = normalizeProcessorPayment("mobbex", fx("mobbex", "operation-approved-financed"));
    expect(d.provider).toBe("mobbex");
    expect(d.status).toBe("approved");
    expect(d.external_id).toBe("op_3kQ9z7Wm");
    expect(d.external_reference).toBe("8d6b4f2a-0e9c-4a7b-b5d3-1f9e7c5a3b1d");
    expect(d.gross).toBe(12500);
    // Mobbex no informa comisión: el neto no se estima.
    expect(d.fees).toEqual([]);
    expect(d.net).toBeNull();
    expect(normalizeMobbexOperation(fx("mobbex", "operation-list-approved")).external_id).toBe("op_ok00002");
    expect(normalizeMobbexOperation(fx("mobbex", "operation-rejected-expired")).status).toBe("rejected");
    noPan(d);
  });

  it("MODO: sólo estado y monto", () => {
    const d = normalizeProcessorPayment("modo", fx("modo", "intention-accepted"));
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(1500);
    expect(d.external_id).toBe("b8f1c2d3-4e5f-4a6b-8c7d-9e0f1a2b3c4d");
    expect(d.external_reference).toBe("7c2e9b41-3a5d-4f8e-b1c6-2d9a0e5f7b13");
    expect(d.net).toBeNull();
    expect(d.card).toBeNull();
    expect(d.installments).toBeNull();
    expect(normalizeModoIntention(fx("modo", "intention-rejected")).status).toBe("rejected");
    expect(normalizeModoIntention(fx("modo", "intention-cancelled")).status).toBe("cancelled");
  });

  it("Pagos360: pagada con fecha de pago; revertida = devuelta", () => {
    const d = normalizeProcessorPayment("pagos360", fx("pagos360", "payment-request-paid"));
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(1500);
    expect(d.external_id).toBe("482913");
    expect(d.approved_at).toBe("2026-12-29T13:20:00.000Z");
    expect(d.net).toBeNull();
    const r = normalizePagos360Request(fx("pagos360", "payment-request-reverted"));
    expect(r.status).toBe("refunded");
    expect(r.refunded).toBe(1500);
    expect(normalizePagos360Request(fx("pagos360", "payment-request-expired")).status).toBe("expired");
  });

  it("Ualá Bis: comisión, IVA, cuotas y últimos 4 en APPROVED; sin titular ni PAN", () => {
    const d = normalizeProcessorPayment("ualabis", ualaApprovedOrder);
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(15000);
    expect(d.fee_total).toBe(735);
    expect(d.taxes_total).toBe(154.35);
    expect(d.net).toBe(14110.65);
    expect(d.fees.map((f) => f.kind)).toEqual(["fee", "tax"]);
    expect(d.installments).toBe(3);
    expect(d.installment_amount).toBe(5000);
    expect(d.card).toEqual({ brand: "Visa", last4: "4242", first6: null, holder: null });
    expect(d.payer).toBeNull();
    expect(d.approved_at).toBe("2026-12-29T10:02:00.000Z");
    noPan(d);
    expect(JSON.stringify(d)).not.toMatch(/TITULAR|Sintético/i);
  });

  it("Ualá Bis: fuera de APPROVED no lee comisiones; orden de contrato sin cliente", () => {
    const r = normalizeUalaOrder(ualaRefundedOrder);
    expect(r.status).toBe("refunded");
    expect(r.fees).toEqual([]);
    expect(r.refunded).toBe(15000);
    const p = normalizeUalaOrder(fx("ualabis", "order-processed"));
    expect(p.status).toBe("approved");
    expect(p.card).toBeNull();
    expect(p.net).toBeNull();
    expect(normalizeUalaOrder(fx("ualabis", "order-proccesed-typo")).status).toBe("approved");
    expect(normalizeUalaOrder(fx("ualabis", "order-rejected")).status).toBe("rejected");
  });

  it("Viumi: centavos y id del pago aprobado; total por ítems sin price", () => {
    const d = normalizeProcessorPayment("viumi", fx("viumi", "order-approved"));
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(1234.56);
    expect(d.currency).toBe("ARS");
    expect(d.external_id).toBe("8811");
    expect(d.order_id).toBe("4b6d8f0a-2c4e-4a6b-9c8d-0e2f4a6b8c0d");
    expect(d.net).toBeNull();
    const items = normalizeViumiOrder(fx("viumi", "order-approved-items-total"));
    expect(items.gross).toBe(1234.56);
    expect(items.external_id).toBe("8812");
    expect(normalizeViumiOrder(fx("viumi", "order-success-without-payment")).status).toBe("pending");
    expect(normalizeViumiOrder(fx("viumi", "order-expired")).status).toBe("expired");
  });

  it("Talo: comisión y acreditado informados; sin ellos el neto queda null", () => {
    const d = normalizeProcessorPayment("talo", taloSuccessWithCommission);
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(25000);
    expect(d.fee_total).toBe(250);
    expect(d.net).toBe(24750);
    expect(d.payment_type).toBe("bank_transfer");
    const plain = normalizeTaloPayment(fx("talo", "payment-success"));
    expect(plain.net).toBeNull();
    expect(plain.fees).toEqual([]);
    expect(normalizeTaloPayment(fx("talo", "payment-underpaid")).status).toBe("pending");
    expect(normalizeTaloPayment(fx("talo", "payment-overpaid")).status).toBe("approved");
    expect(normalizeTaloPayment(fx("talo", "payment-expired")).status).toBe("expired");
  });

  it("dLocal Go: comisión y neto del saldo en la misma moneda; marca y últimos 4 sin BIN ni pagador", () => {
    const d = normalizeProcessorPayment("dlocalgo", dlocalPaidWithBalance);
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(3200.5);
    expect(d.fee_total).toBe(160.02);
    expect(d.net).toBe(3040.48);
    expect(d.card).toEqual({ brand: "Visa", last4: "4905", first6: null, holder: null });
    expect(d.payer).toBeNull();
    expect(d.payment_type).toBe("card");
    expect(d.approved_at).toBe("2026-12-29T10:01:00.000Z");
    const other = normalizeDlocalPayment(dlocalPaidOtherBalance);
    expect(other.fees).toEqual([]);
    expect(other.net).toBeNull();
    const plain = normalizeDlocalPayment(fx("dlocalgo", "payment-paid"));
    expect(plain.status).toBe("approved");
    expect(plain.net).toBeNull();
    expect(normalizeDlocalPayment(fx("dlocalgo", "payment-rejected")).status).toBe("rejected");
    expect(normalizeDlocalPayment(fx("dlocalgo", "payment-expired")).status).toBe("expired");
  });

  it("Directo: crédito Success con cuotas y número de crédito", () => {
    const d = normalizeProcessorPayment("directo", fx("directo", "order-status-success"));
    expect(d.status).toBe("approved");
    expect(d.gross).toBe(98000);
    expect(d.installments).toBe(6);
    expect(d.installment_amount).toBe(21500.5);
    expect(d.external_id).toBe("8698");
    expect(d.order_id).toBe("MO-48213");
    expect(d.net).toBeNull();
    expect(normalizeDirectoOrder(fx("directo", "order-status-cancel")).status).toBe("cancelled");
    expect(normalizeDirectoOrder(fx("directo", "order-status-pending")).status).toBe("pending");
    // Ya parseado por directoClient (camelCase) o crudo con otra capitalización.
    expect(normalizeDirectoOrder({ Status: "Success", MerchantOrderId: "MO-1", Amount: "10" }).gross).toBe(10);
  });

  it("toleran basura", () => {
    for (const k of ["mobbex", "modo", "pagos360", "ualabis", "viumi", "talo", "dlocalgo", "directo"]) {
      expect(normalizeProcessorPayment(k, null).status).toBe("unknown");
      expect(normalizeProcessorPayment(k, "x").fees).toEqual([]);
    }
  });

  it("la foto guarda el crudo sin PAN, BIN, titular, pagador ni CVU", () => {
    const raw = JSON.stringify([
      scrubProcessorRaw(ualaApprovedOrder),
      scrubProcessorRaw(dlocalPaidWithBalance),
      scrubProcessorRaw(taloSuccessWithCommission),
    ]);
    expect(raw).not.toMatch(/4242|450799|30111222|TITULAR|Sintétic|ana@example|0000003100012345678901/);
    // Lo que sirve sigue: últimos 4 de dLocal, marca y montos.
    expect(raw).toContain("4905");
    expect(raw).toContain("visa");
    expect(raw).toContain("154.35");
  });

  it("anti-PAN (PAY-05): los fixtures de PAY-11 en processorPayments.ts no traen tarjeta ni CVV", () => {
    const src = readFileSync(fileURLToPath(new URL("../fixtures/processorPayments.ts", import.meta.url)), "utf8");
    // Desde la sección de PAY-11 (más arriba, el createdTime de Clover es un epoch en ms de 13 dígitos).
    const pay11 = src.slice(src.indexOf("PAY-11"));
    expect(pay11.length).toBeGreaterThan(1000);
    expect(findCardData(pay11)).toEqual([]);
  });
});
