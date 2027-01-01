// FIS-019 · ADR-316: el comprobante dibujado (ticket de rollo y A4) muestra
// "Despacho N° …" debajo del renglón cuyo lote tiene despacho.
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { InvoiceDocument } from "@/components/invoices/InvoiceDocument";
import { TICKET_MODELS, A4_MODELS } from "@/lib/invoices/models";
import { resolveInvoiceStyle } from "@/lib/invoices/style";
import { invoiceFromTicket } from "@/lib/invoices/fromTicket";
import { dispatchOfItem } from "@/lib/purchases/lotDispatch";

const P1 = "11111111-1111-1111-1111-111111111111";
const FULL = { pro: true, unbranded: true };

const doc = invoiceFromTicket(
  {
    sale: { number: 7, created_at: "2026-10-15T15:00:00Z", subtotal: 30_000, discount_total: 0, total: 30_000, status: "completed" },
    items: [
      {
        id: "1",
        product_id: P1,
        product_name: "Taladro importado",
        quantity: 1,
        unit_price: 20_000,
        subtotal: 20_000,
        ...dispatchOfItem({ product_id: P1 }, [{ product_id: P1, variant_id: null, dispatch_number: "24001IC04000123X" }]),
      },
      { id: "2", product_name: "Mecha nacional", quantity: 1, unit_price: 10_000, subtotal: 10_000 },
    ],
    payments: [{ id: "p", method: "cash", amount: 30_000 }],
  } as never,
);

describe("despacho en el comprobante dibujado", () => {
  for (const m of TICKET_MODELS) {
    it(`ticket ${m.name}`, () => {
      const style = resolveInvoiceStyle({ ticket_model: m.key }, null, FULL);
      const { container } = render(<InvoiceDocument doc={doc} style={style} format="80" />);
      const text = container.textContent ?? "";
      expect(text).toContain("Despacho N° 24001IC04000123X");
      expect(text.match(/Despacho N°/g)).toHaveLength(1);
    });
  }
  for (const m of A4_MODELS) {
    it(`A4 ${m.name}`, () => {
      const style = resolveInvoiceStyle({ a4_model: m.key }, null, FULL);
      const { container } = render(<InvoiceDocument doc={doc} style={style} format="a4" />);
      expect(container.textContent ?? "").toContain("Despacho N° 24001IC04000123X");
    });
  }
});
