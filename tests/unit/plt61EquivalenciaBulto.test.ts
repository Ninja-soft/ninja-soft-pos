// PLT-61 (F24 · H163, ADR-177): equivalencia por bulto en compras y precio
// por bulto en listas y etiquetas. Chequeos estáticos de la migración (copia
// literal de las funciones recreadas + bloques PLT-61, grants, RLS) y lógica
// pura (conversión de stock y costo, redondeo, precio del bulto en la lista,
// etiquetas). El comportamiento contra la base está en
// tests/integration/rls-plt61-bulto.test.ts.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canBuyByPack,
  lineInUnits,
  packLabel,
  packQtyText,
  packToUnits,
  packUnitCost,
  validPackQty,
} from "@/lib/purchases/packs";
import { lineNet, orderTotals, purchaseErrorMessage } from "@/lib/purchases/orders";
import { lineNet as invoiceLineNet, validateLines } from "@/lib/purchases/invoiceLines";
import { saleUnitPrice, withListPackPrice } from "@/lib/products/catalogCodes";
import { fillLabelText, packPriceText, toLabelItem, type LabelCatalogRow } from "@/lib/labels/items";
import { DEFAULT_DESIGN, designNeedsPro, normalizeDesign } from "@/lib/labels/designs";
import { renderLabel } from "@/lib/labels/render";
import { buildZpl } from "@/lib/labels/zpl";
import { DEFAULT_MEDIA } from "@/lib/labels/media";

const ROOT = join(__dirname, "..", "..");
const DIR = join(ROOT, "supabase", "migrations");
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const FILE = "20270207300000_plt61_equivalencia_bulto.sql";
const MIG = read(FILE);
const BODY = MIG.replace(/^\s*--.*$/gm, "");
const ws = (s: string) => s.replace(/\s+/g, " ").trim();

/** Texto de la función: desde "create or replace function <name>(" hasta su "$$;". */
function fnText(sql: string, name: string): string {
  const re = new RegExp(`create or replace function (public\\.)?${name}\\(`);
  const i = sql.search(re);
  expect(i, name).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf("\n$$;", i);
  expect(end, name).toBeGreaterThan(i);
  return sql.slice(i, end + 4);
}

/** Saca los bloques y las líneas marcadas PLT-61. */
const stripPlt61 = (s: string) =>
  s
    .replace(/[ \t]*-- PLT-61 >>>[\s\S]*?-- <<< PLT-61\n/g, "")
    .split("\n")
    .filter((l) => !l.includes("-- PLT-61"))
    .join("\n");

/** Lo único que PLT-61 cambia de la definición anterior fuera de sus bloques (normalizado). */
const COPIES: Array<{ name: string; from: string; replaced: Array<[string, string]> }> = [
  {
    name: "purchase_order_save",
    from: "20261016100200_compras_ordenes_recepciones.sql",
    replaced: [
      [
        "as notes from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) as e(value)",
        "as notes, from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) as e(value)",
      ],
      [
        "line_net, notes, sort) values (v_tenant, v_o.id, v_prod.id, v_var_id, v_prod.name, v_var_lbl, coalesce(v_var_sku, v_prod.sku), coalesce(v_it.supplier_sku, v_sp_sku), coalesce(v_prod.unit, 'un'), v_it.qty, v_it.unit_cost, v_disc, coalesce(v_it.tax_rate, v_prod.tax_rate, 21), purchase_line_net(v_it.qty, v_it.unit_cost, v_disc), v_it.notes, v_sort);",
        "line_net, notes, sort, sale_unit_id, sale_unit_label, sale_unit_units, sale_unit_qty, sale_unit_cost) values (v_tenant, v_o.id, v_prod.id, v_var_id, v_prod.name, v_var_lbl, coalesce(v_var_sku, v_prod.sku), coalesce(v_it.supplier_sku, v_sp_sku), coalesce(v_prod.unit, 'un'), v_qty, v_ucost, v_disc, coalesce(v_it.tax_rate, v_prod.tax_rate, 21), v_net, v_it.notes, v_sort, v_su.id, case when v_su.id is not null then left(v_su.label || ' x ' || v_su.units, 40) end, v_su.units, case when v_su.id is not null then v_it.qty end, case when v_su.id is not null then v_it.unit_cost end);",
      ],
    ],
  },
  {
    name: "purchase_receive",
    from: "20261016100200_compras_ordenes_recepciones.sql",
    replaced: [["as notes from jsonb_array_elements(p_items) as x(value)", "as notes, from jsonb_array_elements(p_items) as x(value)"]],
  },
  {
    name: "public.supplier_invoice_save_full",
    from: "20270116100000_h167_compras.sql",
    replaced: [
      ["x.net, x.account_id from jsonb_to_recordset(p_lines)", "x.net, x.account_id, from jsonb_to_recordset(p_lines)"],
      ["net numeric, account_id uuid) loop", "net numeric, account_id uuid, loop"],
    ],
  },
];

