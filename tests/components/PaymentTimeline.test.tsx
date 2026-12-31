// PAY-16 (ADR-292): trazabilidad por transacción en el detalle de la venta.
// Con datos simulados: estado central (PAY-15), eventos en orden y lista
// blanca (nada que no sea un campo de TxEvent llega a la pantalla, ni aunque
// la fila traiga payload, after_data o datos de tarjeta). Al cajero la vista
// le devuelve 0 filas: el hook queda vacío y no consulta nada más.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";

type Res = { data: unknown[] | null; error: null | { message: string } };
const tables: Record<string, Res> = {};
const calls: { table: string; cols: string }[] = [];

function query(table: string): unknown {
  const res = tables[table] ?? { data: [], error: null };
  const q = {
    eq: () => q,
    in: () => q,
    gte: () => q,
    or: () => q,
    order: () => q,
    limit: () => q,
    then: (ok: (r: Res) => unknown, ko?: (e: unknown) => unknown) => Promise.resolve(res).then(ok, ko),
  };
  return q;
}

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    from: (table: string) => ({
      select: (cols: string) => {
        calls.push({ table, cols });
        return query(table);
      },
    }),
  }),
}));
vi.mock("@/lib/supabase/currentUser", () => ({ getCurrentTenantId: () => Promise.resolve("t1") }));

import { PaymentTimeline, TxStateBadge } from "@/components/sales/PaymentTimeline";
import { fetchSalePaymentTrace } from "@/modules/sales/paymentTrace";
import { TX_EVENT_FIELDS, type TxRow } from "@/lib/payments/txTimeline";

const SALE = "33333333-3333-4333-8333-333333333333";
const INTENT = "11111111-1111-4111-8111-111111111111";
const PAY = "22222222-2222-4222-8222-222222222222";
const PAN = "4509953566233704";
const SECRET = "APP_USR-secreto-123";

const txRow = {
  source: "intent",
  id: INTENT,
  intent_id: INTENT,
  payment_id: PAY,
  sale_id: SALE,
  provider_key: "mercadopago",
  method: "qr",
  amount: "1500.00",
  refunded: "500",
  state: "conciliada",
  intent_status: "approved",
  in_dispute: false,
  settled_at: "2027-01-02T12:00:00Z",
  created_at: "2026-12-30T13:00:00Z",
  updated_at: "2026-12-30T13:01:00Z",
  // Campos que la UI nunca debe mostrar aunque lleguen.
  card_last4: "3704",
  card_voucher: { pan: PAN },
  access_token: SECRET,
};

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k];
  calls.length = 0;
});

describe("PaymentTimeline (PAY-16)", () => {
  it("dueño: estado central y línea de tiempo de un cobro QR, sin campos fuera de la lista blanca", async () => {
    tables.payment_transactions_v = { data: [txRow], error: null };
    tables.mp_payment_intents = { data: [{ id: INTENT, mp_payment_id: "MP-1", mp_order_id: null, preference_id: null, access_token: SECRET }], error: null };
    tables.webhook_events = {
      data: [
        { id: "w1", status: "error", http_status: 500, error: `fallo tarjeta ${PAN}`, payload_ref: "MP-1", created_at: "2026-12-30T13:00:30Z", payload: { token: SECRET } },
        { id: "w2", status: "ok", http_status: 200, error: null, payload_ref: INTENT, created_at: "2026-12-30T13:00:50Z" },
        { id: "w3", status: "ignored", http_status: 200, error: null, payload_ref: "MP-1", created_at: "2026-12-30T13:00:55Z" },
      ],
      error: null,
    };
    tables.audit_logs = {
      data: [{ id: "a1", action: "mp_order_created", entity_id: INTENT, created_at: "2026-12-30T13:00:01Z", after_data: { pan: PAN } }],
      error: null,
    };
    tables.mp_refunds = {
      data: [{ id: "r1", intent_id: INTENT, payment_id: PAY, amount: "500", status: "approved", created_at: "2026-12-31T10:00:00Z", completed_at: null, error_detail: SECRET }],
      error: null,
    };
    tables.payment_disputes = { data: [], error: null };

    const traces = await fetchSalePaymentTrace(SALE, "2026-12-30T13:01:10Z");
    expect(traces).toHaveLength(1);
    const trace = traces[0]!;
    // Los selects piden columnas nombradas: nunca * ni payload / after_data.
    for (const c of calls) expect(c.cols).not.toMatch(/\*|payload,|after_data|before_data|card_voucher|token/);
    for (const e of trace.events) expect(Object.keys(e).sort()).toEqual([...TX_EVENT_FIELDS].sort());

    const { container } = render(<PaymentTimeline trace={trace} />);
    const region = screen.getByRole("region", { name: "Trazabilidad del cobro" });
    expect(within(region).getByText("Conciliada")).toBeInTheDocument();
    expect(within(region).getByText(/Reintegrado/)).toBeInTheDocument();
    const labels = [...container.querySelectorAll("li")].map((li) => li.querySelector("span.min-w-0")?.textContent);
    expect(labels).toEqual([
      "Cobro iniciado",
      "Cobro enviado al procesador",
      "Aviso del procesador con error",
      "Aviso del procesador procesado",
      "Aviso del procesador sin cambios",
      "Cobro aprobado",
      "Venta registrada",
      "Reintegro hecho",
      "Conciliado con la liquidación",
    ]);
    const html = container.innerHTML;
    expect(html).not.toContain(PAN);
    expect(html).not.toContain(SECRET);
    expect(html).not.toContain("3704");
    expect(html).not.toContain("MP-1");
    expect(html).not.toContain(INTENT);
    expect(screen.getByText("HTTP 500 · fallo tarjeta ••••")).toBeInTheDocument();
  });

  it("cajero: la vista devuelve 0 filas y no se consulta nada más", async () => {
    tables.payment_transactions_v = { data: [], error: null };
    expect(await fetchSalePaymentTrace(SALE, null)).toEqual([]);
    expect(calls.map((c) => c.table)).toEqual(["payment_transactions_v"]);
  });

  it("error de permiso o sin migración: vacío, sin romper", async () => {
    tables.payment_transactions_v = { data: null, error: { message: "permission denied" } };
    expect(await fetchSalePaymentTrace(SALE, null)).toEqual([]);
  });

  it("id de venta inválido: no consulta", async () => {
    expect(await fetchSalePaymentTrace("x'); drop", null)).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("intento vencido sin eventos extra y pastilla desconocida no se pinta", () => {
    render(
      <>
        <PaymentTimeline
          trace={{
            tx: { ...(txRow as unknown as TxRow), state: "anulada", intent_status: "expired", refunded: 0, settled_at: null },
            events: [],
          }}
        />
        <TxStateBadge state="otro" />
      </>,
    );
    expect(screen.getByText("Anulada")).toBeInTheDocument();
    expect(screen.getByText("Sin eventos registrados para este cobro.")).toBeInTheDocument();
  });
});
