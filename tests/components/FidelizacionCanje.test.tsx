// PRD-07 (ADR-298): canje de puntos a saldo a favor. Modal de canje (valida
// antes de mandar, una clave de idempotencia por intento), panel de puntos de
// la ficha 360 (saldo, nivel, movimientos, candado sin la feature), chip del
// POS y la pantalla de configuración del programa.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...p }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...p}>
      {children}
    </a>
  ),
}));
vi.mock("@/components/saas/UpgradeModal", () => ({
  UpgradeModal: ({ featureKey }: { featureKey: string }) => <div data-testid="upgrade">{featureKey}</div>,
}));

let feature: boolean | undefined = true;
vi.mock("@/modules/saas/gating", () => ({ useFeature: () => feature }));
let caps: string[] = ["sales.create", "customers.view", "config.edit"];
vi.mock("@/modules/permissions/hooks", () => ({ useMyCapabilities: () => ({ data: { capabilities: caps } }) }));

const balance = {
  customer_id: "c1",
  balance: 250,
  available: 250,
  earned: 300,
  redeemed: 50,
  expired: 0,
  reversed: 0,
  adjusted: 0,
  tier_points: 300,
  tier: { name: "Plata", min_points: 150 },
  next_tier: { name: "Oro", min_points: 500 },
  enabled: true,
  program: { is_active: true, amount_per_point: 100, points_per_step: 1, point_value: 2, expiry_days: null, min_redeem_points: 100 },
};
const ledger = [
  { id: "l2", kind: "redeem", points: -50, amount: 100, reason: "Canje a saldo a favor", sale_id: null, expires_at: null, created_at: "2026-12-30T12:00:00Z" },
  { id: "l1", kind: "earn", points: 300, amount: 30000, reason: null, sale_id: "s1", expires_at: null, created_at: "2026-12-20T12:00:00Z" },
];
const redeem = vi.fn();
const saveProgram = vi.fn();
let program: Record<string, unknown> | null = null;
vi.mock("@/modules/loyalty/hooks", () => ({
  usePointsBalance: () => ({ data: balance, isLoading: false }),
  usePointsLedger: () => ({ data: ledger, isLoading: false }),
  useRedeemPoints: () => ({ mutateAsync: redeem, isPending: false }),
  useLoyaltyProgram: () => ({ data: program, isLoading: false }),
  useSaveLoyaltyProgram: () => ({ mutateAsync: saveProgram, isPending: false }),
}));

import { RedeemPointsModal } from "@/components/loyalty/RedeemPointsModal";
import { C360Loyalty } from "@/components/customers/c360/C360Loyalty";
import { LoyaltyProgramCard } from "@/components/loyalty/LoyaltyProgramCard";
import { CartSummary, type CartSummaryProps } from "@/components/pos/screen/CartPane";

const ana = { id: "c1", name: "Ana" };

beforeEach(() => {
  vi.clearAllMocks();
  feature = true;
  caps = ["sales.create", "customers.view", "config.edit"];
  program = null;
  redeem.mockResolvedValue({ id: "x", points: 250, amount: 500, balance: 0, store_credit: 500, store_credit_movement_id: "m", replayed: false });
  saveProgram.mockResolvedValue({});
});

describe("RedeemPointsModal", () => {
  it("propone todo el disponible, muestra el saldo a favor y canjea con una clave", async () => {
    const onRedeemed = vi.fn();
    render(<RedeemPointsModal open onOpenChange={() => {}} customer={ana} balance={balance} ctaLabel="Canjear y usar como saldo" onRedeemed={onRedeemed} />);
    expect(screen.getByTestId("redeem-available")).toHaveTextContent("250");
    expect((screen.getByLabelText("Puntos a canjear") as HTMLInputElement).value).toBe("250");
    // 250 puntos × $2
    expect(screen.getByTestId("redeem-amount").textContent).toMatch(/500/);
    fireEvent.click(screen.getByRole("button", { name: /Canjear y usar como saldo/ }));
    await waitFor(() => expect(redeem).toHaveBeenCalledTimes(1));
    const arg = redeem.mock.calls[0]![0] as { customerId: string; points: number; clientRequestId: string };
    expect(arg.customerId).toBe("c1");
    expect(arg.points).toBe(250);
    expect(arg.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => expect(onRedeemed).toHaveBeenCalled());
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("no deja canjear más de lo disponible ni menos del mínimo", () => {
    render(<RedeemPointsModal open onOpenChange={() => {}} customer={ana} balance={balance} />);
    const input = screen.getByLabelText("Puntos a canjear");
    const cta = screen.getByRole("button", { name: /^Canjear$/ });
    fireEvent.change(input, { target: { value: "300" } });
    expect(screen.getByText(/no tiene esos puntos/)).toBeInTheDocument();
    expect(cta).toBeDisabled();
    fireEvent.change(input, { target: { value: "50" } });
    expect(screen.getByText(/canje mínimo/i)).toBeInTheDocument();
    expect(cta).toBeDisabled();
    fireEvent.change(input, { target: { value: "120" } });
    expect(cta).not.toBeDisabled();
  });

  it("el reintento tras un error usa la misma clave; el error del servidor se traduce", async () => {
    redeem.mockRejectedValueOnce(new Error("insufficient_points"));
    render(<RedeemPointsModal open onOpenChange={() => {}} customer={ana} balance={balance} />);
    const cta = screen.getByRole("button", { name: /^Canjear$/ });
    fireEvent.click(cta);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "El cliente no tiene esos puntos disponibles.", variant: "error" })));
    fireEvent.click(cta);
    await waitFor(() => expect(redeem).toHaveBeenCalledTimes(2));
    const k1 = (redeem.mock.calls[0]![0] as { clientRequestId: string }).clientRequestId;
    const k2 = (redeem.mock.calls[1]![0] as { clientRequestId: string }).clientRequestId;
    expect(k2).toBe(k1);
  });
});

