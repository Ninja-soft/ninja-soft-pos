// PAY-18 · Selector del medio de respaldo (Configuración → Medios de pago) y
// sección "Respaldo sugerido" de la hoja de cobro.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

import { FallbackMethodPicker } from "@/components/dashboard-team/payments/FallbackMethodPicker";
import { TenderPicker } from "@/components/pos/checkout/TenderPicker";
import { TENDER_BY_ID, checkoutSections, resolveTenders } from "@/lib/pos/tenders";

const OPTIONS = [TENDER_BY_ID["cash"]!, TENDER_BY_ID["modo:qr"]!];

beforeEach(() => toast.mockReset());

describe("FallbackMethodPicker", () => {
  it("elige un respaldo y lo guarda", async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<FallbackMethodPicker brandName="Mercado Pago" value={null} options={OPTIONS} onChange={onChange} />);

    const combo = screen.getByRole("combobox", { name: "Medio de respaldo" });
    expect(combo.textContent).toContain("Sin respaldo");
    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole("option", { name: "MODO QR" }));

    await waitFor(() => expect(onChange).toHaveBeenCalledWith("modo:qr"));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Medio de respaldo guardado" })),
    );
  });

  it("quitar el respaldo guarda null", async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<FallbackMethodPicker brandName="Mercado Pago" value="cash" options={OPTIONS} onChange={onChange} />);

    fireEvent.click(screen.getByRole("combobox", { name: "Medio de respaldo" }));
    fireEvent.click(await screen.findByRole("option", { name: "Sin respaldo" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(null));
  });

  it("un respaldo apagado o sin plan no se ofrece y avisa", () => {
    render(<FallbackMethodPicker brandName="Mercado Pago" value="nave:qr" options={OPTIONS} onChange={vi.fn()} />);
    expect(screen.getByRole("combobox", { name: "Medio de respaldo" }).textContent).toContain("Sin respaldo");
    expect(screen.getByRole("status").textContent).toMatch(/ya no está habilitado/);
  });

  it("si falla el guardado, avisa el error", async () => {
    const onChange = vi.fn().mockRejectedValue(new Error("boom"));
    render(<FallbackMethodPicker brandName="Mercado Pago" value={null} options={OPTIONS} onChange={onChange} />);
    fireEvent.click(screen.getByRole("combobox", { name: "Medio de respaldo" }));
    fireEvent.click(await screen.findByRole("option", { name: "Efectivo" }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "No se pudo guardar el respaldo" })),
    );
  });
});

describe("TenderPicker · respaldo sugerido", () => {
  const tenders = resolveTenders({
    providers: [
      { provider_key: "cash", enabled: true, connected: false },
      { provider_key: "transfer", enabled: true, connected: false },
      { provider_key: "mercadopago", enabled: true, connected: true, fallback: "modo:qr" },
      { provider_key: "modo", enabled: true, connected: true },
    ],
    features: { mercado_pago: true, modo: true },
    hasCustomer: false,
    storeCreditBalance: 0,
  });

  it("muestra el respaldo primero y el cajero lo elige (no se cobra solo)", () => {
    const onPick = vi.fn();
    const suggested = tenders.find((t) => t.id === "mercadopago:qr")?.fallbackTenderId;
    expect(suggested).toBe("modo:qr");
    render(
      <TenderPicker sections={checkoutSections(tenders, {}, { suggested })} activeId={null} onPick={onPick} />,
    );

    const regions = screen.getAllByRole("region");
    expect(regions[0]?.getAttribute("aria-label")).toBe("Respaldo sugerido");
    expect(screen.getByText("Otros medios")).toBeTruthy();
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.click(within(regions[0]!).getByRole("button"));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "modo:qr" }));
  });

  it("sin sugerencia no aparece la sección", () => {
    render(<TenderPicker sections={checkoutSections(tenders)} activeId={null} onPick={vi.fn()} />);
    expect(screen.queryByRole("region", { name: "Respaldo sugerido" })).toBeNull();
  });
});