describe(`migración ${FILE}: funciones recreadas`, () => {
  for (const c of COPIES) {
    const plain = c.name.replace(/^public\./, "");
    it(`${plain} es la definición anterior más los bloques PLT-61`, () => {
      let base = ws(fnText(read(c.from), c.name.replace(".", "\\.")));
      for (const [old, next] of c.replaced) {
        expect(base.split(old).length - 1, old).toBe(1);
        base = base.replace(old, next);
      }
      const mine = ws(stripPlt61(fnText(MIG, c.name.replace(".", "\\."))));
      expect(mine.length).toBeGreaterThan(1000);
      expect(mine).toBe(base);
    });

    it(`${plain} no se redefine en ninguna migración entre la original y PLT-61`, () => {
      const re = new RegExp(`function (public\\.)?${plain}\\s*\\(`);
      const between = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > c.from && f !== FILE);
      for (const f of between) expect(read(f), f).not.toMatch(re);
    });
  }

  it("mismas firmas y grants explícitos", () => {
    expect(MIG).toMatch(
      /revoke all on function purchase_order_save\(uuid, uuid, uuid, date, text, numeric, numeric, int, text, jsonb\) from public, anon;\ngrant execute on function purchase_order_save\(uuid, uuid, uuid, date, text, numeric, numeric, int, text, jsonb\) to authenticated;/,
    );
    expect(MIG).toMatch(
      /revoke all on function purchase_receive\(uuid, uuid, uuid, date, text, text, numeric, jsonb, boolean, text\) from public, anon;\ngrant execute on function purchase_receive\(uuid, uuid, uuid, date, text, text, numeric, jsonb, boolean, text\) to authenticated;/,
    );
    expect(MIG).toMatch(
      /revoke all on function public\.supplier_invoice_save_full\(uuid, jsonb, uuid\[\], jsonb, uuid\) from public, anon;\ngrant execute on function public\.supplier_invoice_save_full\(uuid, jsonb, uuid\[\], jsonb, uuid\) to authenticated;/,
    );
    expect(MIG).toContain("revoke all on function public._purchase_sale_unit(uuid, uuid, uuid) from public, anon, authenticated;");
    expect(MIG).toContain("revoke all on function public.price_list_sale_unit_price_set(uuid, uuid, numeric) from public, anon;");
    expect(MIG).toContain("grant execute on function public.price_list_sale_unit_price_set(uuid, uuid, numeric) to authenticated;");
    expect(MIG).not.toMatch(/drop function/i);
  });
});

describe(`migración ${FILE}: reglas`, () => {
  it("convierte en el servidor: stock = bultos × unidades, costo = costo del bulto / unidades", () => {
    expect(BODY).toContain("v_in.qty := v_in.qty * v_su.units;");
    expect(BODY).toContain("v_in.unit_cost := round(v_in.unit_cost / v_su.units, 4);");
    expect(BODY).toContain("v_qty := v_it.qty * v_su.units;");
    expect(BODY).toContain("v_ucost := round(v_it.unit_cost / v_su.units, 4);");
    // El neto de la OC sale de bultos × costo del bulto (sin arrastre).
    expect(BODY).toContain("v_net := purchase_line_net(v_it.qty, v_it.unit_cost, v_disc);");
    // La factura guarda el renglón por unidad y el bulto aparte.
    expect(BODY).toMatch(/set qty = v_l\.qty \* v_su\.units,\s+unit_cost = round\(v_l\.unit_cost \/ v_su\.units, 4\)/);
    // Bultos enteros.
    expect(BODY.match(/sale_unit_quantity_invalid/g)?.length).toBe(3);
    // La sobre-recepción se vuelve a controlar en unidades.
    expect(BODY).toMatch(/v_oi\.qty_received \+ v_in\.qty > v_oi\.qty_ordered and not v_set\.allow_over_receive/);
  });

  it("el pesable no se combina con el bulto y el bulto es del artículo y del negocio", () => {
    const fn = fnText(MIG, "public\\._purchase_sale_unit");
    expect(fn).toMatch(/u\.tenant_id = p_tenant and u\.product_id = p_product and u\.deleted_at is null/);
    expect(fn).toContain("'sale_unit_weighted_not_allowed'");
    expect(fn).toContain("'sale_unit_not_allowed'");
    expect(fn).toMatch(/security definer\s+set search_path = public, pg_temp/);
  });

  it("precio por bulto en lista: RLS del negocio, sin escritura directa, RPC con rol, plan y auditoría", () => {
    expect(BODY).toMatch(/alter table public\.price_list_sale_unit_prices enable row level security;/);
    expect(BODY).toMatch(/using \(tenant_id = \(select current_tenant_id\(\)\)\);/);
    expect(BODY).not.toMatch(/is_internal\(\)/);
    expect(BODY).not.toMatch(/internal_scope\(\)/);
    expect(BODY).toContain("revoke all on table public.price_list_sale_unit_prices from anon, authenticated;");
    expect(BODY).toContain("grant select on table public.price_list_sale_unit_prices to authenticated;");
    const fn = fnText(MIG, "public\\.price_list_sale_unit_price_set");
    expect(fn).toMatch(/stock_my_role\(\) in \('owner', 'manager'\)/);
    expect(fn).toContain("tenant_has_feature_for(v_tenant, 'listas_precios')");
    expect(fn).toMatch(/insert into audit_logs/);
    expect(fn).toMatch(/l\.tenant_id = v_tenant/);
    expect(fn).toMatch(/u\.tenant_id = v_tenant/);
    // Baja lógica.
    expect(fn).toContain("set deleted_at = now()");
    expect(fn).not.toMatch(/delete from/);
  });
});

