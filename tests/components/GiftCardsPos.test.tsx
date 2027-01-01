// PRD-09 (ADR-301): gift cards en el POS. Tarjeta imprimible (código en
// Code 128 y en texto, vencimiento, dedicatoria), ventana de impresión de la
// venta, botón "Gift card" del POS (monto, cantidad, aviso fiscal) y consulta
// de saldo por código con canje al cliente de la venta.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const lookupMut = vi.fn();
const products = vi.fn();
const printable = vi.fn();
vi.mock("@/modules/giftCards/hooks", () => ({
  useGiftCardLookup: () => ({ mutateAsync: lookupMut, isPending: false }),
  useGiftCardProducts: () => products(),
  usePrintableGiftCards: () => printable(),
}));
const redeemMut = vi.fn();
vi.mock("@/modules/sales/hooks", () => ({
  useRedeemVoucher: () => ({ mutateAsync: redeemMut, isPending: false }),
}));
vi.mock("@/lib/print/webPrint", () => ({ printTicketIsolated: vi.fn(() => true) }));
vi.mock("@/lib/invoices/exportPdf", () => ({ downloadInvoicePdf: vi.fn(async () => undefined) }));

import { GiftCardPrintable } from "@/components/giftCards/GiftCardPrintable";
import { GiftCardTicketModal } from "@/components/giftCards/GiftCardTicketModal";
import { GiftCardLookupPanel } from "@/components/giftCards/GiftCardLookupPanel";
import { GiftCardPosModal } from "@/components/pos/GiftCardPosModal";
import { setPendingDedication, takePendingDedication } from "@/lib/giftCards/code";

const CODE = "GC-ABCD-EFGH-JKLN-PQ23";

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  toast.mockReset();
  lookupMut.mockReset();
  redeemMut.mockReset();
  products.mockReset();
  printable.mockReset();
  takePendingDedication();
});

