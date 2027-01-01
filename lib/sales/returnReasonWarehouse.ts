// PRD-15 (ADR-312): depósito por defecto de un motivo de devolución.
//
// El motivo es del negocio y el depósito es de una sucursal. return_sale_v2
// resuelve el depósito de cada línea así (espejo puro en resolveReturnWarehouse):
//   1. el elegido en la línea (tiene que ser de la sucursal de la devolución);
//   2. el del motivo, si es de esa sucursal; si es de otra, el del mismo tipo en
//      ésta cuando hay uno solo (el salón de ésta si era un salón);
//   3. si no, como siempre: el destino de stock del motivo decide.
// Sin la feature `depositos` el del motivo se ignora.

import { WAREHOUSE_KIND_LABEL, type Warehouse, type WarehouseKind } from "@/lib/stock/warehouses";

export type ReasonWarehouse = Pick<Warehouse, "id" | "store_id" | "name" | "kind" | "sort">;

export interface ReasonWarehouseOption {
  value: string;
  label: string;
}

// Primero los depósitos pensados para devoluciones, después merma, el salón y el resto.
const KIND_ORDER: WarehouseKind[] = ["devolucion", "merma", "principal", "reserva", "otro"];

/** Opciones del selector: "Nombre (Tipo)" y la sucursal cuando el negocio tiene más de una. */
export function reasonWarehouseOptions(
  warehouses: ReasonWarehouse[],
  stores: { id: string; name: string }[],
): ReasonWarehouseOption[] {
  const storeName = new Map(stores.map((s) => [s.id, s.name]));
  const multiStore = new Set(warehouses.map((w) => w.store_id)).size > 1 || stores.length > 1;
  return [...warehouses]
    .sort(
      (a, b) =>
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
        (storeName.get(a.store_id) ?? "").localeCompare(storeName.get(b.store_id) ?? "") ||
        a.sort - b.sort ||
        a.name.localeCompare(b.name),
    )
    .map((w) => {
      const kind = w.kind === "principal" || w.name === WAREHOUSE_KIND_LABEL[w.kind] ? "" : ` (${WAREHOUSE_KIND_LABEL[w.kind]})`;
      const store = multiStore ? ` · ${storeName.get(w.store_id) ?? "Sucursal"}` : "";
      return { value: w.id, label: `${w.name}${kind}${store}` };
    });
}

/** Qué pasa con el stock al devolver con este motivo (texto para el dueño). */
export function reasonStockSummary(destinationHint: string, warehouseLabel: string | null): string {
  if (warehouseLabel) return `Reingresa a la sucursal y queda en ${warehouseLabel}.`;
  return destinationHint;
}

/** Espejo de return_sale_v2 (PRD-15): depósito efectivo de una línea, o null = como siempre. */
export function resolveReturnWarehouse(input: {
  depositos: boolean;
  storeId: string;
  lineWarehouse: ReasonWarehouse | null;
  reasonWarehouse: ReasonWarehouse | null;
  /** Depósitos activos de la sucursal de la devolución. */
  storeWarehouses: ReasonWarehouse[];
}): { warehouseId: string | null; source: "line" | "reason" | null; error?: string } {
  const { depositos, storeId, lineWarehouse, reasonWarehouse, storeWarehouses } = input;
  if (lineWarehouse) {
    if (!depositos) return { warehouseId: null, source: null, error: "feature_not_in_plan: depositos" };
    if (lineWarehouse.store_id !== storeId) return { warehouseId: null, source: null, error: "warehouse_store_mismatch" };
    return { warehouseId: lineWarehouse.id, source: "line" };
  }
  if (!depositos || !reasonWarehouse) return { warehouseId: null, source: null };
  if (reasonWarehouse.store_id === storeId) return { warehouseId: reasonWarehouse.id, source: "reason" };
  const same = storeWarehouses.filter((w) => w.store_id === storeId && w.kind === reasonWarehouse.kind);
  // El salón de otra sucursal: el de ésta (el servidor lo crea si falta).
  if (reasonWarehouse.kind === "principal") return { warehouseId: same[0]?.id ?? "principal", source: "reason" };
  return same.length === 1 ? { warehouseId: same[0]!.id, source: "reason" } : { warehouseId: null, source: null };
}
