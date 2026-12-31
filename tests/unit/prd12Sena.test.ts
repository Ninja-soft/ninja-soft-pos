// @vitest-environment node
// PRD-12 (ADR-299): seña de venta sobre reservas de stock. Forma de la
// migración (seguridad, gating, idempotencia, auditoría), grants, manifiesto de
// roles y copy de la feature.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { FEATURE_INFO } from "@/lib/saas/featureInfo";
import { RPC_ROLE_MANIFEST } from "@/tests/fixtures/rpcRoleManifest";

const ROOT = path.resolve(__dirname, "..", "..");
const MIG = fs.readFileSync(path.join(ROOT, "supabase", "migrations", "20270212150000_prd12_sena.sql"), "utf8");
const fnBody = (name: string) => {
  const i = MIG.indexOf(`create or replace function ${name}(`);
  expect(i).toBeGreaterThan(-1);
  return MIG.slice(i, MIG.indexOf("$$;", MIG.indexOf("as $$", i)));
};
const grants = JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", "grants.expected.json"), "utf8")) as {
  functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean; config: string }[];
  tables: { name: string; anon: string; authenticated: string; rls: boolean; policies: number }[];
};

const RPCS = {
  reservation_deposit_create: {
    args: "uuid, numeric, text, uuid, text, uuid, timestamptz",
    sig: "reservation_deposit_create(p_reservation_id uuid, p_amount numeric, p_method text, p_client_request_id uuid, p_reference text, p_cash_shift_id uuid, p_expires_at timestamp with time zone)",
    min: "cashier",
  },
  stock_reservation_create_with_deposit: {
    args: "uuid, jsonb, text, numeric, text, uuid, uuid, text, text, timestamptz, text, text, uuid",
    sig: "stock_reservation_create_with_deposit(p_store_id uuid, p_items jsonb, p_customer_name text, p_amount numeric, p_method text, p_client_request_id uuid, p_customer_id uuid, p_customer_phone text, p_customer_doc text, p_expires_at timestamp with time zone, p_notes text, p_reference text, p_cash_shift_id uuid)",
    min: "cashier",
  },
  reservation_deposit_refund: {
    args: "uuid, text, uuid",
    sig: "reservation_deposit_refund(p_deposit_id uuid, p_reason text, p_cash_shift_id uuid)",
    min: "manager",
  },
  reservation_deposit_forfeit: {
    args: "uuid, text",
    sig: "reservation_deposit_forfeit(p_deposit_id uuid, p_reason text)",
    min: "manager",
  },
} as const;

