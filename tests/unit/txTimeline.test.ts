// PAY-16 (ADR-292): línea de tiempo de una transacción de cobro.
import { describe, expect, it } from "vitest";
import { buildTxTimeline, safeText, txRefs, txStateMeta, TX_EVENT_FIELDS, TX_STATE_META, type TxRow } from "@/lib/payments/txTimeline";
import { TX_STATES } from "@/lib/payments/txState";

const fmt = (n: number) => `$${n}`;
const INTENT = "11111111-1111-4111-8111-111111111111";
const PAY = "22222222-2222-4222-8222-222222222222";

const tx = (over: Partial<TxRow> = {}): TxRow => ({
  source: "intent",
  id: INTENT,
  intent_id: INTENT,
  payment_id: PAY,
  sale_id: "s1",
  provider_key: "mercadopago",
  method: "qr",
  amount: 1000,
  refunded: 0,
  state: "autorizada",
  intent_status: "approved",
  in_dispute: false,
  settled_at: null,
  created_at: "2026-12-30T10:00:00Z",
  updated_at: "2026-12-30T10:01:00Z",
  ...over,
});

describe("txTimeline", () => {
  it("tiene etiqueta y tono para cada estado de PAY-15", () => {
    for (const s of TX_STATES) expect(TX_STATE_META[s].label).toBeTruthy();
    expect(txStateMeta("otro")).toBeNull();
  });

  it("arma la secuencia completa de un QR en orden", () => {
    const ev = buildTxTimeline({
      tx: tx({ state: "conciliada", settled_at: "2027-01-02T03:00:00Z" }),
      intent: { id: INTENT, mp_payment_id: "987", mp_order_id: "ORD1" },
      saleCreatedAt: "2026-12-30T10:01:30Z",
      audits: [
        { id: "a1", action: "mp_order_created", entity_id: INTENT, created_at: "2026-12-30T10:00:01Z" },
        { id: "a2", action: "mp_order_created", entity_id: "otro", created_at: "2026-12-30T10:00:01Z" },
      ],
      webhooks: [
        { id: "w1", status: "error", http_status: 500, error: "timeout", payload_ref: "ORD1", created_at: "2026-12-30T10:00:40Z" },
        { id: "w2", status: "ok", http_status: 200, error: null, payload_ref: "987", created_at: "2026-12-30T10:00:50Z" },
        { id: "w3", status: "ignored", http_status: 200, error: null, payload_ref: "ajeno", created_at: "2026-12-30T10:00:55Z" },
      ],
      refunds: [{ id: "r1", payment_id: PAY, amount: 200, status: "approved", created_at: "2026-12-31T10:00:00Z", completed_at: "2026-12-31T10:00:05Z" }],
      disputes: [
        { id: "d1", kind: "claim", status: "won", amount: 1000, intent_id: INTENT, occurred_at: "2027-01-01T00:00:00Z", resolved_at: "2027-01-01T12:00:00Z" },
      ],
      formatMoney: fmt,
    });
    expect(ev.map((e) => e.label)).toEqual([
      "Cobro iniciado",
      "Cobro enviado al procesador",
      "Aviso del procesador con error",
      "Aviso del procesador procesado",
      "Cobro aprobado",
      "Venta registrada",
      "Reintegro hecho",
      "Reclamo abierto",
      "Reclamo ganado",
      "Conciliado con la liquidación",
    ]);
    expect(ev.find((e) => e.key === "wh-w1")?.detail).toBe("HTTP 500 · timeout");
    expect(ev.find((e) => e.key === "refund-r1")?.at).toBe("2026-12-31T10:00:05Z");
  });

  it("un intent vencido no muestra venta ni aprobación", () => {
    const ev = buildTxTimeline({
      tx: tx({ state: "anulada", intent_status: "expired", payment_id: null }),
      saleCreatedAt: "2026-12-30T10:05:00Z",
      formatMoney: fmt,
    });
    expect(ev.map((e) => e.label)).toEqual(["Cobro iniciado", "Cobro vencido sin pagar"]);
  });

  it("un cobro sin intent no cruza webhooks ni auditoría", () => {
    const ev = buildTxTimeline({
      tx: tx({ source: "payment", id: PAY, intent_id: null, intent_status: null }),
      webhooks: [{ id: "w", status: "ok", http_status: 200, error: null, payload_ref: PAY, created_at: "2026-12-30T10:00:10Z" }],
      audits: [{ id: "a", action: "x_created", entity_id: null, created_at: "2026-12-30T10:00:10Z" }],
      formatMoney: fmt,
    });
    expect(ev.map((e) => e.kind)).toEqual(["created"]);
  });

  it("cada evento tiene sólo los campos de la lista blanca", () => {
    const ev = buildTxTimeline({
      tx: tx(),
      intent: { id: INTENT },
      webhooks: [
        { id: "w", status: "error", http_status: 400, error: "x", payload_ref: INTENT, created_at: "2026-12-30T10:00:10Z", payload: { card: "4111" } } as never,
      ],
      formatMoney: fmt,
    });
    for (const e of ev) expect(Object.keys(e).sort()).toEqual([...TX_EVENT_FIELDS].sort());
  });

  it("safeText enmascara tiras largas de dígitos y corta", () => {
    expect(safeText("tarjeta 4111 1111 1111 1111 rechazada")).toBe("tarjeta •••• rechazada");
    expect(safeText("dni 30-123456-7")).toBe("dni ••••");
    expect(safeText("http 500")).toBe("http 500");
    expect(safeText("a".repeat(200))?.length).toBe(80);
    expect(safeText(null)).toBeNull();
    expect(safeText("   ")).toBeNull();
  });

  it("txRefs junta el intent y los ids externos sin repetir", () => {
    expect(txRefs({ intent_id: INTENT }, { id: INTENT, mp_payment_id: "1", mp_order_id: "1", preference_id: null })).toEqual([INTENT, "1"]);
    expect(txRefs({ intent_id: null }, null)).toEqual([]);
  });
});
