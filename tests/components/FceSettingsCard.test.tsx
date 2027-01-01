// FIS-015 (ADR-307): la tarjeta FCE de los ajustes y la marca del cliente sólo
// aparecen con el flag `arca_fce` prendido para el negocio (y no mientras carga).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const useTenantFlag = vi.fn();
vi.mock("@/modules/saas/flags", () => ({ useTenantFlag: (k: string) => useTenantFlag(k) }));
const fceState = vi.fn();
const mutate = { mutateAsync: vi.fn(), isPending: false };
vi.mock("@/modules/arca/hooks", () => ({
  useFceState: () => fceState(),
  useFceMutations: () => ({ save: mutate, setCustomer: mutate }),
}));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { FceSettingsCard } from "@/components/arca/FceSettingsCard";
import { FceObligadoToggle } from "@/components/customers/FceObligadoToggle";

beforeEach(() => {
  useTenantFlag.mockReset();
  fceState.mockReset();
  fceState.mockReturnValue({
    data: { flag: true, enabled: false, cbu: null, alias: null, transfer: "SCA", payment_days: 30, min_amount: 0 },
  });
});

describe("FceSettingsCard", () => {
  it("flag apagado o cargando: no se muestra", () => {
    for (const v of [false, undefined]) {
      useTenantFlag.mockReturnValue(v);
      const { unmount } = render(<FceSettingsCard canWrite />);
      expect(useTenantFlag).toHaveBeenCalledWith("arca_fce");
      expect(screen.queryByText(/Factura de Crédito Electrónica MiPyMEs/)).toBeNull();
      unmount();
    }
  });

  it("flag prendido: se muestra con el CBU y el mínimo", () => {
    useTenantFlag.mockReturnValue(true);
    render(<FceSettingsCard canWrite />);
    expect(screen.getByText(/Factura de Crédito Electrónica MiPyMEs \(FCE\)/)).toBeTruthy();
    expect(screen.getByLabelText("CBU del negocio")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Guardar FCE/ })).toBeTruthy();
  });
});

describe("FceObligadoToggle", () => {
  it("flag apagado: no se muestra; prendido: sí", () => {
    useTenantFlag.mockReturnValue(false);
    const { unmount } = render(<FceObligadoToggle customerId="c1" initial={false} />);
    expect(screen.queryByRole("switch")).toBeNull();
    unmount();
    useTenantFlag.mockReturnValue(true);
    render(<FceObligadoToggle customerId="c1" initial />);
    expect(screen.getByRole("switch", { name: /Obligado a recibir FCE/ }).getAttribute("aria-checked")).toBe("true");
  });
});
