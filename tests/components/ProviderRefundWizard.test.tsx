// PAY-20: reintegro por el medio original dentro del wizard de devolución.
// Paso "Reintegro" (ProviderRefundChoice) con las opciones reales del registro
// y el panel de la pata (ProviderRefundPanel) para Talo / Ualá Bis.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProviderRefundChoice, type ProviderRefundStepProps } from "@/components/sales/ProviderRefundChoice";
import { buildRefundChoices, type RefundablePayment } from "@/lib/payments/refundProviders";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const runLeg = vi.fn();
const fallback = vi.fn();
vi.mock("@/modules/sales/providerRefund", () => ({
  useRunReturnRefund: () => ({ mutateAsync: runLeg, isPending: false }),
}));
vi.mock("@/modules/sales/mpRefund", () => ({
  useMpRefundFallback: () => ({ mutate: fallback, isPending: false }),
}));

import { ProviderRefundPanel } from "@/components/sales/ProviderRefundPanel";

const pay = (over: Partial<RefundablePayment>): RefundablePayment => ({
  payment_id: "p1",
  intent_id: "i1",
  provider_key: "talo",
  paid: 1000,
  refunded: 0,
  refundable: 1000,
  expired: false,
  paid_at: "2026-12-20T12:00:00Z",
  ...over,
});

function step(payments: RefundablePayment[], total: number, over: Partial<ProviderRefundStepProps> = {}) {
  const o = buildRefundChoices(null, { feature: true, is_supervisor: false, providers: { talo: true, ualabis: true, dlocalgo: true }, payments }, total);
  const choice = o.choices[0] ?? null;
  const props: ProviderRefundStepProps = {
    available: o.choices.length > 0,
    reasons: o.reasons,
    on: false,
    choices: o.choices,
    choice,
    amountStr: String(choice?.max ?? ""),
    max: choice?.max ?? 0,
    amount: choice?.max ?? 0,
    rest: Math.max(0, total - (choice?.max ?? 0)),
    needsPin: !o.isSupervisor,
    onToggle: vi.fn(),
    onPayment: vi.fn(),
    onAmount: vi.fn(),
    ...over,
  };
  return props;
}

describe("paso Reintegro del wizard", () => {
  it("devolución parcial de una venta Ualá: no ofrece el reintegro y explica por qué", () => {
    render(<ProviderRefundChoice mp={step([pay({ provider_key: "ualabis" })], 400)} />);
    expect(screen.queryByRole("button", { name: /Reintegrar por/ })).toBeNull();
    expect(screen.getByText(/Ualá Bis sólo devuelve el cobro completo/)).toBeTruthy();
  });

  it("PAY-22: venta con Nave y Mobbex: explica que se devuelve desde el panel", () => {
    const o = buildRefundChoices(null, null, 400, ["nave", "mobbex", "gocuotas", "getnet"]);
    render(<ProviderRefundChoice mp={{ ...step([], 400), reasons: o.reasons, available: false, choice: null }} />);
    expect(screen.queryByRole("button", { name: /Reintegrar por/ })).toBeNull();
    for (const l of ["Nave", "Mobbex", "GO Cuotas", "Getnet"])
      expect(screen.getByText(`Se devuelve desde el panel de ${l}.`)).toBeTruthy();
  });

  it("devolución total de una venta Ualá: ofrece el cobro completo sin monto editable", () => {
    const props = step([pay({ provider_key: "ualabis" })], 1000, { on: true });
    render(<ProviderRefundChoice mp={props} />);
    expect(screen.getByRole("button", { name: /Reintegrar por Ualá Bis/ })).toBeTruthy();
    expect(screen.queryByLabelText(/Monto a reintegrar/)).toBeNull();
    expect(screen.getByText(/no se puede reintegrar una parte/)).toBeTruthy();
  });

  it("Talo: total o una parte, con PIN de supervisor", () => {
    const props = step([pay({})], 400, { on: true });
    render(<ProviderRefundChoice mp={props} />);
    const toggle = screen.getByRole("button", { name: /Reintegrar por Talo/ });
    expect(toggle.textContent).toMatch(/Pide PIN de supervisor/);
    const input = screen.getByLabelText(/Monto a reintegrar por Talo/);
    fireEvent.change(input, { target: { value: "150" } });
    expect(props.onAmount).toHaveBeenCalledWith("150");
    fireEvent.click(toggle);
    expect(props.onToggle).toHaveBeenCalledWith(false);
  });

  it("varios medios: elige el cobro", () => {
    const props = step([pay({ payment_id: "t1" }), pay({ payment_id: "d1", provider_key: "dlocalgo", refundable: 300, paid: 300 })], 1000, { on: true });
    render(<ProviderRefundChoice mp={props} />);
    expect(screen.getByRole("button", { name: /medio de pago original/ })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "d1" } });
    expect(props.onPayment).toHaveBeenCalledWith("d1");
  });
});

describe("panel de la pata", () => {
  beforeEach(() => {
    runLeg.mockReset();
    toast.mockReset();
  });

  it("Talo rechazó: reintentar va a la Edge de Talo con el intent; ofrece efectivo o vale", async () => {
    runLeg.mockResolvedValue({ status: "approved", refund_id: "r1", mp_refund_id: "TRX-1" });
    const onChange = vi.fn();
    render(
      <ProviderRefundPanel
        refund={{ id: "r1", amount: 300, status: "failed", error_code: "talo_refund_failed", mp_refund_id: null, provider_key: "talo", intent_id: "i1" }}
        onChange={onChange}
      />,
    );
    expect(screen.getByText("Talo no pudo")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Devolver en efectivo/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Reintentar/ }));
    await waitFor(() => expect(runLeg).toHaveBeenCalledWith({ providerKey: "talo", refundId: "r1", intentId: "i1" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ status: "approved", mp_refund_id: "TRX-1" })));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Reintegro hecho por Talo" }));
  });

  it("Talo dice que ya devolvió: no ofrece efectivo ni vale", () => {
    render(
      <ProviderRefundPanel
        refund={{ id: "r3", amount: 300, status: "failed", error_code: "amount_exceeds_refundable", mp_refund_id: null, provider_key: "talo", intent_id: "i1" }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Devolver en efectivo/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Dar un vale/ })).toBeNull();
    expect(screen.getByText(/ya fue devuelto en parte o por completo/)).toBeTruthy();
  });

  it("sin medio: es Mercado Pago, como antes", () => {
    render(<ProviderRefundPanel refund={{ id: "r2", amount: 100, status: "pending", error_code: null, mp_refund_id: null }} />);
    expect(screen.getByText("Por enviar a Mercado Pago")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Enviar a Mercado Pago/ })).toBeTruthy();
  });
});
