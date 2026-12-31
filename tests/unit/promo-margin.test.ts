import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promoMargin } from "@/lib/promotions/margin";

describe("promoMargin (PRD-03, ADR-284)", () => {
  it("2x1 con costo conocido: 2 gaseosas a $1000, costo $400, se cobra una", () => {
    // Neto de la línea tras la promo: 2000 − 1000 = 1000 (sin IVA, para el ejemplo).
    const r = promoMargin([{ net: 1000, quantity: 2, unitCost: 400, costSource: "sale" }]);
    expect(r).toEqual({ cost: 800, revenue: 1000, margin: 200, marginPct: 20, coverage: 100, approx: false });
  });

  it("las líneas sin costo no inflan el margen y bajan la cobertura", () => {
    const r = promoMargin([
      { net: 1000, quantity: 2, unitCost: 400 },
      { net: 500, quantity: 1, unitCost: null },
    ]);
    expect(r.cost).toBe(800);
    expect(r.revenue).toBe(1000);
    expect(r.margin).toBe(200);
    expect(r.coverage).toBe(50);
  });

  it("promo de regalo: neto 0, el costo de lo regalado es margen negativo", () => {
    const r = promoMargin([{ net: 0, quantity: 1, unitCost: 150 }]);
    expect(r.cost).toBe(150);
    expect(r.margin).toBe(-150);
    expect(r.marginPct).toBeNull();
    expect(r.coverage).toBe(100);
  });

  it("promos apiladas: cada una se lleva su peso de la línea", () => {
    const line = { net: 900, quantity: 3, unitCost: 100 };
    const a = promoMargin([{ ...line, weight: 0.75 }]);
    const b = promoMargin([{ ...line, weight: 0.25 }]);
    expect(a.cost + b.cost).toBe(300);
    expect(a.margin + b.margin).toBe(600);
  });

  it("costo aproximado (backfill) se marca", () => {
    expect(promoMargin([{ net: 100, quantity: 1, unitCost: 50, costSource: "backfill" }]).approx).toBe(true);
  });

  it("sin líneas: todo en cero y cobertura null", () => {
    expect(promoMargin([])).toEqual({ cost: 0, revenue: 0, margin: 0, marginPct: null, coverage: null, approx: false });
  });
});

describe("migración PRD-03: promotion_performance con margen", () => {
  const sql = readFileSync(
    join(process.cwd(), "supabase/migrations/20270210120000_prd03_margen_promocion.sql"),
    "utf8",
  );

  it("respeta el plan y el permiso de costos server-side", () => {
    expect(sql).toMatch(/tenant_has_feature_for\(v_tenant, 'promociones'\)/);
    expect(sql).toMatch(/has_capability\('reports\.costs'\)/);
    expect(sql).toMatch(/'cost', case when v_costs then cost end/);
  });

  it("security definer con search_path fijo y grants sin anon", () => {
    expect(sql).toMatch(/security definer\s+set search_path = public, pg_temp/);
    expect(sql).toMatch(/revoke all on function public\.promotion_performance\(timestamptz, timestamptz\) from public, anon;/);
    expect(sql).toMatch(/grant execute on function public\.promotion_performance\(timestamptz, timestamptz\) to authenticated;/);
  });
});
