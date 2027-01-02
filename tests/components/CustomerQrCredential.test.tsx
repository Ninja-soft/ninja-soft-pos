// HW-07: de la credencial QR en la ficha del cliente a asociarlo en el POS
// escaneándola.
import { useState } from "react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/modules/tickets/hooks", () => ({ useTicketBranding: () => ({ data: undefined }) }));

const CUSTOMER_ID = "5a6b7c8d-1e2f-4a3b-9c4d-5e6f7a8b9c0d";
const TOKEN_1 = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const TOKEN_2 = "1f2e3d4c-5b6a-4978-8a6b-5c4d3e2f1a0b";

// Servidor simulado: una credencial por cliente; rotar cambia el token.
const server = { token: TOKEN_1, revoked: false };
const rpc = vi.fn(async (fn: string, args?: Record<string, unknown>) => {
  if (fn === "customer_qr_issue") {
    if (args?.p_rotate || server.revoked) {
      server.token = TOKEN_2;
      server.revoked = false;
    }
    return { data: { token: server.token, created_at: "2027-01-02T10:00:00Z", rotated_at: null }, error: null };
  }
  if (fn === "customer_qr_revoke") {
    server.revoked = true;
    return { data: true, error: null };
  }
  if (fn === "customer_qr_resolve") {
    const ok = !server.revoked && args?.p_token === server.token;
    return { data: ok ? { id: CUSTOMER_ID, name: "Ana Gómez" } : null, error: null };
  }
  return { data: null, error: { message: "unknown" } };
});
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ rpc }) }));

import { CustomerQrModal } from "@/components/customers/CustomerQrModal";
import { useScanner } from "@/modules/pos/useScanner";
import { handlePosCodeScan } from "@/modules/pos/screen/posCodeScan";
import { resolveCustomerQr } from "@/modules/customers/qr";

function scan(code: string) {
  for (const ch of code) fireEvent.keyDown(window, { key: ch });
  fireEvent.keyDown(window, { key: "Enter" });
}

function MiniPos() {
  const [customer, setCustomer] = useState<{ id: string; name: string } | null>(null);
  useScanner((code) => {
    void handlePosCodeScan(code, {
      storeId: null,
      offline: false,
      pausedList: [],
      getPendingCharge: async () => null,
      getPausedSale: async () => null,
      openPendingCharge: () => undefined,
      resumePaused: () => undefined,
      notify: (title, variant) => toast({ title, variant }),
      resolveCustomerQr,
      attachCustomer: setCustomer,
    });
  });
  return <p>{customer ? `Cliente: ${customer.name}` : "Sin cliente"}</p>;
}

function renderWithQuery(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

function qrCode(): string {
  const preview = screen.getByTestId("customer-qr-preview");
  return within(preview).getByTestId("customer-qr-label").querySelector("[data-customer-qr]")?.getAttribute("data-customer-qr") ?? "";
}

describe("credencial QR del cliente (HW-07)", () => {
  beforeEach(() => {
    server.token = TOKEN_1;
    server.revoked = false;
    toast.mockClear();
    rpc.mockClear();
  });

  it("la ficha muestra el QR con el token (sin el id ni datos del cliente) y se puede imprimir y compartir", async () => {
    renderWithQuery(<CustomerQrModal customer={{ id: CUSTOMER_ID, name: "Ana Gómez" }} onOpenChange={() => undefined} />);
    await screen.findByTestId("customer-qr-preview");
    const code = qrCode();
    expect(code).toBe(`NSP1:cu:${TOKEN_1}`);
    expect(code).not.toContain(CUSTOMER_ID);
    expect(code).not.toMatch(/ana|g[oó]mez/i);
    expect(within(screen.getByTestId("customer-qr-preview")).getByText("CREDENCIAL DE CLIENTE")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Imprimir etiqueta/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Compartir/ })).toBeEnabled();
    expect(rpc).toHaveBeenCalledWith("customer_qr_issue", { p_customer_id: CUSTOMER_ID, p_rotate: false });
  });

  it("generar otro QR cambia el token", async () => {
    renderWithQuery(<CustomerQrModal customer={{ id: CUSTOMER_ID, name: "Ana Gómez" }} onOpenChange={() => undefined} />);
    await screen.findByTestId("customer-qr-preview");
    fireEvent.click(screen.getByRole("button", { name: /Generar otro QR/ }));
    await waitFor(() => expect(qrCode()).toBe(`NSP1:cu:${TOKEN_2}`));
    expect(rpc).toHaveBeenCalledWith("customer_qr_issue", { p_customer_id: CUSTOMER_ID, p_rotate: true });
  });

  it("sin permiso para gestionar, no ofrece rotar ni revocar", async () => {
    renderWithQuery(
      <CustomerQrModal customer={{ id: CUSTOMER_ID, name: "Ana Gómez" }} onOpenChange={() => undefined} canManage={false} />,
    );
    await screen.findByTestId("customer-qr-preview");
    expect(screen.queryByRole("button", { name: /Generar otro QR/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Revocar/ })).toBeNull();
  });

  it("escaneado en el POS asocia al cliente a la venta", async () => {
    renderWithQuery(<MiniPos />);
    scan(`NSP1:cu:${TOKEN_1}`);
    await waitFor(() => expect(screen.getByText("Cliente: Ana Gómez")).toBeInTheDocument());
    expect(rpc).toHaveBeenCalledWith("customer_qr_resolve", { p_token: TOKEN_1 });
  });

  it("un token inexistente o de otro negocio muestra 'Cliente no encontrado' sin datos", async () => {
    renderWithQuery(<MiniPos />);
    scan("NSP1:cu:aaaaaaaa-9a4d-4b6f-8e21-7c5d0a9b1e42");
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: "Cliente no encontrado", variant: "error" }));
    expect(screen.getByText("Sin cliente")).toBeInTheDocument();
  });

  it("un QR revocado deja de asociar", async () => {
    server.revoked = true;
    renderWithQuery(<MiniPos />);
    scan(`NSP1:cu:${TOKEN_1}`);
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: "Cliente no encontrado", variant: "error" }));
    expect(screen.getByText("Sin cliente")).toBeInTheDocument();
  });
});
