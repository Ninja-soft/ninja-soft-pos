// @vitest-environment node
// LOG-06 (ADR-326): reporte de costo de envío. Cálculo puro (normalización,
// totales, diferencia, hoja XLSX) y contrato de la migración
// 20270217120000 (SECURITY INVOKER, rol y feature antes de leer, grants).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeShippingCostRows, shippingCostSheet, shippingCostTotals } from "@/lib/shipping/costReport";
import { shippingErrorMessage } from "@/lib/shipping/form";

const ROOT = join(__dirname, "..", "..");
const sql = readFileSync(join(ROOT, "supabase", "migrations", "20270217120000_log06_costo_envio.sql"), "utf8").replace(
  /\r\n/g,
  "\n",
);
const grants = JSON.parse(readFileSync(join(ROOT, "supabase", "security", "grants.expected.json"), "utf8")) as {
  functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean; config: string }[];
};

const raw = [
  {
    provider_key: "andreani",
    provider_name: "Andreani",
    store_id: "s1",
    store_name: "Centro",
    shipments: 3,
    charged: "15000.00",
    carrier_cost: "12600.50",
    difference: "999", // se ignora: se recalcula
    without_charge: 1,
    without_cost: 0,
  },
  {
    provider_key: "oca",
    provider_name: "OCA",
    store_id: "s2",
    store_name: "Norte",
    shipments: 2,
    charged: 4000,
    carrier_cost: 9000,
    difference: -5000,
    without_charge: 0,
    without_cost: 1,
  },
];

describe("LOG-06 · cálculo del reporte de costo de envío", () => {
  it("normaliza numeric como string o número y recalcula la diferencia", () => {
    const rows = normalizeShippingCostRows(raw);
    expect(rows[0]).toMatchObject({ charged: 15000, carrier_cost: 12600.5, difference: 2399.5, shipments: 3 });
    expect(rows[1]).toMatchObject({ charged: 4000, carrier_cost: 9000, difference: -5000, without_cost: 1 });
  });

  it("tolera basura: no array, nulos, valores no numéricos y logística vacía", () => {
    expect(normalizeShippingCostRows(null)).toEqual([]);
    expect(normalizeShippingCostRows({})).toEqual([]);
    const [r] = normalizeShippingCostRows([
      null,
      { provider_key: null, provider_name: "", store_id: "s", store_name: null, shipments: "x", charged: "abc", carrier_cost: null },
    ]);
    expect(r).toEqual({
      provider_key: null,
      provider_name: "Sin logística",
      store_id: "s",
      store_name: "Sucursal",
      shipments: 0,
      charged: 0,
      carrier_cost: 0,
      difference: 0,
      without_charge: 0,
      without_cost: 0,
    });
  });

  it("totales: suma por logística y sucursal, diferencia y % recuperado", () => {
    const t = shippingCostTotals(normalizeShippingCostRows(raw));
    expect(t).toEqual({
      shipments: 5,
      charged: 19000,
      carrier_cost: 21600.5,
      difference: -2600.5,
      without_charge: 1,
      without_cost: 1,
      recoveryPct: 88,
    });
    expect(shippingCostTotals([]).recoveryPct).toBeNull();
  });

  it("redondea a centavos sin arrastrar error de coma flotante", () => {
    const rows = normalizeShippingCostRows([
      { store_id: "a", shipments: 1, charged: 0.1, carrier_cost: 0.2 },
      { store_id: "b", shipments: 1, charged: 0.2, carrier_cost: 0.1 },
    ]);
    const t = shippingCostTotals(rows);
    expect(t.charged).toBe(0.3);
    expect(t.carrier_cost).toBe(0.3);
    expect(t.difference).toBe(0);
  });

  it("hoja XLSX: una fila por logística y sucursal y totales al pie", () => {
    const sheet = shippingCostSheet(normalizeShippingCostRows(raw), "Centro · 2027-01-01_2027-01-31");
    expect(sheet.name).toBe("Costo de envío");
    expect(sheet.subtitle).toBe("Centro · 2027-01-01_2027-01-31");
    expect(sheet.columns.map((c) => c.key)).toEqual([
      "store",
      "provider",
      "shipments",
      "charged",
      "carrier_cost",
      "difference",
      "without_charge",
      "without_cost",
    ]);
    expect(sheet.rows[0]).toMatchObject({ store: "Centro", provider: "Andreani", charged: 15000, difference: 2399.5 });
    expect(sheet.totals).toMatchObject({ shipments: 5, charged: 19000, carrier_cost: 21600.5, difference: -2600.5 });
  });

  it("mensajes de error legibles", () => {
    expect(shippingErrorMessage(new Error("feature_not_in_plan: envios"))).toMatch(/plan Pro/);
    expect(shippingErrorMessage(new Error("invalid_range"))).toMatch(/período/);
    expect(shippingErrorMessage(new Error("range_too_long"))).toMatch(/un año/);
    expect(shippingErrorMessage(new Error("forbidden"))).toMatch(/acceso/);
  });
});

describe("LOG-06 · contrato de la migración", () => {
  const i = sql.indexOf("create or replace function shipping_cost_report(");
  const fn = sql.slice(i, sql.indexOf("\n$$;", i));

  it("SECURITY INVOKER, STABLE y search_path fijo; nunca is_internal()", () => {
    expect(i).toBeGreaterThanOrEqual(0);
    expect(fn).toContain("stable\nsecurity invoker\nset search_path = public, pg_temp");
    expect(fn).not.toMatch(/security definer/);
    expect(sql).not.toMatch(/is_internal\(\)/);
  });

  it("rol y feature antes de leer datos; filtra negocio y sucursal", () => {
    const role = fn.indexOf("not in ('owner', 'manager')");
    const plan = fn.indexOf("raise exception 'feature_not_in_plan: envios'");
    const read = fn.indexOf("from shipments");
    expect(role).toBeGreaterThan(0);
    expect(plan).toBeGreaterThan(role);
    expect(read).toBeGreaterThan(plan);
    expect(fn).toContain("tenant_has_feature_for(v_tenant, 'envios')");
    expect(fn).toContain("report_store_filter(p_store)");
    expect(fn).toContain("s.tenant_id = v_tenant");
    expect(fn).toContain("s.deleted_at is null");
    expect(fn).toContain("s.status not in ('draft', 'quoted', 'cancelled', 'error')");
  });

  it("cobrado = renglón Envío de ventas completadas, una vez por venta", () => {
    expect(fn).toContain("si.product_id is null");
    expect(fn).toContain("si.product_name = 'Envío'");
    expect(fn).toContain("sa.status = 'completed'");
    expect(fn).toContain("distinct on (s2.sale_id)");
  });

  it("grants: authenticated sí, anon no, y en grants.expected.json", () => {
    expect(sql).toContain("revoke all on function shipping_cost_report(timestamptz, timestamptz, uuid) from public, anon;");
    expect(sql).toContain("grant execute on function shipping_cost_report(timestamptz, timestamptz, uuid) to authenticated;");
    const g = grants.functions.find((f) => f.sig.startsWith("shipping_cost_report("));
    expect(g).toEqual({
      anon: false,
      authenticated: true,
      config: "search_path=public, pg_temp",
      secdef: false,
      sig: "shipping_cost_report(p_from timestamp with time zone, p_to timestamp with time zone, p_store uuid)",
    });
  });
});
