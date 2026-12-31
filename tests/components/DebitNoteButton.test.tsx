// FIS-012b (ADR-288 · Activación): el botón "Nota de débito" sólo aparece con
// el flag `arca_debit_notes` prendido para el negocio (y no mientras carga).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const useTenantFlag = vi.fn();
vi.mock("@/modules/saas/flags", () => ({ useTenantFlag: (k: string) => useTenantFlag(k) }));

import { DebitNoteButton } from "@/components/arca/DebitNoteButton";

const docs = [{ id: "f1", origin: "sale", status: "aprobado", cbte_tipo: 6, cbte_letter: "B" }];

beforeEach(() => useTenantFlag.mockReset());

describe("DebitNoteButton", () => {
  it("flag apagado: no se muestra", () => {
    useTenantFlag.mockReturnValue(false);
    render(<DebitNoteButton allowed docs={docs} saleStatus="completed" onOpen={() => undefined} />);
    expect(useTenantFlag).toHaveBeenCalledWith("arca_debit_notes");
    expect(screen.queryByRole("button", { name: /Nota de débito/ })).toBeNull();
  });

  it("flag cargando: no se muestra", () => {
    useTenantFlag.mockReturnValue(undefined);
    render(<DebitNoteButton allowed docs={docs} saleStatus="completed" onOpen={() => undefined} />);
    expect(screen.queryByRole("button", { name: /Nota de débito/ })).toBeNull();
  });

  it("flag prendido: se muestra y abre con la factura aprobada", () => {
    useTenantFlag.mockReturnValue(true);
    const onOpen = vi.fn();
    render(<DebitNoteButton allowed docs={docs} saleStatus="completed" onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: /Nota de débito/ }));
    expect(onOpen).toHaveBeenCalledWith(docs[0]);
  });

  it("flag prendido pero sin permiso o sin factura aprobada: no se muestra", () => {
    useTenantFlag.mockReturnValue(true);
    const { rerender } = render(<DebitNoteButton allowed={false} docs={docs} saleStatus="completed" onOpen={() => undefined} />);
    expect(screen.queryByRole("button", { name: /Nota de débito/ })).toBeNull();
    rerender(<DebitNoteButton allowed docs={[{ ...docs[0]!, status: "pendiente" }]} saleStatus="completed" onOpen={() => undefined} />);
    expect(screen.queryByRole("button", { name: /Nota de débito/ })).toBeNull();
  });
});

describe("resolveTenantFlag (mismo orden que la base)", () => {
  it("override del negocio → default del catálogo → apagado", async () => {
    const real = await vi.importActual<typeof import("@/modules/saas/flags")>("@/modules/saas/flags");
    expect(real.resolveTenantFlag(false, true)).toBe(true);
    expect(real.resolveTenantFlag(true, false)).toBe(false);
    expect(real.resolveTenantFlag(true, null)).toBe(true);
    expect(real.resolveTenantFlag(null, undefined)).toBe(false);
  });
});
