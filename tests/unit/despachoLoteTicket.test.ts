// FIS-019 · ADR-316: n° de despacho del lote impreso por renglón en el ticket,
// el A4 y el ESC/POS.
import { describe, expect, it } from "vitest";
import {
  dispatchDetailLines,
  dispatchLabel,
  dispatchNumbersFor,
  dispatchOfItem,
  type LotDispatchRow,
} from "@/lib/purchases/lotDispatch";
import { invoiceFromTicket } from "@/lib/invoices/fromTicket";
import { saleInputFromTicket, saleTicketLines } from "@/lib/print/documentJobs";
import { sampleTicketData } from "@/lib/tickets/sample";

const P1 = "11111111-1111-1111-1111-111111111111";
const P2 = "22222222-2222-2222-2222-222222222222";
const V1 = "33333333-3333-3333-3333-333333333333";

const rows: LotDispatchRow[] = [
  { product_id: P1, variant_id: null, dispatch_number: "24001ic04000123x" },
  { product_id: P1, variant_id: null, dispatch_number: " 24001IC04000123X " },
  { product_id: P1, variant_id: null, dispatch_number: "24001IC04000456Y" },
  { product_id: P1, variant_id: V1, dispatch_number: "24001IC04000999Z" },
  { product_id: P2, variant_id: null, dispatch_number: null },
  { product_id: P2, variant_id: null, dispatch_number: "   " },
];

describe("despachos por renglón", () => {
  it("toma los del mismo producto y variante, únicos y en mayúsculas", () => {
    expect(dispatchNumbersFor({ product_id: P1 }, rows)).toEqual(["24001IC04000123X", "24001IC04000456Y"]);
    expect(dispatchNumbersFor({ product_id: P1, variant_id: V1 }, rows)).toEqual(["24001IC04000999Z"]);
  });
  it("sin despacho (null o vacío), sin producto o sin lotes: nada", () => {
    expect(dispatchNumbersFor({ product_id: P2 }, rows)).toEqual([]);
    expect(dispatchNumbersFor({ product_id: null }, rows)).toEqual([]);
    expect(dispatchNumbersFor({ product_id: P1 }, undefined)).toEqual([]);
    expect(dispatchOfItem({ product_id: P2 }, rows)).toEqual({});
    expect(dispatchOfItem({ product_id: P1, variant_id: V1 }, rows)).toEqual({ dispatch_numbers: ["24001IC04000999Z"] });
  });
  it("etiqueta en singular y plural", () => {
    expect(dispatchLabel(["A1"])).toBe("Despacho N° A1");
    expect(dispatchLabel(["A1", "b2"])).toBe("Despachos N° A1, B2");
    expect(dispatchLabel([])).toBeNull();
    expect(dispatchLabel(null)).toBeNull();
    expect(dispatchDetailLines({})).toEqual([]);
    expect(dispatchDetailLines({ dispatch_numbers: ["A1"] })).toEqual([{ bullet: false, text: "Despacho N° A1" }]);
  });
});

describe("comprobante (motor ADR-112: ticket y A4)", () => {
  it("el renglón con lote importado lleva la línea de despacho; el resto no", () => {
    const doc = invoiceFromTicket(
      {
        sale: { number: 1, created_at: "2026-10-15T15:00:00Z", subtotal: 30_000, discount_total: 0, total: 30_000, status: "completed" },
        items: [
          { id: "1", product_id: P1, product_name: "Taladro importado", quantity: 1, unit_price: 20_000, subtotal: 20_000, ...dispatchOfItem({ product_id: P1 }, rows) },
          { id: "2", product_id: P2, product_name: "Mecha nacional", quantity: 1, unit_price: 10_000, subtotal: 10_000, ...dispatchOfItem({ product_id: P2 }, rows) },
        ],
        payments: [{ id: "p", method: "cash", amount: 30_000 }],
      } as never,
    );
    expect(doc.lines[0]!.detailLines?.map((l) => l.text)).toEqual(["Despachos N° 24001IC04000123X, 24001IC04000456Y"]);
    expect(doc.lines[1]!.detailLines).toBeUndefined();
  });
  it("va después de la garantía", () => {
    const doc = invoiceFromTicket(
      {
        sale: { number: 1, created_at: "2026-10-15T15:00:00Z", subtotal: 1, discount_total: 0, total: 1, status: "completed" },
        items: [
          { id: "1", product_name: "TV", quantity: 1, unit_price: 1, subtotal: 1, warranty_expires_on: "2029-10-15", dispatch_numbers: ["X9"] },
        ],
        payments: [],
      } as never,
    );
    expect(doc.lines[0]!.detailLines?.map((l) => l.text)).toEqual(["Cubre hasta el 15/10/2029", "Despacho N° X9"]);
  });
});

describe("ticket ESC/POS", () => {
  it("snapshot de los renglones con la línea de despacho", () => {
    const data = sampleTicketData(null);
    data.items = [
      { id: "1", product_name: "Taladro importado", quantity: 1, unit_price: 20_000, subtotal: 20_000, dispatch_numbers: ["24001IC04000123X"] },
      { id: "2", product_name: "Mecha", quantity: 2, unit_price: 5_000, subtotal: 10_000 },
    ];
    const lines = saleTicketLines(saleInputFromTicket(data, "Ferretería"));
    const start = lines.findIndex((l) => l.kind === "pair" && l.left.includes("Taladro"));
    expect(lines.slice(start, start + 4)).toMatchInlineSnapshot(`
      [
        {
          "kind": "pair",
          "left": "1 x Taladro importado",
          "right": "$ 20.000,00",
        },
        {
          "kind": "text",
          "text": "  Despacho N° 24001IC04000123X",
        },
        {
          "kind": "pair",
          "left": "2 x Mecha",
          "right": "$ 10.000,00",
        },
        {
          "kind": "text",
          "text": "  $ 5.000,00 c/u",
        },
      ]
    `);
  });
});
