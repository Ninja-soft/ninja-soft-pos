// PRD-19 · ADR-314: paso opcional "Roles" del wizard por rubro. El preset
// sugiere, el dueño confirma; sin roles_permisos o sin ser dueño no se crea nada.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mutateAsync = vi.fn();
const mine: { data: { base: string; feature: boolean } | undefined; isLoading: boolean } = {
  data: { base: "owner", feature: true },
  isLoading: false,
};

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/modules/permissions/hooks", () => ({ useMyCapabilities: () => mine }));
vi.mock("@/modules/onboarding/hooks", () => ({
  useApplyPresetRoles: () => ({ mutateAsync, isPending: false }),
}));

import { PresetRolesStep } from "@/components/onboarding/PresetRolesStep";

describe("PresetRolesStep (PRD-19)", () => {
  beforeEach(() => {
    mutateAsync.mockReset();
    mine.data = { base: "owner", feature: true };
  });

  it("no muestra nada si el rubro no sugiere roles", () => {
    const { container } = render(<PresetRolesStep preset="heladeria" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("el dueño con la feature confirma y crea sólo los elegidos", async () => {
    mutateAsync.mockResolvedValue({
      available: true,
      created: [{ key: "cocina", name: "Cocina", id: "r1" }],
      existing: [],
      skipped_limit: [],
    });
    render(<PresetRolesStep preset="restaurante" />);
    const mozo = screen.getByRole("checkbox", { name: "Mozo" });
    expect(mozo).toBeChecked();
    fireEvent.click(mozo);
    fireEvent.click(screen.getByRole("button", { name: /Crear roles/ }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ preset: "restaurante", roles: ["cocina"] }));
    expect(await screen.findByText(/Creamos:/)).toBeInTheDocument();
    expect(screen.getByText("Cocina")).toBeInTheDocument();
  });

  it("el rol de sistema (Cajero) aparece como ya incluido y no se manda", async () => {
    mutateAsync.mockResolvedValue({ available: true, created: [], existing: [{ key: "repositor", name: "Repositor", kind: "custom" }], skipped_limit: [] });
    render(<PresetRolesStep preset="retail" />);
    expect(screen.getByText("Ya incluido")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Cajero" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Crear roles/ }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ preset: "retail", roles: ["repositor"] }));
    expect(await screen.findByText(/no los tocamos/)).toBeInTheDocument();
  });

  it("sin roles_permisos informa y no ofrece crear", () => {
    mine.data = { base: "owner", feature: false };
    render(<PresetRolesStep preset="peluqueria" />);
    expect(screen.getByText(/Tu plan usa los roles de sistema/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Crear roles/ })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Profesional" })).toBeDisabled();
  });

  it("un encargado no puede crear roles", () => {
    mine.data = { base: "manager", feature: true };
    render(<PresetRolesStep preset="peluqueria" />);
    expect(screen.getByText(/Los roles los crea el dueño/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Crear roles/ })).toBeNull();
  });

  it("'Ahora no' cierra el paso", () => {
    const { container } = render(<PresetRolesStep preset="peluqueria" />);
    fireEvent.click(screen.getByRole("button", { name: "Ahora no" }));
    expect(container).toBeEmptyDOMElement();
  });
});
