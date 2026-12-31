// @vitest-environment node
// PRD-06 (ADR-294) · Fidelización: reglas puras (lib/loyalty/points.ts) y
// controles estáticos de la migración 20270212100000_prd06_puntos.sql.
// Lo que pasa contra la base (acumulación, reversa, idempotencia y RLS) está en
// tests/integration/rls-fidelizacion-puntos.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loyaltyBalance,
  loyaltyEarnBase,
  loyaltyExpirable,
  loyaltyPointsFor,
  loyaltyReturnReversal,
  loyaltyTier,
  type LoyaltyRule,
} from "@/lib/loyalty/points";
import { featureInfo } from "@/lib/saas/featureInfo";
import { diffPlans, type ComparableFeature, type ComparablePlan } from "@/lib/saas/planComparison";

const ROOT = join(__dirname, "..", "..");
const sql = readFileSync(join(ROOT, "supabase/migrations/20270212100000_prd06_puntos.sql"), "utf8").replace(/\r\n/g, "\n");
const code = sql.replace(/--.*$/gm, "");
const ws = (s: string) => s.replace(/\s+/g, " ").trim();
const body = (name: string) => {
  const i = code.indexOf(`create or replace function ${name}(`);
  expect(i, name).toBeGreaterThanOrEqual(0);
  const end = code.indexOf("$$;", code.indexOf("$$", i) + 2);
  return code.slice(i, end);
};

const RULE: LoyaltyRule = { amountPerPoint: 100, pointsPerStep: 1, rounding: "floor" };

describe("PRD-06 · reglas de puntos", () => {
  it("una venta de $10.000 con 1 punto cada $100 da 100 puntos", () => {
    expect(loyaltyPointsFor(10_000, RULE)).toBe(100);
  });

  it("redondeo floor, round y ceil; tramos de varios puntos", () => {
    expect(loyaltyPointsFor(1_050, RULE)).toBe(10);
    expect(loyaltyPointsFor(1_050, { ...RULE, rounding: "round" })).toBe(11);
    expect(loyaltyPointsFor(1_049, { ...RULE, rounding: "round" })).toBe(10);
    expect(loyaltyPointsFor(1_001, { ...RULE, rounding: "ceil" })).toBe(11);
    expect(loyaltyPointsFor(1_000, { amountPerPoint: 500, pointsPerStep: 3, rounding: "floor" })).toBe(6);
  });

  it("montos nulos, negativos o reglas inválidas no dan puntos", () => {
    expect(loyaltyPointsFor(0, RULE)).toBe(0);
    expect(loyaltyPointsFor(-500, RULE)).toBe(0);
    expect(loyaltyPointsFor(99, RULE)).toBe(0);
    expect(loyaltyPointsFor(1_000, { ...RULE, amountPerPoint: 0 })).toBe(0);
  });

  it("lo cobrado con saldo a favor no suma puntos", () => {
    expect(loyaltyEarnBase(10_000, 3_000)).toBe(7_000);
    expect(loyaltyEarnBase(1_000, 2_000)).toBe(0);
  });

  it("devolución parcial: revierte la parte proporcional, acumulada y con tope", () => {
    // 100 puntos por $10.000; devuelve $2.500 → 25.
    const first = loyaltyReturnReversal({ earned: 100, saleTotal: 10_000, returnedCumulative: 2_500, reversedByReturns: 0, remaining: 100 });
    expect(first).toBe(25);
    // Segunda devolución de $2.500 (acumulado $5.000) → 25 más.
    expect(loyaltyReturnReversal({ earned: 100, saleTotal: 10_000, returnedCumulative: 5_000, reversedByReturns: 25, remaining: 75 })).toBe(25);
    // El redondeo no se acumula: tres devoluciones de un tercio suman 100.
    const a = loyaltyReturnReversal({ earned: 100, saleTotal: 3_000, returnedCumulative: 1_000, reversedByReturns: 0, remaining: 100 });
    const b = loyaltyReturnReversal({ earned: 100, saleTotal: 3_000, returnedCumulative: 2_000, reversedByReturns: a, remaining: 100 - a });
    const c = loyaltyReturnReversal({ earned: 100, saleTotal: 3_000, returnedCumulative: 3_000, reversedByReturns: a + b, remaining: 100 - a - b });
    expect(a + b + c).toBe(100);
    // Nunca más de lo que queda (p. ej. ya anulada) ni más del total.
    expect(loyaltyReturnReversal({ earned: 100, saleTotal: 10_000, returnedCumulative: 20_000, reversedByReturns: 0, remaining: 100 })).toBe(100);
    expect(loyaltyReturnReversal({ earned: 100, saleTotal: 10_000, returnedCumulative: 5_000, reversedByReturns: 0, remaining: 0 })).toBe(0);
  });

  it("vencimiento FIFO: los débitos consumen primero lo más viejo y no se vence dos veces", () => {
    const now = new Date("2027-03-01T12:00:00Z");
    const rows = [
      { kind: "earn" as const, points: 100, expires_at: "2027-02-01T00:00:00Z" },
      { kind: "earn" as const, points: 50, expires_at: "2027-06-01T00:00:00Z" },
      { kind: "redeem" as const, points: -30, expires_at: null },
    ];
    expect(loyaltyExpirable(rows, now)).toBe(70);
    const after = [...rows, { kind: "expire" as const, points: -70, expires_at: null }];
    expect(loyaltyExpirable(after, now)).toBe(0);
    expect(loyaltyBalance(after)).toBe(50);
  });

  it("nivel informativo por puntos ganados netos", () => {
    const tiers = [
      { name: "Oro", min_points: 1000 },
      { name: "Bronce", min_points: 0 },
      { name: "Plata", min_points: 300 },
    ];
    expect(loyaltyTier(350, tiers)).toEqual({ tier: { name: "Plata", min_points: 300 }, next: { name: "Oro", min_points: 1000 } });
    expect(loyaltyTier(5_000, tiers).next).toBeNull();
    expect(loyaltyTier(10, []).tier).toBeNull();
  });
});

