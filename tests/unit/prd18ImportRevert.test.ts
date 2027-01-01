// @vitest-environment node
// PRD-18 (ADR-308): reversión de las demás importaciones. Textos del cliente
// y chequeos estáticos de la migración 20270214100000.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  IMPORT_BATCH_ENTITY_LABEL,
  canRevertBatch,
  importRevertSummary,
  importRowActionLabel,
  revertRowMessage,
  revertRowStatusLabel,
  type ImportRevertResult,
} from "@/lib/import/revert";

const ROOT = path.resolve(__dirname, "..", "..");
const SQL = fs.readFileSync(
  path.join(ROOT, "supabase", "migrations", "20270214100000_prd18_reversion_importaciones.sql"),
  "utf8",
);
const code = SQL.split("\n")
  .filter((l) => !l.trimStart().startsWith("--"))
  .join("\n");
const fnBody = (name: string) => {
  const start = code.indexOf(`create or replace function ${name}(`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  return code.slice(start, code.indexOf("$$;", start));
};

const base: ImportRevertResult = {
  applied: false,
  already_reverted: false,
  batch_id: "b1",
  entity: "stock",
  status: "applied",
  reverted: 2,
  skipped_changed: 0,
  skipped_missing: 0,
  skipped_in_use: 0,
  errors: 0,
  warnings: 0,
  rows: [],
};

describe("import_revert · textos PRD-18", () => {
  it("nombra las 9 entidades con lote (PRD-16 suma stock_transfers)", () => {
    expect(Object.keys(IMPORT_BATCH_ENTITY_LABEL).sort()).toEqual(
      ["customers", "price_lists", "products", "return_reasons", "stock", "stock_transfers", "stores", "warehouse_stock", "warranty_plans"],
    );
  });

  it("resume avisos de stock y sucursales en uso", () => {
    expect(importRevertSummary({ ...base, warnings: 1 })).toMatch(/1 fila tiene movimientos posteriores: se compensa/);
    expect(importRevertSummary({ ...base, entity: "stores", skipped_in_use: 2 })).toMatch(/2 se omiten porque ya se usa/);
    expect(importRevertSummary({ ...base, entity: "products", warnings: 1 })).toMatch(/ventas posteriores/);
  });

  it("traduce acción, estado y motivo de cada fila", () => {
    expect(importRowActionLabel("adjust")).toBe("Stock ajustado");
    expect(importRowActionLabel("schedule")).toBe("Precio programado");
    expect(revertRowStatusLabel("skipped_changed")).toBe("Omitido: cambiado después");
    expect(revertRowStatusLabel("skipped_in_use")).toBe("Omitido: ya se usa");
    expect(revertRowStatusLabel(null)).toBe("Pendiente");
    expect(revertRowMessage("settings_kept")).toMatch(/mínimo, máximo o ubicación/);
    expect(revertRowMessage("schedule_applied")).toMatch(/ya se aplicó/);
    expect(revertRowMessage("insufficient_warehouse_stock")).toMatch(/disponible/);
    expect(revertRowMessage("otra cosa")).toBe("otra cosa");
    expect(revertRowMessage(null)).toBeNull();
  });

  it("sólo deja deshacer lotes no revertidos de menos de 30 días", () => {
    const now = new Date("2027-02-01T12:00:00Z");
    expect(canRevertBatch({ status: "applied", created_at: "2027-01-20T12:00:00Z" }, now)).toBe(true);
    expect(canRevertBatch({ status: "partially_reverted", created_at: "2027-01-20T12:00:00Z" }, now)).toBe(true);
    expect(canRevertBatch({ status: "reverted", created_at: "2027-01-20T12:00:00Z" }, now)).toBe(false);
    expect(canRevertBatch({ status: "applied", created_at: "2026-12-31T12:00:00Z" }, now)).toBe(false);
  });
});

describe("migración PRD-18", () => {
  it("las 6 importaciones nuevas pasan por el lote", () => {
    for (const [fn, entity] of [
      ["import_stock", "stock"],
      ["import_warehouse_stock", "warehouse_stock"],
      ["import_price_lists", "price_lists"],
      ["import_stores", "stores"],
      ["import_warranty_plans", "warranty_plans"],
      ["import_return_reasons", "return_reasons"],
    ] as const) {
      expect(fnBody(fn)).toContain(`_import_with_batch('${entity}'`);
      expect(fnBody(`_import_${entity}_run`)).toContain("_import_track_row(");
      expect(code).toContain(`grant execute on function ${fn}(jsonb, boolean, text) to authenticated;`);
    }
  });

  it("el stock se revierte con un movimiento compensatorio, nunca pisando el saldo", () => {
    const comp = fnBody("_import_stock_compensate");
    expect(comp).toContain("insert into stock_movements");
    expect(comp).toContain("'import_revert'");
    expect(comp).toMatch(/set stock = stock \+ p_delta/);
    const other = fnBody("_import_revert_other");
    expect(other).toContain("_import_stock_compensate(b.tenant_id, v_store, r.entity_id, v_var, -v_delta, b.id)");
    expect(other).toContain("warehouse_apply(b.tenant_id, v_wh.id, r.entity_id, v_var, -v_delta)");
    // Ningún UPDATE directo del saldo por sucursal ni de product_stock.qty.
    expect(code).not.toMatch(/update product_stock\s+set qty/i);
    expect(code).not.toMatch(/set qty\s*=/i);
    expect(code).toMatch(/stock_movements_reason_check[\s\S]*'purchase_void','import_revert'/);
  });

  it("baja lógica para sucursales, garantías y motivos; sólo borra el precio de lista creado", () => {
    const other = fnBody("_import_revert_other");
    expect(other).toMatch(/update stores set deleted_at = now\(\)/);
    expect(other).toMatch(/update warranty_plans set deleted_at = now\(\)/);
    expect(other).toMatch(/update return_reasons set deleted_at = now\(\)/);
    const deletes = code.match(/\bdelete\s+from\s+\w+/gi) ?? [];
    expect(deletes).toEqual(["delete from price_list_items"]);
    expect(other).toContain("'skipped_in_use'");
    expect(other).toContain("status = 'cancelled'");
  });

  it("no usa is_internal(), no recrea create_sale ni _import_exec, y todo tiene search_path", () => {
    expect(code).not.toMatch(/is_internal\s*\(/i);
    expect(code).not.toMatch(/function create_sale\b/);
    expect(code).not.toMatch(/function _import_exec\b/);
    const bodies = code.split(/create or replace function /).slice(1);
    expect(bodies.length).toBeGreaterThanOrEqual(22);
    for (const b of bodies) expect(b).toMatch(/set search_path = public, pg_temp/);
    // Helpers sin grant a authenticated.
    for (const h of [
      "_import_row_image(text, uuid, uuid, jsonb)",
      "_import_row_label(text, uuid, uuid, jsonb)",
      "_import_track_row(uuid, uuid, text, jsonb, jsonb)",
      "_import_entity_feature(text)",
      "_import_stock_compensate(uuid, uuid, uuid, uuid, numeric, uuid)",
      "_import_revert_other(import_batches, import_batch_rows)",
    ]) {
      expect(code).toContain(`revoke all on function ${h} from public, anon, authenticated;`);
    }
  });

  it("import_revert exige la feature de la entidad y sigue siendo dry-run por defecto", () => {
    const rev = fnBody("import_revert");
    expect(rev).toContain("import_revert(p_batch_id uuid, p_apply boolean default false)");
    expect(rev).toContain("_import_entity_feature(b.entity)");
    expect(rev).toContain("interval '30 days'");
    expect(rev).toContain("'skipped_in_use'");
    const feat = fnBody("_import_entity_feature");
    for (const f of ["'stock'", "'depositos'", "'garantias'", "'devoluciones'", "'productos'", "'clientes'"]) {
      expect(feat).toContain(f);
    }
  });

  it("los helpers nuevos están en grants.expected.json sin grant a authenticated", () => {
    const grants = JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", "grants.expected.json"), "utf8")) as {
      functions: { sig: string; authenticated: boolean; anon: boolean; secdef: boolean }[];
    };
    for (const sig of [
      "_import_row_image(p_entity text, p_tenant uuid, p_id uuid, p_meta jsonb)",
      "_import_row_label(p_entity text, p_tenant uuid, p_id uuid, p_meta jsonb)",
      "_import_track_row(p_tenant uuid, p_id uuid, p_action text, p_before jsonb, p_meta jsonb)",
      "_import_entity_feature(p_entity text)",
      "_import_stock_compensate(p_tenant uuid, p_store uuid, p_product uuid, p_variant uuid, p_delta numeric, p_batch uuid)",
      "_import_revert_other(b import_batches, r import_batch_rows)",
    ]) {
      expect(grants.functions.find((f) => f.sig === sig), sig).toMatchObject({ authenticated: false, anon: false });
    }
  });
});
