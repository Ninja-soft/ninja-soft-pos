// FIS-012 (ADR-288): modal "Nota de débito" del detalle de la venta. Arma el
// pedido (importe, motivo con el tipo, clave de idempotencia) y explica; la
// base valida todo.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const enqueueDebitNote = vi.fn();
vi.mock("@/modules/arca/hooks", () => ({
  useArcaMutations: () => ({ enqueueDebitNote: { mutateAsync: enqueueDebitNote, isPending: false } }),
}));

import { DebitNoteModal, type DebitNoteTarget } from "@/components/arca/DebitNoteModal";

const target: DebitNoteTarget = {
  sale: { id: "s1", number: "0001-00000042", total: 12100 },
  invoice: { id: "f1", cbte_tipo: 6, cbte_letter: "B", label: "Factura B 00003-00000021" },
};

beforeEach(() => {
  toast.mockReset();
  enqueueDebitNote.mockReset();
});

describe("DebitNoteModal", () => {
  it("muestra el tipo de la ND con la letra de la factura", () => {
    render(<DebitNoteModal target={target} onOpenChange={() => undefined} />);
    expect(screen.getByText(/Nota de débito B sobre la Factura B 00003-00000021/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Emitir nota de débito/ })).toBeDisabled();
  });

  it("interés con motivo: manda importe, motivo con el tipo y una clave; cierra con aviso", async () => {
    enqueueDebitNote.mockResolvedValue({ ok: true, duplicate: false, id: "nd1", status: "pendiente", cbte_tipo: 7, letter: "B", amount: 500 });
    const onOpenChange = vi.fn();
    render(<DebitNoteModal target={target} onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "Interés" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "500" } });
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "pago fuera de término" } });
    fireEvent.click(screen.getByRole("button", { name: /Emitir nota de débito/ }));
    await waitFor(() => expect(enqueueDebitNote).toHaveBeenCalledTimes(1));
    const arg = enqueueDebitNote.mock.calls[0]![0] as { saleId: string; amount: number; reason: string; idempotencyKey: string };
    expect(arg).toMatchObject({ saleId: "s1", amount: 500, reason: "Interés: pago fuera de término" });
    expect(arg.idempotencyKey.length).toBeGreaterThan(8);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success", title: expect.stringContaining("Nota de débito B") }));
  });

  it("error de la base: mensaje en castellano y no cierra", async () => {
    enqueueDebitNote.mockRejectedValue(new Error("invoice_not_approved"));
    const onOpenChange = vi.fn();
    render(<DebitNoteModal target={target} onOpenChange={onOpenChange} />);
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "recargo tarjeta" } });
    fireEvent.click(screen.getByRole("button", { name: /Emitir nota de débito/ }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", description: "La nota de débito se hace sobre una factura aprobada por ARCA." }),
      ),
    );
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
