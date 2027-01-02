// PLT-02 · H88 (ADR-321): vista previa de la propuesta de diseño de la IA.
// PLT-03 (ADR-322): con onApply suma Aplicar / Descartar.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { InvoiceStyleProposalPreview, applicableStyle } from "@/components/ai/InvoiceStyleProposalPreview";
import { parsePendingInvoiceStyleAction, type PendingInvoiceStyleAction } from "@/lib/invoices/aiProposal";
import { buildInvoiceStyleProposal } from "@/supabase/functions/_shared/invoiceStyle";

const NOW = Date.parse("2027-01-01T12:00:00Z");

function action(ent = { pro: false, unbranded: false }): PendingInvoiceStyleAction {
  const p = buildInvoiceStyleProposal({ model: "moderno", show_logo: false }, {}, "#2563EB", ent);
  const a = parsePendingInvoiceStyleAction({
    kind: "invoice_style",
    proposal_id: "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f",
    patch: p.patch,
    expires_at: new Date(NOW + 10 * 60_000).toISOString(),
    sig: "s".repeat(43),
    preview: { ...p, brand: { accent: "#2563EB", logo_url: null } },
  });
  if (!a) throw new Error("fixture inválido");
  return a;
}

describe("InvoiceStyleProposalPreview", () => {
  it("muestra la hoja, el diff y marca con candado lo que el plan no incluye", () => {
    render(<InvoiceStyleProposalPreview action={action()} now={NOW} />);
    const card = screen.getByRole("region", { name: /propuesta de diseño/i });
    expect(within(card).getByText("Sin aplicar")).toBeInTheDocument();
    const changes = within(card).getByRole("list", { name: /cambios propuestos/i });
    const items = within(changes).getAllByRole("listitem");
    const model = items.find((li) => li.textContent?.includes("Modelo A4"))!;
    expect(model).toHaveAttribute("data-blocked", "true");
    expect(model).toHaveTextContent(/Personalización de comprobantes/);
    const logo = items.find((li) => li.textContent?.includes("Logo"))!;
    expect(logo).not.toHaveAttribute("data-blocked");
    expect(within(card).getByText(/todavía no se cambió nada/i)).toBeInTheDocument();
    // Sin onApply es sólo una vista previa: no hay botones.
    expect(within(card).queryByRole("button")).toBeNull();
  });

  it("la hoja usa lo aplicable con el plan (lo bloqueado vuelve a lo guardado)", () => {
    expect(applicableStyle(action()).a4_model).toBe("clasico");
    expect(applicableStyle(action()).logo_mode).toBe("none");
    expect(applicableStyle(action({ pro: true, unbranded: true })).a4_model).toBe("moderno");
  });

  it("una propuesta vencida se marca como tal", () => {
    render(<InvoiceStyleProposalPreview action={action()} now={NOW + 11 * 60_000} />);
    expect(screen.getByText("Vencida")).toBeInTheDocument();
  });

  it("Aplicar llama a onApply con el patch y queda como aplicada", async () => {
    const a = action();
    const onApply = vi.fn(async () => ({ ok: true }));
    render(<InvoiceStyleProposalPreview action={a} now={NOW} onApply={onApply} />);
    fireEvent.click(screen.getByRole("button", { name: /aplicar/i }));
    await waitFor(() => expect(screen.getByText("Aplicada")).toBeInTheDocument());
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ patch: a.patch, sig: a.sig }));
    expect(screen.queryByRole("button", { name: /aplicar/i })).toBeNull();
  });

  it("si falla, vuelve a dejar Aplicar disponible", async () => {
    const onApply = vi.fn(async () => {
      throw new Error("x");
    });
    render(<InvoiceStyleProposalPreview action={action()} now={NOW} onApply={onApply} />);
    fireEvent.click(screen.getByRole("button", { name: /aplicar/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /aplicar/i })).toBeEnabled());
    expect(screen.getByText("Sin aplicar")).toBeInTheDocument();
  });

  it("Descartar no aplica nada", () => {
    const onApply = vi.fn(async () => ({}));
    const onDiscard = vi.fn();
    render(<InvoiceStyleProposalPreview action={action()} now={NOW} onApply={onApply} onDiscard={onDiscard} />);
    fireEvent.click(screen.getByRole("button", { name: /descartar/i }));
    expect(onApply).not.toHaveBeenCalled();
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Descartada")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("vencida: Aplicar deshabilitado", () => {
    const onApply = vi.fn(async () => ({}));
    render(<InvoiceStyleProposalPreview action={action()} now={NOW + 11 * 60_000} onApply={onApply} />);
    const btn = screen.getByRole("button", { name: /aplicar/i });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(onApply).not.toHaveBeenCalled();
  });
});