describe("C360Loyalty (ficha del cliente)", () => {
  it("muestra disponibles, nivel, lo que falta para el siguiente y los movimientos", () => {
    render(<C360Loyalty customer={ana} />);
    expect(screen.getByTestId("c360-points-available")).toHaveTextContent("250");
    expect(screen.getByText("Nivel Plata")).toBeInTheDocument();
    expect(screen.getByText(/Faltan 200 puntos para Oro/)).toBeInTheDocument();
    expect(screen.getByText("Canje a saldo a favor")).toBeInTheDocument();
    expect(screen.getByText("Puntos ganados")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Canjear/ })).not.toBeDisabled();
  });

  it("sin la feature: candado y planes, sin pedir el saldo", () => {
    feature = false;
    render(<C360Loyalty customer={ana} />);
    expect(screen.getByText(/Disponible desde el plan Pro/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ver planes" }));
    expect(screen.getByTestId("upgrade")).toHaveTextContent("fidelizacion");
    expect(screen.queryByTestId("c360-points-available")).toBeNull();
  });

  it("sin sales.create no ofrece canjear", () => {
    caps = ["customers.view"];
    render(<C360Loyalty customer={ana} />);
    expect(screen.queryByRole("button", { name: /Canjear/ })).toBeNull();
  });
});

describe("Chip de puntos en el POS", () => {
  const base: CartSummaryProps = {
    customer: ana,
    requireCustomer: false,
    storeCredit: 0,
    onCustomer: () => {},
    onVoucher: () => {},
    packsEnabled: false,
    onSellPack: () => {},
    subtotal: 1000,
    discountTotal: 0,
    discountLocked: false,
    onDiscount: () => {},
    onDiscountLocked: () => {},
    promos: [],
    coupon: null,
    couponInput: "",
    onCouponInput: () => {},
    onApplyCoupon: () => {},
    onRemoveCoupon: () => {},
    deliveryFee: 0,
    total: 1000,
    itemCount: 1,
    pinned: [],
    hasShift: true,
    canCheckout: true,
    onCheckout: () => {},
    onOpenShift: () => {},
    autoPrint: false,
    onAutoPrint: () => {},
  };

  it("con cliente y puntos: chip con nivel y 'Canjear y usar como saldo'", () => {
    const onRedeemPoints = vi.fn();
    render(<CartSummary {...base} points={{ available: 1250, tier: "Oro", canRedeem: true }} onRedeemPoints={onRedeemPoints} />);
    const chip = screen.getByTestId("pos-points-chip");
    expect(chip).toHaveTextContent(/1\.250 puntos/);
    expect(chip).toHaveTextContent("Oro");
    fireEvent.click(screen.getByRole("button", { name: /Canjear y usar como saldo/ }));
    expect(onRedeemPoints).toHaveBeenCalled();
  });

  it("sin puntos (feature apagada) o sin cliente no hay chip", () => {
    const { rerender } = render(<CartSummary {...base} points={null} />);
    expect(screen.queryByTestId("pos-points-chip")).toBeNull();
    rerender(<CartSummary {...base} customer={null} points={{ available: 10, tier: null, canRedeem: false }} />);
    expect(screen.queryByTestId("pos-points-chip")).toBeNull();
  });
});

describe("Configuración → Fidelización", () => {
  it("guarda el programa con valor del punto, canje mínimo y niveles", async () => {
    render(<LoyaltyProgramCard />);
    expect(screen.getByText("Programa sin configurar")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Pesos por punto"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Puntos"), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: /Agregar nivel/ }));
    fireEvent.change(screen.getByLabelText("Nombre del nivel 1"), { target: { value: "Bronce" } });
    fireEvent.change(screen.getByLabelText("Puntos del nivel 1"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(saveProgram).toHaveBeenCalledTimes(1));
    expect(saveProgram.mock.calls[0]![0]).toMatchObject({
      is_active: true,
      amount_per_point: 100,
      points_per_step: 1,
      point_value: 2,
      min_redeem_points: 100,
      expiry_days: null,
      tiers: [{ name: "Bronce", min_points: 0 }],
    });
  });

  it("valores inválidos no se guardan", () => {
    render(<LoyaltyProgramCard />);
    fireEvent.change(screen.getByLabelText("Pesos por punto"), { target: { value: "0" } });
    expect(screen.getByRole("button", { name: "Guardar" })).toBeDisabled();
  });

  it("sin config.edit: sólo lectura, sin botón Guardar", () => {
    caps = ["customers.view"];
    render(<LoyaltyProgramCard />);
    expect(screen.getByText(/Sólo el dueño cambia el programa/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Guardar" })).toBeNull();
  });

  it("sin la feature: candado y planes", () => {
    feature = false;
    render(<LoyaltyProgramCard />);
    expect(screen.getByText(/es del plan Pro/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ver planes" }));
    expect(screen.getByTestId("upgrade")).toHaveTextContent("fidelizacion");
  });
});
