import { describe, expect, it, vi } from "vitest";
import {
  buildFirstChargeChecklist,
  checklistExitCode,
  formatChecklist,
  readOnlyFetch,
  webhookRefs,
  type CheckItem,
  type FirstChargeRows,
  type IntentRow,
} from "@/scripts/payments/firstChargeChecklist";

const INTENT_ID = "11111111-1111-4111-8111-111111111111";
const SALE_ID = "22222222-2222-4222-8222-222222222222";
const PAY_ID = "33333333-3333-4333-8333-333333333333";

function intent(over: Partial<IntentRow> = {}): IntentRow {
  return {
    id: INTENT_ID,
    tenant_id: "t1",
    provider_key: "mercadopago",
    status: "approved",
    amount: "100.00",
    mp_payment_id: "987654",
    mp_order_id: null,
    preference_id: "pref-1",
    mp_env: "prod",
    sale_id: SALE_ID,
    created_at: "2026-12-29T10:00:00Z",
    ...over,
  };
}

function rows(over: Partial<FirstChargeRows> = {}): FirstChargeRows {
  return {
    intent: intent(),
    payments: [{ id: PAY_ID, sale_id: SALE_ID, method: "qr", amount: "100.00", reference: INTENT_ID, reconciled_at: null }],
    sale: { id: SALE_ID, number: 42, status: "completed", total: "100.00" },
    webhookEvents: [
      {
        provider: "mercadopago",
        function_name: "mp_webhook",
        status: "ok",
        http_status: 200,
        payload_ref: "987654",
        created_at: "2026-12-29T10:01:00Z",
      },
    ],
    settlementLines: [],
    auditLogs: [{ entity_type: "mp_payment_intents", entity_id: INTENT_ID, action: "mp_qr_created", created_at: "x" }],
    refunds: [],
    ...over,
  };
}

const byKey = (r: FirstChargeRows) =>
  Object.fromEntries(buildFirstChargeChecklist(r).map((i) => [i.key, i])) as Record<CheckItem["key"], CheckItem>;

describe("buildFirstChargeChecklist", () => {
  it("cobro completo: todo ✓ y reintegro no corresponde", () => {
    const items = buildFirstChargeChecklist(rows());
    const k = byKey(rows());
    expect(k.intent.status).toBe("ok");
    expect(k.sale.status).toBe("ok");
    expect(k.sale.detail).toContain("payments.method qr");
    expect(k.notice.status).toBe("ok");
    expect(k.reconciliation.status).toBe("ok");
    expect(k.reconciliation.detail).toContain("Cobros QR");
    expect(k.audit.status).toBe("ok");
    expect(k.refund.status).toBe("skip");
    expect(checklistExitCode(items)).toBe(0);
  });

  it("intent no encontrado", () => {
    const items = buildFirstChargeChecklist(rows({ intent: null }));
    expect(items).toHaveLength(1);
    expect(items[0]?.status).toBe("fail");
    expect(checklistExitCode(items)).toBe(1);
  });

  it("intent pendiente: ✗ y la venta se saltea", () => {
    const k = byKey(rows({ intent: intent({ status: "pending", sale_id: null }), payments: [], sale: null }));
    expect(k.intent.status).toBe("fail");
    expect(k.sale.status).toBe("skip");
    expect(k.reconciliation.status).toBe("skip");
  });

  it("aprobado sin venta: ✗ en venta y en conciliación", () => {
    const k = byKey(rows({ intent: intent({ sale_id: null }), payments: [], sale: null }));
    expect(k.sale.status).toBe("fail");
    expect(k.reconciliation.status).toBe("fail");
  });

  it("encuentra la venta por payments.reference aunque el intent no tenga sale_id", () => {
    const k = byKey(rows({ intent: intent({ sale_id: null }) }));
    expect(k.sale.status).toBe("ok");
  });

  it("lo pagado distinto del monto y venta parcial son avisos", () => {
    const k = byKey(
      rows({
        intent: intent({ paid_amount: "90" }),
        payments: [{ id: PAY_ID, sale_id: SALE_ID, method: "qr", amount: 60, reference: INTENT_ID }],
      }),
    );
    expect(k.intent.status).toBe("warn");
    expect(k.sale.status).toBe("warn");
  });

  it("sin webhook: aviso de polling; sólo errores: ✗", () => {
    expect(byKey(rows({ webhookEvents: [] })).notice).toMatchObject({ status: "warn" });
    expect(byKey(rows({ webhookEvents: [] })).notice.detail).toContain("polling");
    const k = byKey(
      rows({
        webhookEvents: [
          { provider: "mercadopago", function_name: "mp_webhook", status: "error", http_status: 500, payload_ref: "987654", created_at: "x" },
        ],
      }),
    );
    expect(k.notice.status).toBe("fail");
    expect(k.notice.detail).toContain("HTTP 500");
  });

  it("línea de liquidación matched por payment_id; sin cerrar es aviso", () => {
    const line = {
      id: "l1",
      provider_key: "mercadopago",
      kind: "payment",
      match_status: "matched",
      gross: 100,
      net: 93.5,
      payment_id: PAY_ID,
      intent_id: null,
    };
    const ok = byKey(rows({ settlementLines: [line] }));
    expect(ok.reconciliation.status).toBe("ok");
    expect(ok.reconciliation.detail).toContain("neto $93.50");
    const diff = byKey(rows({ settlementLines: [{ ...line, match_status: "amount_diff" }] }));
    expect(diff.reconciliation.status).toBe("warn");
  });

  it("sin auditoría: ✗", () => {
    expect(byKey(rows({ auditLogs: [] })).audit.status).toBe("fail");
  });

  it("reintegros: aprobado ✓, en curso aviso, fallido ✗", () => {
    expect(byKey(rows({ refunds: [{ table: "mp_refunds", status: "approved", amount: 50 }] })).refund.status).toBe("ok");
    expect(byKey(rows({ refunds: [{ table: "talo_refunds", status: "initiated", amount: 50 }] })).refund.status).toBe("warn");
    expect(byKey(rows({ refunds: [{ table: "mp_refunds", status: "failed", amount: 50 }] })).refund.status).toBe("fail");
  });
});

describe("webhookRefs", () => {
  it("junta los ids externos sin vacíos ni repetidos", () => {
    expect(webhookRefs(intent({ mp_order_id: "", preference_id: "987654" }))).toEqual([INTENT_ID, "987654"]);
  });
});

describe("formatChecklist", () => {
  it("imprime íconos y resultado, sin datos crudos", () => {
    const out = formatChecklist(INTENT_ID, buildFirstChargeChecklist(rows({ webhookEvents: [] })), ["dlocalgo_refunds"]);
    expect(out).toContain("✓ Intent aprobado con monto");
    expect(out).toContain("! Aviso del proveedor");
    expect(out).toContain("no se pudieron leer: dlocalgo_refunds");
    expect(out).toContain("Resultado: OK con 1 aviso(s)");
  });
});

describe("readOnlyFetch", () => {
  it("bloquea escrituras sin tocar la red y deja pasar GET", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("[]"));
    for (const method of ["POST", "PATCH", "DELETE", "PUT"]) {
      await expect(readOnlyFetch("https://x.supabase.co/rest/v1/payments", { method })).rejects.toThrow("sólo lectura");
    }
    expect(spy).not.toHaveBeenCalled();
    await readOnlyFetch("https://x.supabase.co/rest/v1/payments", { method: "GET" });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
