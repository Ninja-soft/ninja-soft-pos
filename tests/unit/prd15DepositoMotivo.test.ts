// @vitest-environment node
// PRD-15 (ADR-312): depósito por defecto según el motivo de devolución. La
// migración 20270215100000 recrea return_sale_v2 (copia de PAY-21) y
// _import_return_reasons_run (copia de PRD-18). Cada copia tiene que ser la
// definición viva + sólo lo marcado "PRD-15"; el gating y la validación del
// depósito tienen que estar en el servidor.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270215100000_prd15_deposito_motivo.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

const body = (s: string, fn: RegExp) => {
  const i = s.search(fn);
  expect(i, String(fn)).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
// Quita lo agregado por PRD-15: bloques entre marcas, líneas "era:" vuelven a
// su texto original y el resto de las líneas marcadas se van.
const strip = (s: string) =>
  s
    .replace(/[ \t]*-- PRD-15 >>>[\s\S]*?-- <<< PRD-15\n/g, "")
    .split("\n")
    .map((l) => {
      const m = /^(\s*).*-- PRD-15 era: (.*)$/.exec(l);
      return m ? m[1]! + m[2]! : l;
    })
    .filter((l) => !l.includes("PRD-15"))
    .join("\n")
    .replace(/\s+/g, " ");
const norm = (s: string) => s.replace(/\s+/g, " ");

const COPIES = [
  { name: "return_sale_v2", base: "20270207210000_pay21_devolucion_payway.sql" },
  { name: "_import_return_reasons_run", base: "20270214100000_prd18_reversion_importaciones.sql" },
] as const;

describe("migración PRD-15 · depósito por motivo", () => {
  it.each(COPIES)("$name = la definición viva ($base) + sólo lo marcado", ({ name, base }) => {
    const fn = new RegExp(`create or replace function ${name}\\(`);
    const mine = body(sql, fn);
    expect(mine).toContain("PRD-15");
    expect(strip(mine)).toBe(norm(body(read(base), fn)));
  });

  it.each(COPIES)("$base era la última definición de $name antes de PRD-15 y PRD-15 es la última", ({ name, base }) => {
    const re = new RegExp(`function (public\\.)?${name}\\(`);
    const between = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > base && f !== MIG);
    for (const f of between) expect(read(f), f).not.toMatch(re);
  });

  it("columnas nullables con FK e índice", () => {
    expect(sql).toMatch(/alter table return_reasons\s+add column if not exists warehouse_id uuid references warehouses\(id\);/);
    expect(sql).toMatch(/alter table sale_return_items\s+add column if not exists warehouse_id uuid references warehouses\(id\);/);
    expect(sql).toContain("on return_reasons(warehouse_id)");
    expect(sql).toContain("on sale_return_items(warehouse_id)");
    expect(sql).not.toMatch(/warehouse_id uuid not null/);
  });

  it("el trigger valida negocio, archivo y feature depositos, y audita", () => {
    const trg = body(sql, /create or replace function trg_return_reasons_warehouse\(/);
    expect(trg).toMatch(/security definer\s+set search_path = public, pg_temp/);
    expect(trg).toContain("v_wh.tenant_id is distinct from new.tenant_id");
    expect(trg).toContain("return_reason_warehouse_archived");
    expect(trg).toContain("tenant_has_feature_for(new.tenant_id, 'depositos')");
    expect(trg).toContain("insert into audit_logs");
    expect(sql).toContain("revoke all on function trg_return_reasons_warehouse() from public, anon, authenticated;");
    expect(sql).toMatch(/create trigger return_reasons_warehouse\s+before insert or update of warehouse_id, tenant_id on return_reasons/);
  });

  it("return_sale_v2: línea → motivo → como hoy, con gating y desglose de ADR-085", () => {
    const fn = body(sql, /create or replace function return_sale_v2\(/);
    expect(fn).toContain("as x(sale_item_id uuid, quantity numeric, warehouse_id uuid)");
    expect(fn).toContain("v_depositos := tenant_has_feature_for(v_tenant, 'depositos');");
    // El de la línea sin la feature se rechaza; el del motivo se ignora.
    expect(fn).toMatch(/if not v_depositos then\s+raise exception 'feature_not_in_plan: depositos'/);
    expect(fn).toContain("if v_depositos and v_reason_wh is not null then");
    expect(fn).toContain("raise exception 'warehouse_store_mismatch'");
    // Reingresa a la sucursal y suma al depósito.
    expect(fn).toContain("perform warehouse_apply(v_tenant, v_lwh, v_si.product_id, v_si.variant_id, v_qty);");
    expect(fn).toContain("values (v_tenant, v_si.product_id, v_si.variant_id, v_store, v_qty, 'return', v_ret);");
    // Sin depósito: la rama de siempre.
    expect(fn).toContain("elsif v_dest = 'resale' and v_si.product_id is not null then");
    // Misma firma (sin drop ni sobrecarga) y grants de siempre.
    expect(sql).not.toMatch(/drop function/i);
    expect(sql).toContain(
      "grant execute on function public.return_sale_v2(uuid, jsonb, uuid, text, uuid, uuid[], uuid, uuid, numeric, text) to authenticated;",
    );
    expect(sql).toContain("revoke all on function _import_return_reasons_run(uuid, jsonb) from public, anon, authenticated;");
  });

  it("no recrea create_sale, return_sale ni exchange_sale", () => {
    expect(sql).not.toMatch(/function (public\.)?(create_sale|return_sale|exchange_sale)\(/);
  });
});
