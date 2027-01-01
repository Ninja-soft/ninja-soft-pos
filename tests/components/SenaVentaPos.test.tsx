// PRD-14 (ADR-304): seña de venta en el POS. "Reservar con seña" (monto
// mínimo del 10%, bloqueo sin conexión, reserva + seña en una RPC con clave de
// idempotencia), comprobante imprimible con el código de retiro, panel de
// señas en Reservas (devolver / dar por perdida con motivo, sólo dueño o
// encargado) y "Cobrar saldo" en la entrega.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const createMut = vi.fn();
const refundMut = vi.fn();
const forfeitMut = vi.fn();
vi.mock("@/modules/stock/reservationDeposits", () => ({
  useReservationDepositMutations: () => ({
    createWithDeposit: { mutateAsync: createMut, isPending: false },
    add: { mutateAsync: vi.fn(), isPending: false },
    refund: { mutateAsync: refundMut, isPending: false },
    forfeit: { mutateAsync: forfeitMut, isPending: false },
  }),
}));
const verifyMut = vi.fn();
vi.mock("@/modules/stock/reservations", () => ({
  useReservationMutations: () => ({
    verify: { mutateAsync: verifyMut, isPending: false },
    deliver: { mutateAsync: vi.fn(), isPending: false },
  }),
}));
const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.mock("@/lib/print/webPrint", () => ({ printTicketIsolated: vi.fn(() => true) }));
vi.mock("@/lib/invoices/exportPdf", () => ({ downloadInvoicePdf: vi.fn(async () => undefined) }));

import { ReserveWithDepositModal } from "@/components/pos/ReserveWithDepositModal";
import { ReservationDepositPrintable } from "@/components/stock/reservations/ReservationDepositPrintable";
import { ReservationDepositTicketModal } from "@/components/stock/reservations/ReservationDepositTicketModal";
import { ReservationDepositsPanel } from "@/components/stock/reservations/ReservationDepositsPanel";
import { ReservationDeliverModal } from "@/components/stock/reservations/ReservationDeliverModal";
import type { ReservationDeposit } from "@/lib/stock/reservationDeposits";
import type { StockReservation } from "@/lib/stock/reservations";

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  toast.mockReset();
  createMut.mockReset();
  refundMut.mockReset();
  forfeitMut.mockReset();
  verifyMut.mockReset();
  push.mockReset();
});

const LINES = [
  { productId: "p1", variantId: null, name: "Bici rodado 29", quantity: 1, unit: "un" },
  { productId: "p2", variantId: "v1", variantLabel: "Negro", name: "Casco", quantity: 2, unit: "un" },
];

function reserveModal(p: Partial<Parameters<typeof ReserveWithDepositModal>[0]> = {}) {
  const onReserved = vi.fn();
  wrap(
    <ReserveWithDepositModal
      open
      onOpenChange={vi.fn()}
      storeId="s1"
      storeName="Centro"
      lines={LINES}
      total={100000}
      customer={{ id: "c1", name: "Ana Pérez" }}
      hasShift
      offline={false}
      minPct={10}
      defaultDays={7}
      businessName="Bicis Ana"
      onReserved={onReserved}
      {...p}
    />,
  );
  return { onReserved };
}

