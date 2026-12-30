// PRD-56: un canal de cobro bloqueado por plan se ve deshabilitado, muestra el
// tooltip "Desactivado, debés hacer upgrade al plan X" y un click en cualquier
// parte abre el UpgradeModal. Sólo UI: el gating real es server-side.
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

// El Popover de Radix (tooltip) mide el ancla con ResizeObserver; jsdom no lo trae.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

// El modal real es un chunk dinámico que pide los planes: lo reemplazamos por un
// marcador con la feature que recibió.
vi.mock("@/components/saas/UpgradeModal", () => ({
  UpgradeModal: ({ open, featureKey, featureLabel }: { open: boolean; featureKey: string; featureLabel: string }) =>
    open ? (
      <div role="dialog" data-feature={featureKey}>
        {featureLabel} no está en tu plan
      </div>
    ) : null,
}));

import { BrandCard, type ChannelHandlers } from "@/components/dashboard-team/payments/BrandCard";
import { LockedFeatureHint, lockedFeatureText } from "@/components/saas/LockedFeatureHint";
import { BRAND_BY_KEY, type BrandGroup } from "@/lib/payments/catalog";
import type { PlanForUpgrade } from "@/modules/saas/gating";

const PLANS: PlanForUpgrade[] = [
  {
    key: "pro",
    name: "Pro",
    secondary_name: null,
    image_url: null,
    monthly_price_ars: 30000,
    sort: 2,
    limits: { modules: { mercado_pago: true, mercadopago_point: true } },
  },
];

const GROUP: BrandGroup = {
  brand: BRAND_BY_KEY.mercadopago!,
  channels: [
    { key: "mercadopago", name: "Mercado Pago QR", channel: "qr_link", implemented: true, placeholder: false },
    { key: "mercadopago_point", name: "Mercado Pago Point", channel: "point", implemented: true, placeholder: false },
  ],
};

const handlers: ChannelHandlers = {
  onToggle: vi.fn(),
  onSurcharge: vi.fn(),
  onOpenPlans: vi.fn(),
  onConnect: vi.fn(),
};

function renderCard(features: Record<string, boolean>) {
  return render(
    <BrandCard group={GROUP} byKey={new Map()} features={features} plans={PLANS} handlers={handlers} />,
  );
}

describe("LockedFeatureHint", () => {
  it("texto literal del bloqueo", () => {
    expect(lockedFeatureText("Pro")).toBe("Desactivado, debés hacer upgrade al plan Pro");
  });

  it("sin bloqueo renderiza los hijos tal cual", () => {
    const onUpgrade = vi.fn();
    const { container } = render(
      <LockedFeatureHint locked={false} planName="Pro" onUpgrade={onUpgrade}>
        <span>contenido</span>
      </LockedFeatureHint>,
    );
    expect(container.querySelector("[aria-disabled]")).toBeNull();
    fireEvent.click(screen.getByText("contenido"));
    expect(onUpgrade).not.toHaveBeenCalled();
  });

  it("Enter sobre el bloque abre el upgrade", () => {
    const onUpgrade = vi.fn();
    render(
      <LockedFeatureHint locked planName="Pro" onUpgrade={onUpgrade}>
        <span>contenido</span>
      </LockedFeatureHint>,
    );
    const block = screen.getByRole("group", { name: lockedFeatureText("Pro") });
    fireEvent.keyDown(block, { key: "Enter" });
    expect(onUpgrade).toHaveBeenCalledTimes(1);
  });
});

describe("BrandCard · canal bloqueado por plan (PRD-56)", () => {
  it("con la feature apagada el canal se ve deshabilitado y muestra el tooltip con el texto exacto", () => {
    renderCard({ mercado_pago: true, mercadopago_point: false });
    const block = screen.getByRole("group", { name: "Desactivado, debés hacer upgrade al plan Pro" });
    expect(block).toHaveAttribute("aria-disabled", "true");
    // El canal habilitado (QR + link) no queda bloqueado.
    expect(screen.getAllByRole("group", { name: /Desactivado/ })).toHaveLength(1);
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.mouseEnter(block);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Desactivado, debés hacer upgrade al plan Pro");

    fireEvent.mouseLeave(block);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("el foco con teclado también muestra el tooltip", () => {
    renderCard({ mercado_pago: true, mercadopago_point: false });
    fireEvent.focus(screen.getByRole("group", { name: /Desactivado/ }));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Desactivado, debés hacer upgrade al plan Pro");
  });

  it("click en cualquier parte del canal abre el UpgradeModal con la feature del canal", () => {
    renderCard({ mercado_pago: true, mercadopago_point: false });
    expect(screen.queryByRole("dialog")).toBeNull();
    const block = screen.getByRole("group", { name: /Desactivado/ });
    // Un texto cualquiera del canal (no el botón "Mejorar plan").
    fireEvent.click(within(block).getAllByText(/Disponible desde el plan/)[0]!);
    expect(screen.getByRole("dialog")).toHaveAttribute("data-feature", "mercadopago_point");
  });

  it("con todos los canales bloqueados el bloque de la marca también queda deshabilitado", () => {
    renderCard({ mercado_pago: false, mercadopago_point: false });
    const block = screen.getByRole("group", { name: "Desactivado, debés hacer upgrade al plan Pro" });
    fireEvent.click(within(block).getByText("Incluye"));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-feature", "mercado_pago");
  });

  it("con la feature encendida no hay bloqueo", () => {
    renderCard({ mercado_pago: true, mercadopago_point: true });
    expect(screen.queryByRole("group", { name: /Desactivado/ })).toBeNull();
  });
});
