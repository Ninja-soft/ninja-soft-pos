// @vitest-environment node
// PAY-23 (ADR-297): link de Mercado Pago por la deuda de cuenta corriente.
// Lógica pura de _shared/accountLink.ts, cableado de la Edge mp_create_qr
// (gating server-side, rol, monto contra el saldo, vencimiento) y contrato de
// la migración (idempotencia por pago de MP, sin venta, grants).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_LINK_ROLES,
  ACCOUNT_LINK_TTL_HOURS,
  accountLinkAmountError,
  accountLinkTitle,
  parseLinkPurpose,
  preferenceExpiry,
} from "@/supabase/functions/_shared/accountLink";

const ROOT = join(__dirname, "..", "..");
const src = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const UUID = "6f1c2c1e-9a3b-4c55-8d2e-0123456789ab";

describe("parseLinkPurpose", () => {
  it("sin propósito o 'sale': el link de una venta, como siempre", () => {
    expect(parseLinkPurpose({})).toEqual({ ok: true, purpose: "sale" });
    expect(parseLinkPurpose({ purpose: "sale" })).toEqual({ ok: true, purpose: "sale" });
  });

  it("account_collection exige un customer_id uuid", () => {
    expect(parseLinkPurpose({ purpose: "account_collection", customer_id: UUID })).toEqual({
      ok: true,
      purpose: "account_collection",
      customerId: UUID,
    });
    expect(parseLinkPurpose({ purpose: "account_collection" })).toEqual({ ok: false, error: "invalid_customer" });
    expect(parseLinkPurpose({ purpose: "account_collection", customer_id: "1; drop" })).toEqual({
      ok: false,
      error: "invalid_customer",
    });
    expect(parseLinkPurpose({ purpose: "otra" })).toEqual({ ok: false, error: "invalid_purpose" });
  });
});

describe("accountLinkAmountError", () => {
  it("deuda total o parcial; nunca más que el saldo", () => {
    expect(accountLinkAmountError(1000, 1000)).toBeNull();
    expect(accountLinkAmountError(250.5, 1000)).toBeNull();
    expect(accountLinkAmountError(1000.01, 1000)).toBe("amount_exceeds_debt");
    expect(accountLinkAmountError(100, 0)).toBe("no_debt");
    expect(accountLinkAmountError(100, -50)).toBe("no_debt");
    expect(accountLinkAmountError(0, 100)).toBe("invalid_amount");
    expect(accountLinkAmountError(Number.NaN, 100)).toBe("invalid_amount");
  });
});

describe("preferenceExpiry / título / roles", () => {
  it("vence a las 72 h, como el barrido de intents", () => {
    const now = new Date("2027-01-05T12:00:00.000Z");
    expect(ACCOUNT_LINK_TTL_HOURS).toBe(72);
    expect(preferenceExpiry(now)).toEqual({
      expires: true,
      expiration_date_from: "2027-01-05T12:00:00.000Z",
      expiration_date_to: "2027-01-08T12:00:00.000Z",
    });
  });

  it("título con el negocio, recortado", () => {
    expect(accountLinkTitle("Kiosco Ana")).toBe("Pago de cuenta corriente · Kiosco Ana");
    expect(accountLinkTitle(null)).toBe("Pago de cuenta corriente");
    expect(accountLinkTitle("x".repeat(300)).length).toBe(120);
  });

  it("sólo dueño y encargado", () => {
    expect([...ACCOUNT_LINK_ROLES].sort()).toEqual(["manager", "owner"]);
  });
});

