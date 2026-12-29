// lib/purchases/packs.ts
//
// PLT-61 (F24 · H163, ADR-177): comprar por bulto (caja, pack) con la unidad
// de venta del artículo (product_sale_units). PURO, espejo de
// purchase_order_save / purchase_receive / supplier_invoice_save_full
// (migración 20270207300000_plt61_equivalencia_bulto):
//   • en un renglón con bulto, la cantidad son bultos (enteros) y el costo es
//     el del bulto;
//   • el stock suma bultos × unidades del bulto;
//   • el costo por unidad es el del bulto dividido las unidades (4 decimales);
//   • el neto del renglón es bultos × costo del bulto (2 decimales).
// El pesable no se combina con el bulto (regla de H163).

import { round } from "./costs";

/** Lo mínimo de una unidad de venta para comprar con ella. */
export interface PurchasePack {
  id: string;
  label: string;
  units: number;
}

/** "Caja x 12" (igual que sale_unit_label en la base). */
export function packLabel(p: Pick<PurchasePack, "label" | "units">): string {
  return `${(p.label || "Bulto").trim()} x ${p.units}`.slice(0, 40);
}

/** ¿Se puede comprar este artículo por bulto? (no pesable, sin variantes, series ni servicio). */
export function canBuyByPack(p: {
  unit?: string | null;
  has_variants?: boolean | null;
  is_serialized?: boolean | null;
  is_service?: boolean | null;
}): boolean {
  return (p.unit ?? "un") !== "kg" && !p.has_variants && !p.is_serialized && !p.is_service;
}

/** Cantidad válida de bultos: entera y mayor a cero. */
export function validPackQty(packs: number): boolean {
  return Number.isInteger(packs) && packs > 0;
}

/** Unidades del artículo que entran al stock. */
export function packToUnits(packs: number, units: number): number {
  return round(packs * units, 3);
}

/** Costo por unidad del artículo (4 decimales, como unit_cost). */
export function packUnitCost(packCost: number, units: number): number {
  return units > 0 ? round(packCost / units, 4) : 0;
}

/** Cantidad y costo en unidades del artículo de un renglón (con o sin bulto). */
export function lineInUnits(l: { qty: number; unit_cost: number; pack?: Pick<PurchasePack, "units"> | null }): {
  qty: number;
  unit_cost: number;
} {
  if (!l.pack) return { qty: l.qty, unit_cost: l.unit_cost };
  return { qty: packToUnits(l.qty, l.pack.units), unit_cost: packUnitCost(l.unit_cost, l.pack.units) };
}

/** Texto de la cantidad de un renglón guardado: "2 Caja x 12 (24 u)" o "24". */
export function packQtyText(
  row: { sale_unit_label?: string | null; sale_unit_qty?: number | null; qty: number },
  fmt: (n: number) => string = (n) => String(n),
): string {
  if (row.sale_unit_label && row.sale_unit_qty != null) {
    return `${fmt(Number(row.sale_unit_qty))} ${row.sale_unit_label} (${fmt(Number(row.qty))} u)`;
  }
  return fmt(Number(row.qty));
}
