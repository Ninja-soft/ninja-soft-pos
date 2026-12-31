// PRD-05 (ADR-289): bloque "Para quién" del asistente de promociones. Con la
// feature elige grupos o segmentos; sin ella se ve deshabilitado con
// "Desactivado, debés hacer upgrade al plan X" y el click abre el upgrade.
// Sólo UI: el servidor gatea con promotions_segments_gate (ADR-286).
import { describe, it, expect, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({}) }));

// El Popover de Radix (tooltip) mide el ancla con ResizeObserver; jsdom no lo trae.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

import { PromoAudienceBlock, audienceProblem } from "@/components/promotions/PromoAudienceBlock";
import { PromoTicketPreview } from "@/components/promotions/PromoTicketPreview";
import { PromoVipChip } from "@/components/pos/PromoVipChip";
import { lockedFeatureText } from "@/components/saas/LockedFeatureHint";
import { emptyPromotion, ticketPreview } from "@/lib/promotions/describe";
import type { Promotion } from "@/lib/promotions/engine";

const GROUPS = [
  { id: "vip", name: "VIP" },
  { id: "may", name: "Mayoristas" },
];

function Harness({
  initial,
  locked = false,
  onUpgrade = () => {},
  onChange,
}: {
  initial?: Partial<Promotion>;
  locked?: boolean;
  onUpgrade?: () => void;
  onChange?: (d: Promotion) => void;
}) {
  const [d, setD] = useState<Promotion>({ ...emptyPromotion(), ...initial });
  return (
    <PromoAudienceBlock
      d={d}
      set={(patch) =>
        setD((x) => {
          const next = { ...x, ...patch };
          onChange?.(next);
          return next;
        })
      }
      groups={GROUPS}
      locked={locked}
      planName="Pro"
      onUpgrade={onUpgrade}
    />
  );
}

describe("Para quién: con la feature", () => {
  it("arranca en Todos y ofrece grupos, nuevos, frecuentes y cumpleañeros", () => {
    render(<Harness />);
    const group = screen.getByRole("radiogroup", { name: "Para quién" });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Todos" })).toHaveAttribute("aria-checked", "true");
    for (const label of ["Grupos", "Nuevos", "Frecuentes", "Cumpleañeros"]) {
      expect(screen.getByRole("radio", { name: label })).toHaveAttribute("aria-checked", "false");
    }
  });

  it("Grupos muestra los grupos de clientes y guarda los elegidos", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "Grupos" }));
    expect(screen.getByRole("radio", { name: "Grupos" })).toHaveAttribute("aria-checked", "true");
    // Sin grupo elegido todavía no se puede guardar.
    expect(audienceProblem(onChange.mock.lastCall![0])).toMatch(/al menos un grupo/);

    fireEvent.click(screen.getByRole("button", { name: "VIP" }));
    const d = onChange.mock.lastCall![0] as Promotion;
    expect(d.customer_group_ids).toEqual(["vip"]);
    expect(d.customer_segments).toBeNull();
    expect(audienceProblem(d)).toBeNull();
    expect(screen.getByRole("button", { name: "VIP" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Sin cliente elegido en la venta, la promo no se aplica.")).toBeInTheDocument();
  });

  it("Frecuentes pide compras y días (3 en 90 por defecto)", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "Frecuentes" }));
    expect(screen.getByLabelText("Compras mínimas")).toHaveValue(3);
    expect(screen.getByLabelText("En los últimos (días)")).toHaveValue(90);
    fireEvent.change(screen.getByLabelText("Compras mínimas"), { target: { value: "5" } });
    const d = onChange.mock.lastCall![0] as Promotion;
    expect(d).toMatchObject({ customer_segments: ["frequent"], frequent_min_purchases: 5, frequent_days: 90 });
    expect(audienceProblem({ ...d, frequent_days: 0 })).toMatch(/días/);
  });

  it("volver a Todos limpia los segmentos", () => {
    const onChange = vi.fn();
    render(<Harness initial={{ customer_group_ids: ["vip"] }} onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "Todos" }));
    expect(onChange.mock.lastCall![0]).toMatchObject({ customer_group_ids: null, customer_segments: null });
  });
});

describe("Para quién: sin la feature (plan sin promociones_segmentos)", () => {
  it("se ve deshabilitado con el texto del upgrade y el click abre el upgrade", () => {
    const onUpgrade = vi.fn();
    const onChange = vi.fn();
    render(<Harness locked onUpgrade={onUpgrade} onChange={onChange} />);
    const lock = screen.getByRole("group", { name: lockedFeatureText("Pro") });
    expect(lock).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("radio", { name: "Grupos" })).toBeDisabled();
    fireEvent.click(lock);
    expect(onUpgrade).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("una promo con segmento avisa que no se aplica con el plan actual", () => {
    render(<Harness locked initial={{ customer_segments: ["birthday"] }} />);
    expect(screen.getByText("Esta promo tiene segmento de cliente y no se aplica con tu plan actual.")).toBeInTheDocument();
  });
});

describe("vista previa y POS", () => {
  it("la vista previa del ticket aclara para quién vale", () => {
    const p: Promotion = { ...emptyPromotion("percent"), name: "VIP 10%", customer_group_ids: ["vip"] };
    const preview = ticketPreview(p, [{ id: "x", name: "Remera", price: 10000 }], { groups: { vip: "VIP" } });
    render(<PromoTicketPreview preview={preview} summary={[]} />);
    expect(screen.getByText("VIP 10%")).toBeInTheDocument();
    expect(screen.getByText(/Sólo para el grupo VIP\. El ejemplo supone un cliente que cumple\./)).toBeInTheDocument();
  });

  it("el chip del POS dice Beneficio VIP", () => {
    render(<PromoVipChip />);
    expect(screen.getByText("Beneficio VIP")).toBeInTheDocument();
  });
});