describe("Edge mp_create_qr", () => {
  const edge = src("supabase/functions/mp_create_qr/index.ts");

  it("gating server-side: mercado_pago + cuenta_corriente y rol antes de crear el link", () => {
    expect(edge).toContain('p_key: "mercado_pago"');
    expect(edge).toContain('p_key: "cuenta_corriente"');
    expect(edge).toMatch(/isAccount && !ACCOUNT_LINK_ROLES\.includes\(member\.role\)/);
    expect(edge.indexOf("requireTenantMember(")).toBeLessThan(edge.indexOf('p_key: "cuenta_corriente"'));
  });

  it("valida cliente y monto contra el saldo del servidor y guarda propósito, cliente y autor", () => {
    expect(edge).toContain('rpc("account_balance"');
    expect(edge).toContain("accountLinkAmountError(amount");
    expect(edge).toMatch(/purpose: "account_collection", customer_id: purpose\.customerId, created_by: member\.user\.id/);
    expect(edge).toContain("preferenceExpiry(new Date())");
    expect(edge).toContain('action: "account_link_created"');
  });
});

describe("migración 20270212130000_pay23_link_cuenta_corriente", () => {
  const sql = src("supabase/migrations/20270212130000_pay23_link_cuenta_corriente.sql");

  it("una imputación por pago de MP, con lock del intent", () => {
    expect(sql).toContain("v_key := 'mp_link:' || btrim(v_i.mp_payment_id)");
    expect(sql).toMatch(/from mp_payment_intents where id = p_intent for update/);
    expect(sql).toContain("if v_i.account_movement_id is not null then");
    expect(sql).toMatch(/after update of status on mp_payment_intents[\s\S]*new\.purpose = 'account_collection' and new\.status = 'approved'/);
  });

  it("gating en el trigger y en el registro", () => {
    expect(sql.match(/tenant_has_feature_for\(new\.tenant_id, 'cuenta_corriente'\)/g)).toHaveLength(1);
    expect(sql.match(/tenant_has_feature_for\(new\.tenant_id, 'mercado_pago'\)/g)).toHaveLength(1);
    expect(sql).toContain("tenant_has_feature_for(v_i.tenant_id, 'cuenta_corriente')");
    expect(sql).toContain("tenant_has_feature_for(v_i.tenant_id, 'mercado_pago')");
  });

  it("no crea venta ni toca create_sale; un intent de cuenta corriente no paga una venta", () => {
    expect(sql).not.toMatch(/function\s+(public\.)?create_sale/);
    expect(sql).not.toMatch(/insert into sales\b/);
    expect(sql).toContain("raise exception 'qr_already_charged'");
  });

  it("auditoría del cobro, del error y de la anulación", () => {
    for (const a of ["account_link_collected", "account_link_collect_failed", "account_link_cancelled"]) {
      expect(sql).toContain(`'${a}'`);
    }
  });

  it("SECURITY DEFINER con search_path fijo y grants explícitos", () => {
    const defs = sql.match(/create or replace function [\s\S]*?\$\$;/g) ?? [];
    expect(defs.length).toBe(5);
    for (const d of defs) {
      expect(d).toContain("security definer");
      expect(d).toContain("set search_path = public, pg_temp");
    }
    expect(sql).toContain("revoke all on function _account_link_collect(uuid, uuid, text) from public, anon, authenticated;");
    expect(sql).toContain("grant execute on function _account_link_collect(uuid, uuid, text) to service_role;");
    expect(sql).toContain("grant execute on function account_link_retry(uuid) to authenticated;");
    expect(sql).toContain("grant execute on function account_link_cancel(uuid) to authenticated;");
  });

  it("grants.expected.json lista las funciones nuevas", () => {
    const g = JSON.parse(src("supabase/security/grants.expected.json")) as {
      functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean }[];
    };
    const by = new Map(g.functions.map((f) => [f.sig, f]));
    expect(by.get("_account_link_collect(p_intent uuid, p_actor uuid, p_source text)")).toMatchObject({ anon: false, authenticated: false, secdef: true });
    expect(by.get("account_link_retry(p_intent uuid)")).toMatchObject({ anon: false, authenticated: true, secdef: true });
    expect(by.get("account_link_cancel(p_intent uuid)")).toMatchObject({ anon: false, authenticated: true, secdef: true });
    expect(by.get("trg_mpi_account_link_guard()")).toMatchObject({ anon: false, authenticated: false });
    expect(by.get("trg_mpi_account_link_collect()")).toMatchObject({ anon: false, authenticated: false });
  });
});
