// @vitest-environment node
// PRD-07 (ADR-298): canje de puntos a saldo a favor. Reglas puras (monto,
// validación, errores, formulario del programa), la línea de tiempo con el tipo
// `points`, la sección de Configuración y la forma de la migración.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PROGRAM,
  loyaltyErrorMessage,
  loyaltyProgramErrors,
  loyaltyRedeemAmount,
  loyaltyRedeemProblem,
} from "@/lib/loyalty/points";
import { TIMELINE_KINDS, describeItem, showsAmount, type TimelineItem } from "@/lib/customers/c360";
import { SETTINGS_SECTIONS, resolveSection } from "@/components/settings/sections";
import { RPC_ROLE_MANIFEST } from "@/tests/fixtures/rpcRoleManifest";

const ROOT = path.resolve(__dirname, "..", "..");
const MIG = fs.readFileSync(path.join(ROOT, "supabase", "migrations", "20270212140000_prd07_canje_puntos.sql"), "utf8");
const fnBody = (name: string) => {
  const i = MIG.indexOf(`create or replace function ${name}(`);
  expect(i).toBeGreaterThan(-1);
  return MIG.slice(i, MIG.indexOf("$$;", MIG.indexOf("as $$", i)));
};

describe("loyaltyRedeemAmount", () => {
  it("1 punto = $1 por defecto; redondea a centavos", () => {
    expect(loyaltyRedeemAmount(100, 1)).toBe(100);
    expect(loyaltyRedeemAmount(100, 2.5)).toBe(250);
    expect(loyaltyRedeemAmount(3, 0.3333)).toBe(1);
    expect(loyaltyRedeemAmount(0, 1)).toBe(0);
    expect(loyaltyRedeemAmount(10, 0)).toBe(0);
  });
});

describe("loyaltyRedeemProblem", () => {
  const ok = { points: 100, available: 250, minRedeem: 50, programActive: true };
  it("válido dentro del saldo y sobre el mínimo", () => {
    expect(loyaltyRedeemProblem(ok)).toBeNull();
    expect(loyaltyRedeemProblem({ ...ok, points: 250 })).toBeNull();
  });
  it("rechaza saldo insuficiente, bajo mínimo, no enteros y programa pausado", () => {
    expect(loyaltyRedeemProblem({ ...ok, points: 251 })).toBe("insufficient_points");
    expect(loyaltyRedeemProblem({ ...ok, points: 49 })).toBe("below_min_redeem");
    expect(loyaltyRedeemProblem({ ...ok, points: 10.5 })).toBe("invalid_points");
    expect(loyaltyRedeemProblem({ ...ok, points: 0 })).toBe("invalid_points");
    expect(loyaltyRedeemProblem({ ...ok, programActive: false })).toBe("loyalty_program_inactive");
  });
});

describe("loyaltyErrorMessage", () => {
  it("traduce los errores del servidor", () => {
    expect(loyaltyErrorMessage(new Error("insufficient_points"))).toMatch(/no tiene esos puntos/);
    expect(loyaltyErrorMessage(new Error("feature_not_in_plan: fidelizacion"))).toMatch(/no está en tu plan/);
    expect(loyaltyErrorMessage(new Error("forbidden"))).toMatch(/rol/);
    expect(loyaltyErrorMessage(new Error("boom"), "x")).toBe("x");
  });
});

describe("loyaltyProgramErrors", () => {
  it("el default es válido", () => {
    expect(loyaltyProgramErrors(DEFAULT_PROGRAM)).toEqual({});
  });
  it("valida los mismos límites que la base", () => {
    expect(loyaltyProgramErrors({ ...DEFAULT_PROGRAM, point_value: 0 }).point_value).toBeTruthy();
    expect(loyaltyProgramErrors({ ...DEFAULT_PROGRAM, min_redeem_points: 0 }).min_redeem_points).toBeTruthy();
    expect(loyaltyProgramErrors({ ...DEFAULT_PROGRAM, expiry_days: 4000 }).expiry_days).toBeTruthy();
    expect(loyaltyProgramErrors({ ...DEFAULT_PROGRAM, tiers: [{ name: " ", min_points: 0 }] }).tiers).toBeTruthy();
    expect(
      loyaltyProgramErrors({ ...DEFAULT_PROGRAM, tiers: [{ name: "A", min_points: 5 }, { name: "B", min_points: 5 }] }).tiers,
    ).toMatch(/mismo umbral/);
    const many = Array.from({ length: 11 }, (_, i) => ({ name: `N${i}`, min_points: i }));
    expect(loyaltyProgramErrors({ ...DEFAULT_PROGRAM, tiers: many }).tiers).toBeTruthy();
  });
});

