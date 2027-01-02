// @vitest-environment node
// PRD-29 (ADR-339): membresías prepagas sobre los packs de sesiones. Controles
// estáticos de la migración + copy de la feature y comparación de planes. El
// comportamiento contra la base está en tests/integration/rls-prd29-membresias.test.ts.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { featureInfo } from "@/lib/saas/featureInfo";
import { diffPlans, type ComparableFeature, type ComparablePlan } from "@/lib/saas/planComparison";

const ROOT = join(__dirname, "..", "..");
const MIG = "20270220110000_prd29_membresias.sql";
const sql = readFileSync(join(ROOT, "supabase/migrations", MIG), "utf8").replace(/\r\n/g, "\n");
const code = sql.replace(/--.*$/gm, "");
const ws = (s: string) => s.replace(/\s+/g, " ").trim();
const body = (name: string) => {
  const i = code.indexOf(`create or replace function ${name}(`);
  expect(i, name).toBeGreaterThanOrEqual(0);
  const m = /\bas (\$[a-z_]*\$)/.exec(code.slice(i));
  expect(m, name).not.toBeNull();
  const start = i + m!.index + m![0].length;
  return code.slice(i, code.indexOf(m![1] + ";", start));
};

describe("PRD-29 · feature de plan", () => {
  it("copy en featureInfo (desde Pro, requiere packs)", () => {
    expect(featureInfo("membresias")).toMatchObject({ minPlan: "Pro", requires: ["packs"] });
  });

  it("la comparación de planes la muestra como diferencia Start → Pro (derivada de la matriz)", () => {
    const features: ComparableFeature[] = [
      { key: "membresias", label: "Membresías prepagas", grupo: "ventas", is_basic: false, sort: 37 },
    ];
    const start: ComparablePlan = { key: "start", name: "Start", sort: 1, modules: { membresias: false } };
    const pro: ComparablePlan = { key: "pro", name: "Pro", sort: 2, modules: { membresias: true } };
    expect(JSON.stringify(diffPlans(start, pro, features))).toContain("membresias");
  });
});

describe("PRD-29 · migración", () => {
  it("feature OPTIONAL desde Pro, sólo donde falta", () => {
    expect(ws(code)).toContain("'ventas', false, 37");
    expect(ws(code)).toContain("when p.key in ('pro', 'business', 'enterprise') then true when p.key = 'start' then false");
    expect(ws(code)).toContain("and not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'membresias')");
  });

  it("gating server-side en el trigger de venta, en el pack con período y en la RPC de pausa", () => {
    for (const fn of ["_membership_on_credit_insert", "_service_pack_membership_gate", "membership_set_status"]) {
      expect(body(fn), fn).toContain("tenant_has_feature_for(");
      expect(body(fn), fn).toContain("'feature_not_in_plan: membresias'");
    }
  });

  it("no recrea create_sale y copia customer_pack_credits() de su única definición", () => {
    expect(code).not.toMatch(/function\s+(public\.)?create_sale\s*\(/);
    const defs = readdirSync(join(ROOT, "supabase/migrations"))
      .filter((f) => f < MIG && /function\s+(public\.)?customer_pack_credits\s*\(/.test(readFileSync(join(ROOT, "supabase/migrations", f), "utf8")))
      .sort();
    expect(defs.at(-1)).toBe("20260608560000_service_packs.sql");
    expect(sql).toContain("copia de 20260608560000_service_packs.sql + PRD-29");
  });

  it("carrera y exactitud: advisory lock por membresía, FOR UPDATE / FOR SHARE, sin arrastre entre períodos", () => {
    const ins = ws(body("_membership_on_credit_insert"));
    expect(ins).toContain("pg_advisory_xact_lock(hashtext('membership:'");
    expect(ins).toContain("for update");
    expect(ins).toContain("v_from := v_m.current_period_end");
    expect(ins).toContain("new.sessions_total := coalesce(v_pk.sessions_per_period, 1)");
    const guard = ws(body("_membership_credit_guard"));
    expect(guard).toContain("for share");
    expect(guard).toContain("'membership_period_not_started'");
    expect(guard).toContain("new.sessions_total := greatest(old.sessions_total, new.sessions_used + 1)");
    expect(guard).toContain("'membership_credit_locked'");
    expect(ws(body("memberships_expire_tick"))).toContain("for update skip locked");
    expect(ws(body("memberships_expire_tick"))).toContain("pg_try_advisory_xact_lock(hashtext('memberships_expire_tick'))");
  });

  it("fechas en la zona de la sucursal, a medianoche local y sin deriva", () => {
    const end = ws(body("_membership_period_end"));
    expect(end).toContain("(p_anchor + make_interval(months => p_periods))::date");
    expect(end).toContain("::timestamp at time zone p_tz");
    expect(ws(body("_membership_on_credit_insert"))).toContain("st.timezone");
    expect(ws(body("membership_set_status"))).toContain("(now() at time zone v_m.timezone)::date");
  });

  it("auditoría semántica de cada transición", () => {
    for (const a of ["membership_started", "membership_renewed", "membership_paused", "membership_resumed", "membership_cancelled", "membership_expired"]) {
      expect(code, a).toContain(`'${a}'`);
    }
    expect(code).toContain("execute function write_audit_log()");
  });

  it("RLS sin is_internal(), grants explícitos y motor sólo para service_role", () => {
    expect(code).not.toMatch(/is_internal\(\)/);
    expect(code).toContain("or (select internal_scope())");
    expect(code).toContain("revoke all on customer_memberships from anon, authenticated;\ngrant select on customer_memberships to authenticated;");
    expect(code).toContain("grant execute on function memberships_expire_tick(int) to service_role;");
    expect(code).toContain("revoke all on function memberships_expire_tick(int) from public, anon, authenticated;");
    expect(ws(body("membership_set_status"))).toContain("has_active_capability('customers.edit')");
  });

  it("cron diario sólo con pg_cron, sin URL ni secretos", () => {
    expect(code).toContain("cron.schedule('memberships-expire-daily', '10 3 * * *'");
    expect(code).toContain("where extname = 'pg_cron'");
    expect(code).not.toMatch(/net\.http_post/);
  });
});
