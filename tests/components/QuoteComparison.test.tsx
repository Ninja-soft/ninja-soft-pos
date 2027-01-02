// LOG-03 (ADR-320): la pantalla Envíos compara las tarifas del agregador
// (Envíopack, un renglón por correo) junto a Andreani, de la más barata a la
// más cara, y al elegir una devuelve esa cotización.
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { QuoteComparison, sortQuotes } from "@/components/shipping/QuoteComparison";
import type { QuoteChoice } from "@/lib/shipping/form";

const NAMES: Record<string, string> = { andreani: "Andreani", enviopack: "Envíopack" };
const providerName = (k: string) => NAMES[k] ?? k;

// Llegan mezcladas a propósito (Andreani primero aunque es la más cara).
const QUOTES: QuoteChoice[] = [
  { provider_key: "andreani", service_type: "door", service_code: "400006709", service_name: "Estándar a domicilio", cost: 5200, eta_days: { min: 2, max: 4 } },
  { provider_key: "enviopack", service_type: "door", service_code: "urbano:D:N:D", service_name: "Urbano Estándar a domicilio", cost: 4739, eta_days: { min: 3, max: 3 } },
  { provider_key: "enviopack", service_type: "branch", service_code: "oca:S:N:D", service_name: "OCA Estándar a sucursal", cost: 4485, eta_days: { min: 3, max: 3 } },
];

describe("QuoteComparison (multi-carrier)", () => {
  it("muestra 3 tarifas de Andreani y Envíopack ordenadas de menor a mayor", () => {
    render(<QuoteComparison quotes={QUOTES} choice={null} onPick={() => {}} providerName={providerName} />);
    const items = screen.getAllByTestId("quote-option");
    expect(items).toHaveLength(3);
    const text = items.map((li) => li.textContent ?? "");
    expect(text[0]).toMatch(/Envíopack · OCA Estándar a sucursal/);
    expect(text[1]).toMatch(/Envíopack · Urbano Estándar a domicilio/);
    expect(text[2]).toMatch(/Andreani · Estándar a domicilio/);
    expect(text[0]).toMatch(/Retira en sucursal/);
    expect(text[0]).toMatch(/3 días hábiles/);
    expect(text[2]).toMatch(/2 a 4 días hábiles/);
  });

  it("elegir una tarifa la marca y devuelve la cotización", () => {
    const onPick = vi.fn();
    const { rerender } = render(<QuoteComparison quotes={QUOTES} choice={null} onPick={onPick} providerName={providerName} />);
    const urbano = screen.getAllByTestId("quote-option")[1]!;
    fireEvent.click(within(urbano).getByRole("button"));
    expect(onPick).toHaveBeenCalledWith(QUOTES[1]);
    rerender(<QuoteComparison quotes={QUOTES} choice={QUOTES[1]!} onPick={onPick} providerName={providerName} />);
    expect(within(screen.getAllByTestId("quote-option")[1]!).getByRole("button").getAttribute("aria-pressed")).toBe("true");
    expect(within(screen.getAllByTestId("quote-option")[0]!).getByRole("button").getAttribute("aria-pressed")).toBe("false");
  });

  it("el orden es estable ante empates y no muta la lista", () => {
    const tie = [
      { cost: 10, id: "a" },
      { cost: 5, id: "b" },
      { cost: 10, id: "c" },
    ];
    expect(sortQuotes(tie).map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(tie.map((x) => x.id)).toEqual(["a", "b", "c"]);
  });
});