describe("línea de tiempo: tipo points", () => {
  const it0: TimelineItem = {
    kind: "points", sub: "redeem", id: "x", at: "2026-12-31T12:00:00Z", amount: -100, ref: null,
    status: "ok", store_id: null, store_name: null, sale_id: null, detail: "Canje a saldo a favor", extra: { amount: 100 },
  };
  it("está en los filtros y no se muestra como monto en pesos", () => {
    expect(TIMELINE_KINDS).toContain("points");
    expect(showsAmount(it0)).toBe(false);
  });
  it("describe canje y ganancia", () => {
    const r = describeItem(it0);
    expect(r.title).toMatch(/100 puntos canjeados por saldo a favor/);
    expect(r.detail).toMatch(/100/);
    const e = describeItem({ ...it0, sub: "earn", amount: 120, extra: { amount: 12000 }, detail: null });
    expect(e.title).toMatch(/^\+120 puntos ganados/);
    expect(e.tone).toBe("success");
  });
});

describe("Configuración → Fidelización", () => {
  it("sección gateada por la feature y con alias", () => {
    const s = SETTINGS_SECTIONS.find((x) => x.key === "fidelizacion");
    expect(s?.feature).toBe("fidelizacion");
    expect(resolveSection("puntos")).toBe("fidelizacion");
  });
});

describe("migración 20270212140000_prd07_canje_puntos", () => {
  it("loyalty_redeem: SECURITY DEFINER, search_path, permiso, feature, bloqueo, idempotencia y auditoría", () => {
    const b = fnBody("loyalty_redeem");
    expect(b).toMatch(/security definer/);
    expect(b).toMatch(/set search_path = public, pg_temp/);
    expect(b).toMatch(/has_capability\('sales\.create'\)/);
    expect(b).toMatch(/tenant_has_feature_for\(v_tenant, 'fidelizacion'\)/);
    expect(b).toMatch(/for update/);
    expect(b).toMatch(/client_request_id = p_client_request_id/);
    expect(b).toMatch(/insufficient_points/);
    expect(b).toMatch(/insert into store_credit_movements/);
    expect(b).toMatch(/'redeem', -p_points/);
    expect(b).toMatch(/'loyalty_points_redeemed'/);
    // El permiso se valida antes de bloquear o leer filas (OPS-27b).
    expect(b.indexOf("has_capability('sales.create')")).toBeLessThan(b.indexOf("for update"));
    // El bloqueo va antes de leer la clave y el saldo.
    expect(b.indexOf("for update")).toBeLessThan(b.indexOf("client_request_id = p_client_request_id"));
  });

  it("grants: sólo authenticated ejecuta; manifiesto de roles y grants.expected.json", () => {
    expect(MIG).toMatch(/revoke all on function loyalty_redeem\(uuid, integer, uuid\) from public, anon;/);
    expect(MIG).toMatch(/grant execute on function loyalty_redeem\(uuid, integer, uuid\) to authenticated;/);
    const sig = "loyalty_redeem(p_customer uuid, p_points integer, p_client_request_id uuid)";
    expect(RPC_ROLE_MANIFEST[sig]?.min).toBe("cashier");
    const grants = JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", "grants.expected.json"), "utf8")) as {
      functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean }[];
    };
    expect(grants.functions.find((f) => f.sig === sig)).toMatchObject({ anon: false, authenticated: true, secdef: true });
  });

  it("no recrea create_sale, no toca gift cards ni usa is_internal()", () => {
    expect(MIG).not.toMatch(/function\s+(public\.)?create_sale\s*\(/i);
    expect(MIG).not.toMatch(/store_credit_vouchers/);
    expect(MIG).not.toMatch(/is_internal\(\)/);
  });

  it("la línea de tiempo recreada conserva todas las ramas y suma points", () => {
    const b = MIG.slice(MIG.indexOf("create or replace function public.customer_360_timeline("));
    for (const k of ["sale", "return", "account", "collection", "store_credit", "pending_charge", "mp_refund", "dispute", "note", "change", "attachment", "points"]) {
      expect(b).toContain(`'${k}' = any (p_kinds)`);
    }
  });
});
