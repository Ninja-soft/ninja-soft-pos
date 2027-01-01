// PLT-02 · H88 (ADR-321): vista previa de la propuesta de diseño de la IA.
// Sólo muestra: no hay botón de aplicar (eso es PLT-03).
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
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
    // Es sólo una vista previa: no hay botones de aplicar.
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
});
