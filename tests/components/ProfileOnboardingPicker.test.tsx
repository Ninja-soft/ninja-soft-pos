// PLT-01 · ADR-309: el paso de onboarding sugiere el perfil propio del rubro
// (heladería, estética, mayorista) y el selector "Cambiar rubro" los lista.
// La vista previa informa la balanza bloqueada sin plan y nunca activa features.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ProfileContext } from "@/lib/profiles/preview";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const mutate = vi.fn();
const state: { industry: string; ctx: ProfileContext } = {
  industry: "heladeria",
  ctx: {
    currentProfile: null,
    currentVertical: "heladeria",
    flags: {},
    posLayout: {},
    categories: [],
    features: {},
  },
};

vi.mock("@/modules/profiles/hooks", () => ({
  useProfileContext: () => ({
    ctx: state.ctx,
    tenant: { tenantId: "t1", industry: state.industry, role: "owner" },
    applied: null,
    isOwner: true,
    isLoading: false,
  }),
  useApplyBusinessProfile: () => ({ mutate, isPending: false }),
  profileErrorMessage: (m: string) => m,
}));

import { ProfileOnboardingPrompt } from "@/components/profiles/ProfileOnboardingPrompt";

function openPicker() {
  render(<ProfileOnboardingPrompt />);
  fireEvent.click(screen.getByRole("button", { name: /Elegir perfil/ }));
}

describe("onboarding: perfil por rubro (PLT-01)", () => {
  beforeEach(() => {
    mutate.mockReset();
  });

  it.each([
    ["heladeria", "Heladería"],
    ["estetica", "Estética / peluquería"],
    ["peluqueria", "Estética / peluquería"],
    ["mayorista", "Mayorista / distribuidora"],
  ])("rubro %s sugiere el perfil %s y lo preselecciona", (industry, label) => {
    state.industry = industry;
    openPicker();
    expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    const radio = screen.getByRole("radio", { name: new RegExp(label.replace("/", "\\/")) });
    expect(radio).toHaveAttribute("aria-checked", "true");
  });

  it("el selector lista los 14 perfiles, con los tres nuevos", () => {
    state.industry = "otro";
    openPicker();
    expect(screen.getAllByRole("radio")).toHaveLength(14);
    for (const l of ["Heladería", "Estética / peluquería", "Mayorista / distribuidora"]) {
      expect(screen.getByRole("radio", { name: new RegExp(l.replace("/", "\\/")) })).toBeInTheDocument();
    }
  });

  it("heladería sin plan: la balanza queda bloqueada y aplicar sólo manda la key", () => {
    state.industry = "heladeria";
    openPicker();
    fireEvent.click(screen.getByRole("button", { name: /Ver qué cambia/ }));
    expect(screen.getByText(/disponible en plan .*No se activa/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Aplicar perfil/ }));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]![0]).toEqual({ key: "heladeria", createCategories: true });
  });
});
