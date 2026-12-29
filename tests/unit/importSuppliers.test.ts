import { describe, it, expect } from "vitest";
import { parseImportGrid } from "@/lib/utils/xlsxImport";
import { buildPayloads, templateSheets } from "@/lib/import/engine";
import { importErrorMessage } from "@/lib/import/messages";
import { IMPORT_DEFINITIONS } from "@/modules/imports/registry";
import { parseSupplierIva, supplierImportDefinition as def, type SupplierImportRow } from "@/modules/imports/suppliers";

// PLT-52 · H174: importación de proveedores por XLSX con cruce por CUIT.

const HEADER = ["Razón social", "CUIT", "Condición IVA", "Email", "Teléfono", "Dirección", "Plazo de pago (días)"];

function parse(rows: string[][]) {
  return parseImportGrid<SupplierImportRow>([HEADER, ...rows], def.fields({}), {
    dedupeKey: def.dedupeKey,
    schema: def.schema?.({}),
  });
}

describe("importación de proveedores", () => {
  it("está registrada, exige compras y llama a import_suppliers", () => {
    expect(IMPORT_DEFINITIONS.map((d) => d.entity)).toContain("suppliers");
    expect(def.feature).toBe("compras");
    expect(def.rpc).toBe("import_suppliers");
  });

  it("normaliza la CUIT a 11 dígitos y mapea la condición de IVA", () => {
    const res = parse([["Distribuidora SRL", "30-71234567-1", "Monotributista", "a@b.com", "341", "Calle 1", "30"]]);
    expect(res.fatalError).toBeNull();
    const [row] = res.rows;
    expect(row!.errors).toEqual([]);
    expect(row!.data).toMatchObject({ cuit: "30712345671", iva_condition: "monotributo", payment_terms_days: 30 });
    expect(buildPayloads(def, res.rows)[0]).toMatchObject({ _row: 2, cuit: "30712345671" });
  });

  it("una CUIT inválida (largo o dígito verificador) es error de la fila", () => {
    const res = parse([
      ["Uno", "30-71234567-2", "", "", "", "", ""],
      ["Dos", "2012345", "", "", "", "", ""],
      ["Tres", "20-12345678-6", "", "", "", "", ""],
    ]);
    expect(res.rows[0]!.errors.join(" ")).toMatch(/CUIT inválida/);
    expect(res.rows[1]!.errors.join(" ")).toMatch(/CUIT inválida/);
    expect(res.rows[2]!.errors).toEqual([]);
    expect(buildPayloads(def, res.rows)).toHaveLength(1);
  });

  it("marca la CUIT repetida en el archivo (con o sin guiones)", () => {
    const res = parse([
      ["Uno", "20-12345678-6", "", "", "", "", ""],
      ["Uno bis", "20123456786", "", "", "", "", ""],
    ]);
    expect(res.rows[0]!.errors).toEqual([]);
    expect(res.rows[1]!.errors.length).toBeGreaterThan(0);
  });

  it("pide razón social o CUIT, valida email, IVA y plazo", () => {
    const res = parse([
      ["", "", "", "x@y.com", "", "", ""],
      ["Prov", "", "Cualquiera", "", "", "", ""],
      ["Prov 2", "", "", "no-es-mail", "", "", ""],
      ["Prov 3", "", "", "", "", "", "400"],
      ["Prov 4", "", "", "", "", "", "1.5"],
    ]);
    expect(res.rows[0]!.errors.join(" ")).toMatch(/razón social o la CUIT/);
    expect(res.rows[1]!.errors.join(" ")).toMatch(/IVA no reconocida/);
    expect(res.rows[2]!.errors.join(" ")).toMatch(/Email inválido/);
    expect(res.rows[3]!.errors.join(" ")).toMatch(/plazo de pago/);
    expect(res.rows[4]!.errors.join(" ")).toMatch(/plazo de pago/);
  });

  it("reconoce alias de condición de IVA", () => {
    expect(parseSupplierIva("RI")).toBe("responsable_inscripto");
    expect(parseSupplierIva("Responsable Inscripto")).toBe("responsable_inscripto");
    expect(parseSupplierIva("exento")).toBe("exento");
    expect(parseSupplierIva("??")).toBeNull();
  });

  it("la plantilla trae la hoja Proveedores con un ejemplo válido", () => {
    const sheets = templateSheets(def, {});
    expect(sheets[0]!.name).toBe("Proveedores");
    const example = def.example({})[0]!;
    const res = parse([HEADER.map((_, i) => String(Object.values(example)[i] ?? ""))]);
    expect(res.rows[0]!.errors).toEqual([]);
  });

  it("traduce los códigos del servidor", () => {
    expect(importErrorMessage("import_cuit_invalid")).toMatch(/CUIT no es válida/);
    expect(importErrorMessage("import_supplier_ambiguous")).toMatch(/más de un proveedor/);
    expect(importErrorMessage("feature_not_in_plan: compras")).toMatch(/compras y proveedores/);
    expect(importErrorMessage('duplicate key value violates unique constraint "suppliers_tenant_cuit_key"')).toMatch(/esa CUIT/);
  });
});