describe("compras por bulto (lógica pura)", () => {
  const caja = { id: "u1", label: "Caja", units: 12 };

  it("2 cajas de 12 suben 24 unidades y el costo por unidad es el de la caja / 12", () => {
    expect(packToUnits(2, 12)).toBe(24);
    expect(packUnitCost(1200, 12)).toBe(100);
    expect(lineInUnits({ qty: 2, unit_cost: 1200, pack: caja })).toEqual({ qty: 24, unit_cost: 100 });
    expect(lineInUnits({ qty: 5, unit_cost: 80, pack: null })).toEqual({ qty: 5, unit_cost: 80 });
  });

  it("redondeo: el costo por unidad va a 4 decimales; el neto sale de bultos × costo del bulto", () => {
    expect(packUnitCost(1000, 12)).toBe(83.3333);
    expect(packUnitCost(100.01, 12)).toBe(8.3342);
    // 7 cajas a $1000: $7000 exactos (por unidad daría 84 × 83,3333 = 6999,9972).
    expect(lineNet(7, 1000)).toBe(7000);
    expect(lineNet(2, 1200, [10])).toBe(2160);
    expect(packUnitCost(5, 0)).toBe(0);
  });

  it("bultos enteros y mayores a cero", () => {
    expect(validPackQty(2)).toBe(true);
    expect(validPackQty(1.5)).toBe(false);
    expect(validPackQty(0)).toBe(false);
    expect(validPackQty(-1)).toBe(false);
  });

  it("el pesable, las variantes, las series y los servicios no se compran por bulto", () => {
    expect(canBuyByPack({ unit: "un" })).toBe(true);
    expect(canBuyByPack({ unit: "kg" })).toBe(false);
    expect(canBuyByPack({ has_variants: true })).toBe(false);
    expect(canBuyByPack({ is_serialized: true })).toBe(false);
    expect(canBuyByPack({ is_service: true })).toBe(false);
  });

  it("totales de la OC: el neto por bulto y las unidades en unidades del artículo", () => {
    const t = orderTotals(
      [
        { qty: 2, unit_cost: 1200, tax_rate: 21, units_per: 12 },
        { qty: 3, unit_cost: 50, tax_rate: 21 },
      ],
      0,
    );
    expect(t.subtotal).toBe(2550);
    expect(t.units).toBe(27);
  });

  it("etiquetas de la cantidad", () => {
    expect(packLabel(caja)).toBe("Caja x 12");
    expect(packLabel({ label: "", units: 6 })).toBe("Bulto x 6");
    expect(packQtyText({ sale_unit_label: "Caja x 12", sale_unit_qty: 2, qty: 24 })).toBe("2 Caja x 12 (24 u)");
    expect(packQtyText({ qty: 24 })).toBe("24");
  });

  it("factura: el neto es bultos × costo del bulto y la cantidad tiene que ser entera", () => {
    const l = { kind: "item" as const, product_id: "p", qty: 2, unit_cost: 1200, vat_rate: 21, sale_unit_id: "u1" };
    expect(invoiceLineNet(l)).toBe(2400);
    expect(validateLines([l], { invoiceNet: 2400, hasStore: true, editing: false })).toEqual([]);
    expect(validateLines([{ ...l, qty: 1.5 }], { invoiceNet: 2400, hasStore: true, editing: false })).toContain(
      "Por bulto la cantidad va en bultos enteros.",
    );
  });

  it("mensajes de error del servidor", () => {
    expect(purchaseErrorMessage(new Error("sale_unit_quantity_invalid"))).toMatch(/bultos enteros/);
    expect(purchaseErrorMessage(new Error("sale_unit_weighted_not_allowed"))).toMatch(/pesable/);
    expect(purchaseErrorMessage(new Error("sale_unit_invalid"))).toMatch(/bulto/);
  });
});

