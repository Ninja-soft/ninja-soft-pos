import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ccMovementHasEntry } from "@/lib/accounting/sources";

// H172 (PLT-51): "Ver asiento" en los documentos. El botón es el de H155
// (ViewEntryButton); acá se prueba montado en un detalle real (la orden de
// pago): con contabilidad aparece y abre el asiento; sin ella, no.
const state = { contabilidad: true as boolean | undefined, canManage: true };

vi.mock("@/modules/saas/gating", () => ({
  useFeature: (key: string) => (key === "contabilidad" ? state.contabilidad : true),
}));
vi.mock("@/modules/tenants/hooks", () => ({
  useMyTenant: () => ({ data: { name: "Kiosco", role: state.canManage ? "owner" : "cashier", canManage: state.canManage } }),
}));

const lookup = vi.fn();
vi.mock("@/modules/accounting/hooks", async (orig) => {
  const actual = await orig<typeof import("@/modules/accounting/hooks")>();
  return {
    ...actual,
    useEntriesForSource: (type: string, id: string) => {
      lookup(type, id);
      return { data: [], isLoading: false, isError: false };
    },
  };
});

const PAYMENT = {
  id: "pay-1",
  number: 12,
  kind: "order",
  status: "posted",
  void_reason: null,
  supplier_id: "sup-1",
  paid_date: "2026-12-01",
  method: "transferencia",
  net_paid: 1000,
  withholdings_total: 0,
  amount: 1000,
  fx_rate: 1,
  currency: "ARS",
  notes: null,
  lines: [],
  allocations: [],
  withholdings: [],
  events: [],
};

vi.mock("@/modules/purchases/hooks", () => ({
  usePaymentOrder: () => ({ data: PAYMENT, isLoading: false }),
  useSupplierInvoices: () => ({ data: [] }),
  useSuppliers: () => ({ data: [{ id: "sup-1", name: "Distribuidora", cuit: null }] }),
  useTreasuryEnabled: () => false,
}));
vi.mock("@/modules/treasury/hooks", () => ({
  useCheques: () => ({ data: [] }),
  useTreasuryAccounts: () => ({ data: [] }),
}));
vi.mock("@/components/tax/RetentionCertificates", () => ({ PaymentRetentionCertificates: () => null }));

import { PaymentOrderDetailModal } from "@/components/purchases/PaymentOrderDetailModal";

function renderDetail() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <PaymentOrderDetailModal paymentId="pay-1" onOpenChange={() => {}} />
    </QueryClientProvider>,
  );
}

describe("Ver asiento en la orden de pago (H172)", () => {
  beforeEach(() => {
    state.contabilidad = true;
    state.canManage = true;
    lookup.mockClear();
  });

  it("con contabilidad aparece y busca el asiento del pago", () => {
    renderDetail();
    const btn = screen.getByRole("button", { name: /ver asiento/i });
    fireEvent.click(btn);
    expect(lookup).toHaveBeenCalledWith("supplier_payment", "pay-1");
    expect(screen.getByText(/todavía no hay asiento/i)).toBeTruthy();
  });

  it("sin la feature contabilidad no aparece", () => {
    state.contabilidad = false;
    renderDetail();
    expect(screen.getByText(/imprimir orden de pago/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /ver asiento/i })).toBeNull();
  });

  it("sin rol de dueño o encargado no aparece", () => {
    state.canManage = false;
    renderDetail();
    expect(screen.queryByRole("button", { name: /ver asiento/i })).toBeNull();
  });
});

describe("ccMovementHasEntry", () => {
  it("cobros, ajustes y punitorios tienen asiento propio", () => {
    for (const k of ["payment", "interest", "interest_waiver", "adjust_debit", "adjust_credit"]) {
      expect(ccMovementHasEntry(k, null)).toBe(true);
    }
  });

  it("el cargo de una venta no (lo lleva la venta); el cargo suelto sí", () => {
    expect(ccMovementHasEntry("charge", "sale-1")).toBe(false);
    expect(ccMovementHasEntry("charge", null)).toBe(true);
    expect(ccMovementHasEntry("reversal", null)).toBe(false);
  });
});