describe("ReserveWithDepositModal", () => {
  it("precarga el cliente y la seña mínima (10%) con el saldo", () => {
    reserveModal();
    expect(screen.getByLabelText("Cliente")).toHaveValue("Ana Pérez");
    expect(screen.getByLabelText("Monto de la seña")).toHaveValue("10000");
    expect(screen.getByText(/Mínimo \$\s?10\.000(,00)? \(10% del total\)/)).toBeInTheDocument();
    expect(screen.getByText("Saldo al retirar").nextSibling).toHaveTextContent(/90\.000/);
  });

  it("reserva y cobra la seña en una RPC con clave de idempotencia", async () => {
    createMut.mockResolvedValue({
      reservation_id: "r1",
      number: 42,
      pickup_code: "123456",
      expires_at: "2027-01-08T12:00:00Z",
      deposit: { id: "d1", amount: 10000, method: "transfer", status: "held" },
      replayed: false,
    });
    const { onReserved } = reserveModal();
    fireEvent.change(screen.getByLabelText("Documento (opcional)"), { target: { value: "30.123.456" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Medio de la seña" }));
    fireEvent.click(await screen.findByRole("option", { name: "Transferencia" }));
    fireEvent.change(screen.getByLabelText("N° de operación (opcional)"), { target: { value: "OP-9" } });
    fireEvent.click(screen.getByRole("button", { name: /Reservar y cobrar \$\s?10\.000/ }));
    await waitFor(() => expect(onReserved).toHaveBeenCalled());
    const args = createMut.mock.calls[0]![0];
    expect(args).toMatchObject({
      storeId: "s1",
      customerId: "c1",
      customerName: "Ana Pérez",
      customerDoc: "30.123.456",
      amount: 10000,
      method: "transfer",
      reference: "OP-9",
      items: [
        { product_id: "p1", variant_id: null, qty: 1 },
        { product_id: "p2", variant_id: "v1", qty: 2 },
      ],
    });
    expect(args.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
    const ticket = onReserved.mock.calls[0]![1];
    expect(ticket).toMatchObject({ number: 42, pickupCode: "123456", deposit: 10000, total: 100000, customerDoc: "30123456" });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("no deja reservar por debajo del mínimo", async () => {
    reserveModal();
    fireEvent.change(screen.getByLabelText("Monto de la seña"), { target: { value: "500" } });
    fireEvent.click(screen.getByRole("button", { name: /Reservar y cobrar/ }));
    expect(await screen.findByText("La seña es menor al mínimo configurado.")).toBeInTheDocument();
    expect(createMut).not.toHaveBeenCalled();
  });

  it("sin conexión queda bloqueado con un mensaje claro", () => {
    reserveModal({ offline: true });
    expect(screen.getByText(/La seña y el stock se validan en NinjaSoft/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Reservar y cobrar/ })).toBeDisabled();
  });

  it("muestra el error del servidor legible", async () => {
    createMut.mockRejectedValue({ message: "insufficient_available_stock: Casco" });
    reserveModal();
    fireEvent.click(screen.getByRole("button", { name: /Reservar y cobrar/ }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: "No hay disponible suficiente de Casco en esta sucursal." }),
      ),
    );
  });
});

const TICKET = {
  businessName: "Bicis Ana",
  storeName: "Centro",
  number: 42,
  customerName: "Ana Pérez",
  customerDoc: "30123456",
  items: [{ name: "Bici rodado 29", qty: 1, unit: "un" }],
  total: 100000,
  deposit: 10000,
  method: "cash" as const,
  expiresAt: "2027-01-08T12:00:00Z",
  createdAt: "2027-01-01T12:00:00Z",
  pickupCode: "123456",
};

describe("Comprobante de seña", () => {
  it("lleva la reserva, la seña, el saldo, el vencimiento y el código", () => {
    render(<ReservationDepositPrintable data={TICKET} />);
    const t = screen.getByTestId("reservation-deposit-printable");
    expect(t).toHaveTextContent("COMPROBANTE DE SEÑA");
    expect(t).toHaveTextContent("Reserva #42");
    expect(t).toHaveTextContent(/Seña \(Efectivo\)\s*\$\s?10\.000/);
    expect(t).toHaveTextContent(/Saldo a pagar\s*\$\s?90\.000/);
    expect(t).toHaveTextContent(/Vence: \d{2}\/01\/2027/);
    expect(within(t).getByTestId("reservation-pickup-code")).toHaveTextContent("123456");
    expect(t).toHaveTextContent("No válido como factura");
  });

  it("reimpreso no lleva el código y se imprime por el navegador", async () => {
    const { printTicketIsolated } = await import("@/lib/print/webPrint");
    render(<ReservationDepositTicketModal data={{ ...TICKET, pickupCode: null }} onOpenChange={vi.fn()} />);
    expect(screen.queryByTestId("reservation-pickup-code")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Imprimir/ }));
    expect(printTicketIsolated).toHaveBeenCalled();
  });
});

const dep = (p: Partial<ReservationDeposit>): ReservationDeposit => ({
  id: "d1",
  reservation_id: "r1",
  method: "cash",
  reference: null,
  amount: 10000,
  applied_amount: 0,
  refunded_amount: 0,
  forfeited_amount: 0,
  status: "held",
  sale_id: null,
  refund_reason: null,
  forfeit_reason: null,
  created_at: "2027-01-01T12:00:00Z",
  ...p,
});

describe("ReservationDepositsPanel", () => {
  it("el cajero ve la seña pero no la devuelve", () => {
    render(<ReservationDepositsPanel reservationNumber={42} reservationOpen deposits={[dep({})]} canManage={false} offline={false} />);
    expect(screen.getByText(/Retenida \$\s?10\.000(,00)?: se descuenta al cobrar el saldo/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Devolver/ })).toBeNull();
  });

  it("el encargado la devuelve con motivo (vigente: no se puede dar por perdida)", async () => {
    refundMut.mockResolvedValue({ deposit_id: "d1", refunded: 10000, status: "refunded" });
    render(<ReservationDepositsPanel reservationNumber={42} reservationOpen deposits={[dep({})]} canManage offline={false} />);
    expect(screen.queryByRole("button", { name: /Dar por perdida/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Devolver \$\s?10\.000/ }));
    const confirm = screen.getByRole("button", { name: "Devolver seña" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Motivo de la devolución"), { target: { value: "Se arrepintió" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(refundMut).toHaveBeenCalledWith({ depositId: "d1", reason: "Se arrepintió" }));
  });

  it("con la reserva vencida la puede dar por perdida", async () => {
    forfeitMut.mockResolvedValue({ deposit_id: "d1", forfeited: 10000, status: "forfeited" });
    render(<ReservationDepositsPanel reservationNumber={42} reservationOpen={false} deposits={[dep({})]} canManage offline={false} />);
    fireEvent.click(screen.getByRole("button", { name: /Dar por perdida/ }));
    fireEvent.change(screen.getByLabelText("Motivo para darla por perdida"), { target: { value: "No vino a retirar" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Dar por perdida" }).at(-1)!);
    await waitFor(() => expect(forfeitMut).toHaveBeenCalledWith({ depositId: "d1", reason: "No vino a retirar" }));
  });

  it("sin conexión no se opera", () => {
    render(<ReservationDepositsPanel reservationNumber={42} reservationOpen={false} deposits={[dep({})]} canManage offline />);
    expect(screen.getByRole("button", { name: /Devolver/ })).toBeDisabled();
    expect(screen.getByText(/Sin conexión no se devuelven/)).toBeInTheDocument();
  });

  it("una seña aplicada se muestra y ya no se devuelve", () => {
    render(
      <ReservationDepositsPanel
        reservationNumber={42}
        reservationOpen={false}
        deposits={[dep({ status: "applied", applied_amount: 10000, sale_id: "s1" })]}
        canManage
        offline={false}
      />,
    );
    expect(screen.getByText("Aplicada a la venta")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Devolver/ })).toBeNull();
  });
});

const RES: StockReservation = {
  id: "r1",
  number: 42,
  store_id: "s1",
  origin_store_id: null,
  channel: "mostrador",
  customer_id: null,
  customer_name: "Ana Pérez",
  customer_phone: null,
  customer_doc: "30123456",
  failed_attempts: 0,
  status: "reservada",
  expires_at: "2099-01-08T12:00:00Z",
  notes: null,
  total_units: 1,
  total_value: 100000,
  sale_id: null,
  cancel_reason: null,
  created_at: "2027-01-01T12:00:00Z",
  prepared_at: null,
  delivered_at: null,
  items: [],
};

describe("ReservationDeliverModal con seña", () => {
  it("es Cobrar saldo: muestra la seña y sólo cobra por el POS", async () => {
    verifyMut.mockResolvedValue({ ok: true, id: "r1", number: 42 });
    wrap(<ReservationDeliverModal reservation={RES} onOpenChange={vi.fn()} canOverride={false} heldDeposit={10000} />);
    expect(screen.getByText(/Cobrar saldo de la reserva #42/)).toBeInTheDocument();
    expect(screen.getByTestId("reservation-held-deposit")).toHaveTextContent(/Seña retenida \$\s?10\.000.*\$\s?90\.000/);
    expect(screen.queryByRole("button", { name: "Entregar con esa venta" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Código de retiro"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Cobrar saldo en el POS" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/pos?reservation=r1"));
  });

  it("sin conexión no valida", () => {
    wrap(<ReservationDeliverModal reservation={RES} onOpenChange={vi.fn()} canOverride={false} heldDeposit={10000} offline />);
    fireEvent.change(screen.getByLabelText("Código de retiro"), { target: { value: "123456" } });
    expect(screen.getByRole("button", { name: "Cobrar saldo en el POS" })).toBeDisabled();
  });
});
