// PAY-23 (ADR-297): "Cobrar por link" en la ficha de cuenta corriente. Sólo
// dueño o encargado, con Mercado Pago en el plan y con deuda; el estado de
// cada link sale de accountLinkState (pagado e imputado, sin imputar, etc.).
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({}) }));

import { AccountCuponButton, AccountLinkButton } from "@/components/account/AccountLinkModal";
import {
  accountLinkErrorMessage,
  accountLinkState,
  accountLinkWhatsappMessage,
} from "@/modules/customers/accountLink";

const button = () => screen.queryByRole("button", { name: /Cobrar por link/ });

describe("AccountLinkButton", () => {
  it("dueño / encargado con Mercado Pago y deuda: abre el modal", () => {
    const onOpen = vi.fn();
    render(<AccountLinkButton canManage mpEnabled balance={1500} onOpen={onOpen} />);
    fireEvent.click(button()!);
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("cajero: no se muestra", () => {
    render(<AccountLinkButton canManage={false} mpEnabled balance={1500} onOpen={() => undefined} />);
    expect(button()).toBeNull();
  });

  it("sin Mercado Pago en el plan o mientras carga: no se muestra", () => {
    const { rerender } = render(<AccountLinkButton canManage mpEnabled={false} balance={1500} onOpen={() => undefined} />);
    expect(button()).toBeNull();
    rerender(<AccountLinkButton canManage mpEnabled={undefined} balance={1500} onOpen={() => undefined} />);
    expect(button()).toBeNull();
  });

  it("sin deuda (saldo 0 o a favor): no se muestra", () => {
    const { rerender } = render(<AccountLinkButton canManage mpEnabled balance={0} onOpen={() => undefined} />);
    expect(button()).toBeNull();
    rerender(<AccountLinkButton canManage mpEnabled balance={-200} onOpen={() => undefined} />);
    expect(button()).toBeNull();
  });
});

describe("accountLinkState", () => {
  it("pendiente: se puede anular", () => {
    expect(accountLinkState({ status: "pending", account_movement_id: null, account_error: null })).toMatchObject({
      label: "Esperando el pago",
      canCancel: true,
      canRetry: false,
    });
  });

  it("pagado e imputado / pagado con error (reintentar)", () => {
    expect(accountLinkState({ status: "approved", account_movement_id: "m1", account_error: null })).toMatchObject({
      label: "Pagado e imputado",
      tone: "success",
      canRetry: false,
    });
    expect(accountLinkState({ status: "approved", account_movement_id: null, account_error: "no_actor" })).toMatchObject({
      label: "Pagado, sin imputar",
      tone: "danger",
      canRetry: true,
    });
  });

  it("vencido / anulado: sin acciones", () => {
    for (const status of ["expired", "cancelled", "rejected"] as const) {
      const s = accountLinkState({ status, account_movement_id: null, account_error: null });
      expect(s.canCancel || s.canRetry).toBe(false);
    }
    expect(accountLinkState({ status: "expired", account_movement_id: null, account_error: null }).label).toBe("Vencido");
  });
});

describe("copy", () => {
  it("errores en castellano", () => {
    expect(accountLinkErrorMessage(new Error("amount_exceeds_debt"))).toMatch(/supera la deuda/);
    expect(accountLinkErrorMessage(new Error("feature_not_in_plan: cuenta_corriente"))).toMatch(/cuenta corriente/);
    expect(accountLinkErrorMessage(new Error("not_connected"))).toMatch(/Conectá/);
  });

  it("mensaje de WhatsApp con monto y link", () => {
    const m = accountLinkWhatsappMessage({ name: "Ana", amount: "$ 700", url: "https://mp.invalid/x", business: "Kiosco" });
    expect(m).toContain("Ana");
    expect(m).toContain("$ 700");
    expect(m).toContain("https://mp.invalid/x");
    expect(m).toContain("Kiosco");
  });
});

// PAY-24 (ADR-303): "Cupón Rapipago / Pago Fácil" junto a "Cobrar por link".
describe("AccountCuponButton", () => {
  const cupon = () => screen.queryByRole("button", { name: /Cupón Rapipago \/ Pago Fácil/ });

  it("dueño / encargado con Mercado Pago, cupones y deuda: abre el modal", () => {
    const onOpen = vi.fn();
    render(<AccountCuponButton canManage mpEnabled cuponEnabled balance={1500} onOpen={onOpen} />);
    fireEvent.click(cupon()!);
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("cajero, sin cupones en el plan, sin Mercado Pago o sin deuda: no se muestra", () => {
    const { rerender } = render(
      <AccountCuponButton canManage={false} mpEnabled cuponEnabled balance={1500} onOpen={() => undefined} />,
    );
    expect(cupon()).toBeNull();
    rerender(<AccountCuponButton canManage mpEnabled cuponEnabled={false} balance={1500} onOpen={() => undefined} />);
    expect(cupon()).toBeNull();
    rerender(<AccountCuponButton canManage mpEnabled cuponEnabled={undefined} balance={1500} onOpen={() => undefined} />);
    expect(cupon()).toBeNull();
    rerender(<AccountCuponButton canManage mpEnabled={false} cuponEnabled balance={1500} onOpen={() => undefined} />);
    expect(cupon()).toBeNull();
    rerender(<AccountCuponButton canManage mpEnabled cuponEnabled balance={0} onOpen={() => undefined} />);
    expect(cupon()).toBeNull();
  });
});