describe("GiftCardPrintable", () => {
  it("lleva el monto, el código en texto y en Code 128, el vencimiento y la dedicatoria", () => {
    render(
      <GiftCardPrintable
        businessName="Kiosco Ana"
        code={CODE}
        amount={5000}
        expiresAt="2028-01-15T15:00:00Z"
        dedication={{ to: "Juli", message: "¡Feliz cumple!" }}
      />,
    );
    const card = screen.getByTestId("gift-card-printable");
    expect(card).toHaveAttribute("data-invoice-ticket");
    expect(within(card).getByTestId("gift-card-code")).toHaveTextContent(CODE);
    expect(card).toHaveTextContent("GIFT CARD");
    expect(card).toHaveTextContent(/5\.000/);
    expect(card).toHaveTextContent("Para: Juli");
    expect(card).toHaveTextContent("¡Feliz cumple!");
    expect(card).toHaveTextContent(/Vence: \d{2}\/01\/2028/);
    expect(card).toHaveTextContent("No válido como factura");
    const img = card.querySelector("img");
    expect(img?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
  });
});

describe("GiftCardTicketModal", () => {
  it("una tarjeta por unidad, con la dedicatoria que anotó el POS", async () => {
    printable.mockReturnValue({
      isLoading: false,
      isError: false,
      data: [
        { id: "g1", code: CODE, amount: 5000, status: "active", expires_at: null, unit_index: 1 },
        { id: "g2", code: "GC-ZZZZ-YYYY-XXXX-WW22", amount: 5000, status: "active", expires_at: null, unit_index: 2 },
      ],
    });
    setPendingDedication({ to: "Juli", message: "" });
    render(
      <GiftCardTicketModal open onOpenChange={() => undefined} saleId="s1" saleLabel="42" businessName="Kiosco Ana" />,
    );
    const preview = screen.getByTestId("gift-card-preview");
    expect(within(preview).getAllByTestId("gift-card-printable")).toHaveLength(2);
    expect(preview).toHaveTextContent("1 de 2");
    expect(preview).toHaveTextContent("GC-ZZZZ-YYYY-XXXX-WW22");
    await waitFor(() => expect(screen.getByLabelText("Para (opcional)")).toHaveValue("Juli"));
    expect(preview).toHaveTextContent("Para: Juli");
    expect(screen.getByRole("button", { name: /Imprimir/ })).toBeEnabled();
  });

  it("sin gift cards no ofrece imprimir", () => {
    printable.mockReturnValue({ isLoading: false, isError: false, data: [] });
    render(<GiftCardTicketModal open onOpenChange={() => undefined} saleId="s1" saleLabel="42" businessName="X" />);
    expect(screen.getByText("Esta venta no tiene gift cards para imprimir.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Imprimir/ })).toBeDisabled();
  });
});

describe("GiftCardLookupPanel", () => {
  it("un código mal formado no consulta", async () => {
    wrap(<GiftCardLookupPanel />);
    fireEvent.change(screen.getByLabelText("Código de la gift card"), { target: { value: "VAL-ABCDEFGH" } });
    fireEvent.click(screen.getByRole("button", { name: /Consultar/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/GC-XXXX/);
    expect(lookupMut).not.toHaveBeenCalled();
  });

  it("muestra saldo y estado sin el código completo; sin cliente en la venta pide elegirlo", async () => {
    lookupMut.mockResolvedValue({
      id: "g1", code_last4: "PQ23", amount: 5000, status: "active", expires_at: null,
      sold_at: "2027-01-01T00:00:00Z", redeemed_at: null, voided_at: null, sale_id: "s1",
    });
    wrap(<GiftCardLookupPanel customer={null} storeId={null} />);
    fireEvent.change(screen.getByLabelText("Código de la gift card"), { target: { value: "gcabcdefghjklnpq23" } });
    fireEvent.click(screen.getByRole("button", { name: /Consultar/ }));
    const res = await screen.findByTestId("gift-card-lookup-result");
    expect(lookupMut).toHaveBeenCalledWith(CODE);
    expect(res).toHaveTextContent("GC-····-····-····-PQ23");
    expect(res).not.toHaveTextContent("ABCD");
    expect(res).toHaveTextContent("Disponible");
    expect(res).toHaveTextContent(/Elegí un cliente/);
  });

  it("con cliente: pasa la gift card a su saldo con el canje de vales", async () => {
    lookupMut.mockResolvedValue({
      id: "g1", code_last4: "PQ23", amount: 5000, status: "active", expires_at: null,
      sold_at: "2027-01-01T00:00:00Z", redeemed_at: null, voided_at: null, sale_id: "s1",
    });
    redeemMut.mockResolvedValue({ voucher_id: "g1", amount: 5000, customer_id: "c1" });
    const onRedeemed = vi.fn();
    wrap(<GiftCardLookupPanel customer={{ id: "c1", name: "Ana" }} storeId="st1" onRedeemed={onRedeemed} />);
    fireEvent.change(screen.getByLabelText("Código de la gift card"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Consultar/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Pasar a saldo de Ana/ }));
    await waitFor(() => expect(redeemMut).toHaveBeenCalledWith({ code: CODE, customerId: "c1", storeId: "st1" }));
    expect(onRedeemed).toHaveBeenCalledWith(5000);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("tope de consultas: mensaje claro", async () => {
    lookupMut.mockRejectedValue(new Error("rate_limited"));
    wrap(<GiftCardLookupPanel />);
    fireEvent.change(screen.getByLabelText("Código de la gift card"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Consultar/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Esperá un minuto/);
  });
});

describe("GiftCardPosModal", () => {
  const open = { id: "p1", name: "Gift card libre", sku: null, price: 0, unit: "un", category_id: null, price_mode: "open" as const, open_price_min: 1000, open_price_max: 100000 };

  it("avisa la doble facturación y suma la gift card con monto, cantidad y dedicatoria", async () => {
    products.mockReturnValue({ isLoading: false, data: [open] });
    const onAdd = vi.fn();
    const onOpenChange = vi.fn();
    wrap(<GiftCardPosModal open onOpenChange={onOpenChange} customer={null} storeId={null} onAdd={onAdd} />);
    expect(screen.getByText("Doble facturación")).toBeInTheDocument();
    expect(screen.getByText(/Sólo ticket/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Monto"), { target: { value: "500" } });
    expect(screen.getByText(/El mínimo es/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Monto"), { target: { value: "8000" } });
    fireEvent.change(screen.getByLabelText("Cantidad"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Para (opcional)"), { target: { value: "Juli" } });
    fireEvent.click(screen.getByRole("button", { name: /^Agregar/ }));
    expect(onAdd).toHaveBeenCalledWith(open, 8000, 2);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(takePendingDedication()).toEqual({ to: "Juli", message: "" });
  });

  it("sin productos gift card explica cómo crearlos", () => {
    products.mockReturnValue({ isLoading: false, data: [] });
    wrap(<GiftCardPosModal open onOpenChange={() => undefined} customer={null} storeId={null} onAdd={vi.fn()} />);
    expect(screen.getByText("Todavía no hay gift cards a la venta")).toBeInTheDocument();
  });
});
