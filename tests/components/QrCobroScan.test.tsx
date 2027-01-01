// HW-06: del comprobante con QR de una venta pausada a retomarla escaneando.
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/modules/products/hooks", () => ({ useProductsByIds: () => ({ data: [] }) }));
vi.mock("@/modules/customers/hooks", () => ({ useTeamMembers: () => ({ data: [] }) }));
vi.mock("@/modules/tickets/hooks", () => ({ useTicketBranding: () => ({ data: undefined }) }));

import { PausedSalesPanel } from "@/components/paused-sales/PausedSalesPanel";
import { useScanner } from "@/modules/pos/useScanner";
import { handlePosCodeScan } from "@/modules/pos/screen/posCodeScan";
import type { PausedSale } from "@/modules/paused-sales/logic";

const STORE = "11111111-1111-4111-8111-111111111111";
const SALE_ID = "3f2b8c1e-9a4d-4b6f-8e21-7c5d0a9b1e42";

const sale: PausedSale = {
  id: SALE_ID,
  tenant_id: "t1",
  store_id: STORE,
  register_id: null,
  cash_shift_id: null,
  created_by: null,
  resumed_by: null,
  customer_id: null,
  customer_name: null,
  label: "Señora de rojo",
  cart: {
    v: 1,
    lines: [{ lineId: "l1", id: "p1", productId: "p1", name: "Yerba 1kg", unitPrice: 3000, quantity: 2, unit: "un" }],
    discountTotal: 0,
    couponCode: null,
    customer: null,
    offeredWarrantyId: "",
    pricing: { listId: null, termId: null },
    notes: null,
  } as unknown as PausedSale["cart"],
  checkout: null,
  total: 6000,
  paid_amount: 0,
  item_count: 2,
  status: "paused",
  carry_over: false,
  needs_review: false,
  source: "online",
  paused_at: new Date().toISOString(),
  resumed_at: null,
  expires_at: null,
  expiry_held_at: null,
  version: 1,
  payments: [],
};

function scan(code: string) {
  for (const ch of code) fireEvent.keyDown(window, { key: ch });
  fireEvent.keyDown(window, { key: "Enter" });
}

// El POS en miniatura: la lista de pausadas, el lector y la venta en curso.
function MiniPos({ getPausedSale }: { getPausedSale: (id: string) => Promise<PausedSale | null> }) {
  const [current, setCurrent] = useState<PausedSale | null>(null);
  const resume = (s: PausedSale) => setCurrent(s);
  useScanner((code) => {
    void handlePosCodeScan(code, {
      storeId: STORE,
      offline: false,
      pausedList: [],
      getPendingCharge: async () => null,
      getPausedSale,
      openPendingCharge: () => undefined,
      resumePaused: resume,
      notify: (title, variant) => toast({ title, variant }),
    });
  });
  return (
    <div>
      {current ? <p>Cobrando: {current.label}</p> : <p>POS vacío</p>}
      <PausedSalesPanel
        list={current ? [] : [sale]}
        busyId={null}
        role="cashier"
        currentUserId={null}
        onResume={resume}
        onRename={() => undefined}
        onDiscard={async () => true}
      />
    </div>
  );
}

describe("QR de cobro de una venta pausada (HW-06)", () => {
  it("imprime el comprobante con el QR y al escanearlo retoma esa pausada", async () => {
    const getPausedSale = vi.fn(async (id: string) => (id === SALE_ID ? sale : null));
    render(<MiniPos getPausedSale={getPausedSale} />);

    fireEvent.click(screen.getByRole("button", { name: /Comprobante con QR de/i }));
    const preview = await screen.findByTestId("pos-code-preview");
    const qr = within(preview).getByTestId("pos-code-printable").querySelector("[data-pos-code]");
    const code = qr?.getAttribute("data-pos-code") ?? "";
    expect(code).toBe(`NSP1:ps:${SALE_ID}`);
    expect(within(preview).getByText("VENTA PAUSADA")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));

    scan(code);
    await waitFor(() => expect(screen.getByText("Cobrando: Señora de rojo")).toBeInTheDocument());
    expect(getPausedSale).toHaveBeenCalledWith(SALE_ID);
  });

  it("un QR de otro negocio (no lo devuelve la RLS) no retoma nada", async () => {
    toast.mockClear();
    const getPausedSale = vi.fn(async () => null);
    render(<MiniPos getPausedSale={getPausedSale} />);
    scan("NSP1:ps:aaaaaaaa-9a4d-4b6f-8e21-7c5d0a9b1e42");
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" })));
    expect(screen.getByText("POS vacío")).toBeInTheDocument();
  });
});