describe("PRD-06 · feature de plan", () => {
  it("copy en featureInfo (desde Pro)", () => {
    expect(featureInfo("fidelizacion")).toMatchObject({ minPlan: "Pro" });
  });

  it("la comparación de planes la muestra como diferencia Start → Pro (derivada de la matriz)", () => {
    const features: ComparableFeature[] = [{ key: "fidelizacion", label: "Fidelización con puntos", grupo: "clientes", is_basic: false, sort: 135 }];
    const start: ComparablePlan = { key: "start", name: "Start", sort: 1, modules: { fidelizacion: false } };
    const pro: ComparablePlan = { key: "pro", name: "Pro", sort: 2, modules: { fidelizacion: true } };
    const d = diffPlans(start, pro, features);
    expect(JSON.stringify(d)).toContain("fidelizacion");
  });

  it("migración: key OPTIONAL, desde Pro, sólo donde falta", () => {
    expect(ws(code)).toContain("'clientes', false, 135)");
    expect(ws(code)).toContain("case when p.key in ('pro', 'business', 'enterprise') then true when p.key = 'start' then false");
    expect(ws(code)).toContain("not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'fidelizacion')");
  });

  it("gating server-side en la acumulación, la configuración y el ajuste; la reversa no depende del plan", () => {
    expect(body("_loyalty_accrue")).toContain("tenant_has_feature_for(v_s.tenant_id, 'fidelizacion')");
    expect(body("loyalty_program_save")).toContain("raise exception 'feature_not_in_plan: fidelizacion'");
    expect(body("loyalty_points_adjust")).toContain("raise exception 'feature_not_in_plan: fidelizacion'");
    expect(body("_loyalty_reverse_sale")).not.toContain("tenant_has_feature");
    expect(body("_loyalty_reverse_return")).not.toContain("tenant_has_feature");
  });
});

describe("PRD-06 · migración", () => {
  it("no recrea create_sale ni toca sus wrappers", () => {
    expect(code).not.toMatch(/function\s+(create_sale|sync_offline_sale|_offline_run_sale|void_sale|return_sale_v2)\s*\(/);
  });

  it("triggers diferidos (al commit, con pagos y renglones ya grabados)", () => {
    const w = ws(code);
    expect(w).toContain("create constraint trigger sales_loyalty_accrue after insert on sales deferrable initially deferred");
    expect(w).toContain("create constraint trigger sales_loyalty_status after update of status on sales deferrable initially deferred");
    expect(w).toContain("create constraint trigger sale_returns_loyalty_reverse after insert on sale_returns deferrable initially deferred");
  });

  it("idempotencia: un earn por venta, una reversa por anulación y por devolución", () => {
    const w = ws(code);
    expect(w).toContain("on customer_points_ledger (sale_id) where kind = 'earn'");
    expect(w).toContain("on customer_points_ledger (sale_id) where kind = 'reverse' and return_id is null");
    expect(w).toContain("on customer_points_ledger (return_id) where return_id is not null");
    for (const f of ["_loyalty_accrue", "_loyalty_reverse_sale", "_loyalty_reverse_return"]) {
      expect(body(f), f).toContain("on conflict do nothing");
    }
  });

  it("RLS por negocio con internal_scope(), nunca is_internal(); sin escritura por el Data API", () => {
    expect(code).not.toMatch(/is_internal\(\)/);
    expect(ws(code)).toContain("create policy loyalty_programs_select on loyalty_programs for select using (tenant_id = (select current_tenant_id()) or (select internal_scope()));");
    expect(ws(code)).toContain("and (select has_capability('customers.view'))) or (select internal_scope()));");
    for (const t of ["loyalty_programs", "customer_points_ledger"]) {
      expect(code).toContain(`revoke all on ${t} from anon, authenticated;`);
      expect(code).toContain(`grant select on ${t} to authenticated;`);
    }
  });

  it("auditoría de la configuración y de los ajustes manuales", () => {
    expect(body("loyalty_program_save")).toContain("insert into audit_logs");
    expect(body("loyalty_points_adjust")).toContain("insert into audit_logs");
    expect(body("loyalty_points_adjust")).toContain("has_capability('config.edit')");
  });

  it("toda función nueva fija search_path y revoca a anon", () => {
    const names = [...code.matchAll(/create or replace function (\w+)\(/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThanOrEqual(13);
    for (const n of names) {
      expect(body(n), n).toContain("set search_path = public, pg_temp");
      expect(code, n).toMatch(new RegExp(`revoke all on function ${n}\\([^)]*\\) from public, anon`));
    }
  });
});
