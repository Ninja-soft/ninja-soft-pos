// PRD-15 (ADR-312): depósito por defecto según el motivo de devolución.
// Espejo puro de la resolución de return_sale_v2, opciones del selector,
// columnas de la plantilla de import_return_reasons y mensajes.
import { describe, expect, it } from "vitest";
import {
  reasonStockSummary,
  reasonWarehouseOptions,
  resolveReturnWarehouse,
  type ReasonWarehouse,
} from "@/lib/sales/returnReasonWarehouse";
import { returnReasonImportDefinition } from "@/modules/imports/entities";
import { importErrorMessage } from "@/lib/import/messages";

const w = (id: string, store_id: string, kind: ReasonWarehouse["kind"], name = id, sort = 0): ReasonWarehouse => ({
  id,
  store_id,
  kind,
  name,
  sort,
});

describe("resolveReturnWarehouse (espejo de return_sale_v2)", () => {
  const devA = w("devA", "A", "devolucion");
  const devB = w("devB", "B", "devolucion");
  const base = { depositos: true, storeId: "A", lineWarehouse: null, reasonWarehouse: null, storeWarehouses: [devA] };

  it("motivo sin depósito: como hoy (regresión)", () => {
    expect(resolveReturnWarehouse(base)).toEqual({ warehouseId: null, source: null });
  });

  it("el depósito del motivo de la misma sucursal", () => {
    expect(resolveReturnWarehouse({ ...base, reasonWarehouse: devA })).toEqual({ warehouseId: "devA", source: "reason" });
  });

  it("la línea pisa al motivo, y tiene que ser de la sucursal", () => {
    const res = w("resA", "A", "reserva");
    expect(resolveReturnWarehouse({ ...base, reasonWarehouse: devA, lineWarehouse: res })).toEqual({
      warehouseId: "resA",
      source: "line",
    });
    expect(resolveReturnWarehouse({ ...base, lineWarehouse: devB }).error).toBe("warehouse_store_mismatch");
  });

  it("sin la feature: el del motivo se ignora y el de la línea se rechaza", () => {
    expect(resolveReturnWarehouse({ ...base, depositos: false, reasonWarehouse: devA })).toEqual({
      warehouseId: null,
      source: null,
    });
    expect(resolveReturnWarehouse({ ...base, depositos: false, lineWarehouse: devA }).error).toBe(
      "feature_not_in_plan: depositos",
    );
  });

  it("motivo con depósito de otra sucursal: el del mismo tipo si hay uno solo", () => {
    expect(resolveReturnWarehouse({ ...base, reasonWarehouse: devB })).toEqual({ warehouseId: "devA", source: "reason" });
    const two = [devA, w("devA2", "A", "devolucion")];
    expect(resolveReturnWarehouse({ ...base, reasonWarehouse: devB, storeWarehouses: two }).warehouseId).toBeNull();
    expect(resolveReturnWarehouse({ ...base, reasonWarehouse: w("mermaB", "B", "merma") }).warehouseId).toBeNull();
  });

  it("el salón de otra sucursal: el salón de ésta", () => {
    const salA = w("salA", "A", "principal");
    expect(
      resolveReturnWarehouse({ ...base, reasonWarehouse: w("salB", "B", "principal"), storeWarehouses: [salA] }).warehouseId,
    ).toBe("salA");
  });
});

describe("reasonWarehouseOptions", () => {
  it("devoluciones y merma primero; la sucursal sólo con más de una", () => {
    const one = reasonWarehouseOptions(
      [w("r", "A", "reserva", "Reserva"), w("m", "A", "merma", "Rotos"), w("d", "A", "devolucion", "Devoluciones")],
      [{ id: "A", name: "Centro" }],
    );
    expect(one.map((o) => o.label)).toEqual(["Devoluciones", "Rotos (Merma)", "Reserva"]);
    const many = reasonWarehouseOptions(
      [w("d2", "B", "devolucion", "Devoluciones"), w("d1", "A", "devolucion", "Devoluciones")],
      [
        { id: "A", name: "Centro" },
        { id: "B", name: "Norte" },
      ],
    );
    expect(many).toEqual([
      { value: "d1", label: "Devoluciones · Centro" },
      { value: "d2", label: "Devoluciones · Norte" },
    ]);
  });

  it("resumen del stock del motivo", () => {
    expect(reasonStockSummary("No reingresa", null)).toBe("No reingresa");
    expect(reasonStockSummary("No reingresa", "Devoluciones")).toBe("Reingresa a la sucursal y queda en Devoluciones.");
  });
});

describe("plantilla de import_return_reasons", () => {
  it("suma Depósito y Sucursal del depósito", () => {
    const fields = returnReasonImportDefinition.fields({});
    const keys = fields.map((f) => f.key);
    expect(keys).toContain("warehouse");
    expect(keys).toContain("warehouse_store");
    expect(fields.find((f) => f.key === "warehouse")!.header).toBe("Depósito");
    expect(returnReasonImportDefinition.example({})[0]).toMatchObject({ warehouse: "Devoluciones" });
  });

  it("traduce los errores del depósito", () => {
    expect(importErrorMessage("import_warehouse_not_found")).toMatch(/depósito/);
    expect(importErrorMessage("return_reason_warehouse_archived")).toBe("Ese depósito está archivado.");
    expect(importErrorMessage("feature_not_in_plan: depositos")).toBe("Tu plan no incluye los depósitos internos.");
  });
});