describe("migración 20270212150000_prd12_sena", () => {
  it("tabla con RLS por negocio (internal_scope, nunca is_internal), alcance de sucursal y sólo lectura por el Data API", () => {
    expect(MIG).toMatch(/create table if not exists reservation_deposits/);
    expect(MIG).toMatch(/check \(status in \('held', 'applied', 'refunded', 'forfeited'\)\)/);
    expect(MIG).toMatch(/alter table reservation_deposits enable row level security/);
    expect(MIG).toMatch(/tenant_id = \(select current_tenant_id\(\)\) or \(select internal_scope\(\)\)/);
    expect(MIG).toMatch(/as restrictive for select/);
    expect(MIG).not.toMatch(/is_internal\(\)/);
    expect(MIG).toMatch(/revoke all on reservation_deposits from anon, authenticated;\ngrant select on reservation_deposits to authenticated;/);
    expect(grants.tables.find((t) => t.name === "reservation_deposits")).toMatchObject({
      anon: "",
      authenticated: "s",
      rls: true,
      policies: 2,
    });
  });

  it("cada FK tiene índice", () => {
    const table = MIG.slice(MIG.indexOf("create table if not exists reservation_deposits"), MIG.indexOf("comment on table reservation_deposits"));
    const fkCols = [...table.matchAll(/^\s+([a-z_]+)\s+uuid[^\n]*references/gm)].map((m) => m[1]!);
    expect(fkCols.length).toBeGreaterThanOrEqual(10);
    for (const col of fkCols) {
      expect(MIG, col).toMatch(new RegExp(`on reservation_deposits \\(${col}[,)]`));
    }
  });

  it("RPC: SECURITY DEFINER, search_path, grants, manifiesto de roles y grants.expected.json", () => {
    for (const [name, r] of Object.entries(RPCS)) {
      const b = fnBody(name);
      expect(b, name).toMatch(/security definer/);
      expect(b, name).toMatch(/set search_path = public, pg_temp/);
      expect(MIG).toContain(`revoke all on function ${name}(${r.args}) from public, anon;`);
      expect(MIG).toContain(`grant execute on function ${name}(${r.args}) to authenticated;`);
      expect(RPC_ROLE_MANIFEST[r.sig]?.min, name).toBe(r.min);
      expect(grants.functions.find((f) => f.sig === r.sig), name).toMatchObject({
        anon: false,
        authenticated: true,
        secdef: true,
        config: "search_path=public, pg_temp",
      });
    }
    for (const helper of ["_reservation_deposit_status", "_reservation_deposit_json"]) {
      expect(MIG).toMatch(new RegExp(`revoke all on function ${helper}\\([^)]*\\) from public, anon, authenticated;`));
      expect(grants.functions.find((f) => f.sig.startsWith(`${helper}(`))).toMatchObject({ authenticated: false, secdef: false });
    }
  });

  it("cobrar: permiso antes de leer filas, gating real, idempotencia, bloqueo, caja y auditoría", () => {
    const b = fnBody("reservation_deposit_create");
    expect(b).toMatch(/has_capability\('sales\.create'\)/);
    expect(b).toMatch(/tenant_has_feature_for\(v_tenant, 'senas_venta'\)/);
    expect(b).toMatch(/payment_method_plan_key\(v_method\)/);
    expect(b).toMatch(/pg_advisory_xact_lock/);
    expect(b).toMatch(/d\.client_request_id = p_client_request_id/);
    expect(b).toMatch(/idempotency_key_mismatch/);
    expect(b).toMatch(/for update/);
    expect(b).toMatch(/stock_reservations_expire_due\(v_tenant\)/);
    expect(b).toMatch(/deposit_exceeds_total/);
    expect(b).toMatch(/resolve_sale_shift\(p_cash_shift_id, true\)/);
    expect(b).toMatch(/insert into cash_movements/);
    expect(b).toMatch(/'income' else 'deposit_in'/);
    expect(b).toMatch(/'reservation_deposit_created'/);
    // Nunca acorta el vencimiento.
    expect(b).toMatch(/greatest\(v_res\.expires_at/);
    expect(b.indexOf("has_capability('sales.create')")).toBeLessThan(b.indexOf("for update"));
    expect(b.indexOf("pg_advisory_xact_lock")).toBeLessThan(b.indexOf("for update"));
  });

  it("reservar con seña: reusa stock_reservation_create (sin recrearla) y la seña en la misma transacción", () => {
    const b = fnBody("stock_reservation_create_with_deposit");
    expect(b).toMatch(/has_capability\('sales\.create'\)/);
    expect(b).toMatch(/tenant_has_feature_for\(v_tenant, 'senas_venta'\)/);
    expect(b).toMatch(/v_res := stock_reservation_create\(/);
    expect(b).toMatch(/v_dep := reservation_deposit_create\(/);
    expect(b).toMatch(/'pickup_code', null/);
    expect(MIG).not.toMatch(/create or replace function stock_reservation_create\(/);
    expect(MIG).not.toMatch(/create or replace function stock_reservation_cancel\(/);
  });

  it("devolver y perder: dueño o encargado, motivo, permiso antes del lookup; perder sólo con la reserva cerrada", () => {
    for (const name of ["reservation_deposit_refund", "reservation_deposit_forfeit"]) {
      const b = fnBody(name);
      expect(b, name).toMatch(/stock_my_role\(\), ''\) not in \('owner', 'manager'\)/);
      expect(b, name).toMatch(/reason_required/);
      expect(b, name).toMatch(/insert into audit_logs/);
      expect(b.indexOf("stock_my_role()"), name).toBeLessThan(b.indexOf("for update"));
      // Devolver o perder una seña ya cobrada no se gatea por plan.
      expect(b, name).not.toMatch(/tenant_has_feature_for/);
    }
    const refund = fnBody("reservation_deposit_refund");
    expect(refund).toMatch(/'expense' else 'deposit_out'/);
    expect(refund).toMatch(/'reservation_deposit_refunded'/);
    const forfeit = fnBody("reservation_deposit_forfeit");
    expect(forfeit).toMatch(/reservation_still_active/);
    expect(forfeit).not.toMatch(/insert into cash_movements/);
    expect(forfeit).toMatch(/'reservation_deposit_forfeited'/);
  });

  it("feature senas_venta OPTIONAL desde Pro; los planes a medida heredan reservas_stock", () => {
    expect(MIG).toMatch(/\('senas_venta', 'Señas de venta',[\s\S]*?'catalogo', false, \d+\)/);
    expect(MIG).toMatch(/when p\.key in \('pro', 'business', 'enterprise'\) then true\s+when p\.key = 'start' then false/);
    expect(MIG).toMatch(/'senas_venta', coalesce\(\(p\.limits -> 'modules' ->> 'reservas_stock'\)::boolean, false\)/);
  });

  it("no recrea create_sale ni toca vales, gift cards o triggers de sale_items", () => {
    expect(MIG).not.toMatch(/function\s+(public\.)?create_sale\s*\(/i);
    expect(MIG).not.toMatch(/store_credit/);
    expect(MIG).not.toMatch(/gift/i);
    expect(MIG).not.toMatch(/on sale_items/);
  });
});

describe("featureInfo · senas_venta", () => {
  it("copy con plan mínimo Pro y dependencia de reservas_stock", () => {
    const info = FEATURE_INFO["senas_venta"];
    expect(info?.minPlan).toBe("Pro");
    expect(info?.requires).toEqual(["reservas_stock"]);
    expect(info?.desc).toMatch(/seña/i);
    expect(info?.impact).toMatch(/servidor lo rechaza/);
  });
});