describe("precio por bulto en la lista (POS)", () => {
  const u = { id: "u1", label: "Caja", units: 12, price: null as number | null, discountPct: 10 };
  const prices = new Map([["L1|u1", 1100]]);

  it("la lista con precio para el bulto lo pisa; sin precio queda el derivado", () => {
    expect(withListPackPrice(u, "L1", prices).price).toBe(1100);
    expect(withListPackPrice(u, "L2", prices)).toBe(u);
    expect(withListPackPrice(u, null, prices)).toBe(u);
    expect(withListPackPrice({ ...u, id: null }, "L1", prices).price).toBeNull();
  });

  it("se cobra el precio de la lista, nunca más que las unidades sueltas", () => {
    expect(saleUnitPrice(withListPackPrice(u, "L1", prices), 100)).toBe(1100);
    // Sin lista: 12 × 100 con 10 % = 1080.
    expect(saleUnitPrice(withListPackPrice(u, "L2", prices), 100)).toBe(1080);
    // Un precio de lista mayor a 12 × unitario se topea.
    expect(saleUnitPrice(withListPackPrice(u, "L1", new Map([["L1|u1", 5000]])), 100)).toBe(1200);
    // Sin descuentos (artículo no bonificable o sin la feature): N × unitario.
    expect(saleUnitPrice(withListPackPrice(u, "L1", prices), 100, false)).toBe(1200);
  });
});

describe("etiquetas: precio por bulto", () => {
  const row: LabelCatalogRow = {
    product_id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    variant_id: null,
    name: "Alfajor triple",
    variant_label: null,
    brand: null,
    category: null,
    sku: "ALF-3",
    barcode: null,
    plu: null,
    unit: "un",
    price: 100,
    image_url: null,
    net_content: null,
    net_content_unit: null,
    stock: 10,
  };
  const pack = { label: "Caja", units: 12, price: 1100 };

  it("texto 'x 12 u' y la variable {{precio_bulto}}", () => {
    const it0 = toLabelItem(row, { price: 100, pack });
    expect(packPriceText(it0.pack)).toBe("Caja x 12 u $ 1.100");
    expect(fillLabelText("Por caja {{precio_bulto}}", it0)).toBe("Por caja $ 1.100 x 12 u");
    expect(fillLabelText("{{bulto}}: {{precio_bulto}}", it0)).toBe("Caja x 12 u: $ 1.100 x 12 u");
    // Sin bulto la variable queda vacía.
    expect(fillLabelText("Por caja {{precio_bulto}}", toLabelItem(row, { price: 100 }))).toBe("Por caja");
  });

  it("el pesable y las variantes no llevan precio por bulto", () => {
    expect(toLabelItem({ ...row, unit: "kg" }, { price: 100, pack }).pack).toBeNull();
    expect(toLabelItem({ ...row, variant_id: "v1" }, { price: 100, pack }).pack).toBeNull();
    expect(toLabelItem(row, { price: 100, pack }).pack).toEqual(pack);
  });

  it("el campo Precio por bulto se dibuja en HTML y en ZPL; la leyenda reemplaza la variable", () => {
    const d = { ...DEFAULT_DESIGN, show: { ...DEFAULT_DESIGN.show, packPrice: true }, footer: "Bulto {{precio_bulto}}" };
    const item = toLabelItem(row, { price: 100, pack });
    const html = renderLabel(item, d, 50, 30);
    expect(html).toContain("Caja x 12 u $ 1.100");
    expect(html).toContain("Bulto $ 1.100 x 12 u");
    expect(html).not.toContain("{{precio_bulto}}");
    const zpl = buildZpl([item], d, DEFAULT_MEDIA);
    expect(zpl).toContain("Caja x 12 u $ 1.100");
    // Apagado no se dibuja.
    expect(renderLabel(item, DEFAULT_DESIGN, 50, 30)).not.toContain("x 12 u");
  });

  it("el campo nuevo es parte del diseño (normalizado) y prenderlo es personalizar (PRO)", () => {
    expect(normalizeDesign({ layout: "gondola", show: { packPrice: true } }).show.packPrice).toBe(true);
    expect(normalizeDesign({ layout: "gondola" }).show.packPrice).toBe(false);
    expect(designNeedsPro(DEFAULT_DESIGN)).toBe(false);
    expect(designNeedsPro({ ...DEFAULT_DESIGN, show: { ...DEFAULT_DESIGN.show, packPrice: true } })).toBe(true);
  });
});
