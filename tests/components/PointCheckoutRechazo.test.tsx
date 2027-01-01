// PAY-13: un rechazo en el lector ofrece "Probar otro medio", que vuelve a la
// hoja de cobro sin tocar el carrito (ni registrar la venta). Sin red: posApi
// y los hooks de sucursal / terminales son mocks.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const api = vi.hoisted(() => ({
  pointDevices: vi.fn(),
  createPointIntent: vi.fn(),
  pointIntentStatus: vi.fn(),
  cancelPointIntent: vi.fn(),
}));
vi.mock("@/modules/pos/api", () => ({ posApi: api }));

vi.mock("@/modules/branches/hooks", () => ({
  useBranchContext: () => ({ posStoreId: null }),
  useBranchScope: () => ({ data: { role: "cashier" } }),
  useCurrentRegister: () => ({ data: null, registers: [] }),
}));
vi.mock("@/modules/config/hooks", () => ({
  usePaymentTerminals: () => ({ data: [] }),
  useTerminalMutations: () => ({ create: { mutateAsync: vi.fn() } }),
}));

import { PointCheckoutModal } from "@/components/pos/PointCheckoutModal";
import { useCartStore } from "@/modules/pos/store";

function renderModal(props: Partial<Parameters<typeof PointCheckoutModal>[0]> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const handlers = {
    onOpenChange: vi.fn(),
    onApproved: vi.fn(),
    onTryOther: vi.fn(),
  };
  render(
    <QueryClientProvider client={qc}>
      <PointCheckoutModal open base={1500} {...handlers} {...props} />
    </QueryClientProvider>,
  );
  return handlers;
}

beforeEach(() => {
  toast.mockReset();
  Object.values(api).forEach((f) => f.mockReset());
  api.pointDevices.mockResolvedValue([{ id: "dev-1", operating_mode: "PDV" }]);
  api.createPointIntent.mockResolvedValue({ intent_id: "6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f" });
  api.cancelPointIntent.mockResolvedValue({ status: "cancelled", cancel_requested: false });
  useCartStore.setState({ lines: [], discountTotal: 0 });
  useCartStore.getState().addProduct({ id: "p-1", name: "Yerba 1kg", sku: "YER1", price: 1500 });
});

describe("PointCheckoutModal · rechazo (PAY-13)", () => {
  it("rechazo en el lector → Probar otro medio, con el carrito intacto", async () => {
    api.pointIntentStatus.mockResolvedValue({ status: "rejected", card_type: null, reason: null });
    const before = structuredClone(useCartStore.getState().lines);
    const h = renderModal();

    const send = await screen.findByRole("button", { name: /Enviar al lector/ });
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(send);

    expect(await screen.findByText("El pago fue rechazado en el lector.", {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Reintentar/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Probar otro medio" }));

    expect(h.onTryOther).toHaveBeenCalledTimes(1);
    // PAY-18: un rechazo no sugiere el respaldo (sólo la caída del proveedor).
    expect(h.onTryOther).toHaveBeenCalledWith("rejected");
    expect(h.onApproved).not.toHaveBeenCalled();
    expect(useCartStore.getState().lines).toEqual(before);
    expect(useCartStore.getState().lines).toHaveLength(1);
  });

  it("proveedor caído al enviar → mensaje sin código crudo y Probar otro medio", async () => {
    api.createPointIntent.mockRejectedValue(new Error("mp_error"));
    const h = renderModal();

    const send = await screen.findByRole("button", { name: /Enviar al lector/ });
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(send);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toContain("mp_error");
    fireEvent.click(screen.getByRole("button", { name: "Probar otro medio" }));
    expect(h.onTryOther).toHaveBeenCalledTimes(1);
    // PAY-18: la hoja pone primero el respaldo configurado.
    expect(h.onTryOther).toHaveBeenCalledWith("provider_down");
    expect(useCartStore.getState().lines).toHaveLength(1);
  });

  it("error de configuración: sin Probar otro medio ni Reintentar", async () => {
    api.createPointIntent.mockRejectedValue(new Error("payment_method_not_allowed"));
    renderModal();

    const send = await screen.findByRole("button", { name: /Enviar al lector/ });
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(send);

    expect(await screen.findByText(/Tu plan no incluye Mercado Point/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Probar otro medio" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Reintentar/ })).toBeNull();
  });
});
