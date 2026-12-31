// @vitest-environment node
// PAY-24 (ADR-303) · Cupón Rapipago / Pago Fácil por la deuda de cuenta
// corriente. Contrato de la Edge mp_cupon (purpose account_collection) y de la
// migración 20270212190000 (reutiliza el trigger de imputación de PAY-23).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({}) }));
import { parseLinkPurpose, accountLinkAmountError } from "@/supabase/functions/_shared/accountLink";
import { CUPON_EXPIRATION, checkCuponAmount } from "@/supabase/functions/_shared/mpCupon";
import { accountCuponWhatsappMessage, accountLinkErrorMessage, isAccountCupon } from "@/modules/customers/accountLink";

const ROOT = join(__dirname, "..", "..");
const src = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("Edge mp_cupon · cupón de cuenta corriente", () => {
  const edge = src("supabase/functions/mp_cupon/index.ts");

  it("acepta purpose account_collection con customer_id (mismo parser que el link)", () => {
    expect(edge).toContain("parseLinkPurpose(b)");
    const ok = parseLinkPurpose({ purpose: "account_collection", customer_id: "0b6f3c1e-1c1a-4f7e-9a51-2a5f1d7f0a11" });
    expect(ok).toMatchObject({ ok: true, purpose: "account_collection" });
    expect(parseLinkPurpose({ purpose: "account_collection", customer_id: "x" })).toMatchObject({ ok: false });
  });

  it("sólo dueño o encargado, también para anular", () => {
    expect(edge.match(/ACCOUNT_LINK_ROLES\.includes\(member\.role\)/g)).toHaveLength(2);
  });

  it("gating: cupones_efectivo + mercado_pago + cuenta_corriente", () => {
    expect(edge).toContain('feat("cupones_efectivo")');
    expect(edge).toContain('feat("mercado_pago")');
    expect(edge).toContain('account ? feat("cuenta_corriente")');
    expect(edge).toContain('"feature_not_in_plan: cuenta_corriente"');
  });

  it("monto ≤ saldo del servidor y ≤ tope del medio", () => {
    expect(edge).toContain('admin.rpc("account_balance", { p_customer: account.customerId })');
    expect(edge).toContain("accountLinkAmountError(amount, Number(bal))");
    expect(edge).toContain("checkCuponAmount(amount, limit)");
    // El saldo manda antes que el tope: los dos frenan.
    expect(accountLinkAmountError(1500, 1000)).toBe("amount_exceeds_debt");
    expect(checkCuponAmount(1000, { min: 1, max: 500, active: true })).toBe("above_max");
  });

  it("intent con propósito, cliente y autor; vence como el cupón de venta (P3D)", () => {
    expect(edge).toMatch(/purpose: "account_collection", customer_id: account\.customerId, created_by: user\.id/);
    expect(edge).toContain('provider_key: "mp_cupon"');
    expect(CUPON_EXPIRATION).toBe("P3D");
    expect(edge).toContain('audit("account_link_created"');
  });

  it("no registra el cobro en la Edge (lo hace el trigger de PAY-23)", () => {
    expect(edge).not.toMatch(/rpc\("account_collect_multi"/);
    expect(edge).not.toMatch(/rpc\("_account_link_collect"/);
  });
});

describe("migración 20270212190000_pay24_cupon_cuenta_corriente", () => {
  const sql = src("supabase/migrations/20270212190000_pay24_cupon_cuenta_corriente.sql");

  it("el guard acepta mp_cupon en cuenta corriente y exige cupones_efectivo", () => {
    expect(sql).toContain("if new.provider_key not in ('mercadopago', 'mp_cupon') then");
    expect(sql).toContain("new.provider_key = 'mp_cupon' and not tenant_has_feature_for(new.tenant_id, 'cupones_efectivo')");
    expect(sql).toContain("tenant_has_feature_for(new.tenant_id, 'cuenta_corriente')");
    expect(sql).toContain("tenant_has_feature_for(new.tenant_id, 'mercado_pago')");
  });

  it("conserva los propósitos de PAY-25 en el guard", () => {
    expect(sql).toContain("elsif new.purpose in ('payment_link', 'extra_payment') then");
    expect(sql).toContain("raise exception 'payment_link_not_found'");
    expect(sql).toContain("if new.purpose <> 'sale' and new.sale_id is not null and old.sale_id is null then");
  });

  it("_account_link_collect: un recibo por pago, lock, gating del cupón", () => {
    expect(sql).toContain("v_key := 'mp_link:' || btrim(v_i.mp_payment_id)");
    expect(sql).toMatch(/from mp_payment_intents where id = p_intent for update/);
    expect(sql).toContain("v_i.provider_key = 'mp_cupon' and not tenant_has_feature_for(v_i.tenant_id, 'cupones_efectivo')");
    expect(sql).toContain("'account_link_collected'");
    expect(sql).toContain("'account_link_collect_failed'");
  });

  it("SECURITY DEFINER + search_path, grants y sin tocar create_sale", () => {
    const defs = sql.match(/create or replace function [\s\S]*?\$\$;/g) ?? [];
    expect(defs.length).toBe(2);
    for (const d of defs) {
      expect(d).toContain("security definer");
      expect(d).toContain("set search_path = public, pg_temp");
    }
    expect(sql).toContain("revoke all on function trg_mpi_account_link_guard() from public, anon, authenticated;");
    expect(sql).toContain("revoke all on function _account_link_collect(uuid, uuid, text) from public, anon, authenticated;");
    expect(sql).toContain("grant execute on function _account_link_collect(uuid, uuid, text) to service_role;");
    expect(sql).not.toMatch(/function\s+(public\.)?create_sale/);
    expect(sql).not.toMatch(/create table|add column|references /i);
  });
});

describe("copy del cupón de cuenta corriente", () => {
  it("errores del cupón y del plan", () => {
    expect(accountLinkErrorMessage(new Error("mp_cupon_amount_above_max"))).toMatch(/máximo/);
    expect(accountLinkErrorMessage(new Error("feature_not_in_plan: cupones_efectivo"))).toMatch(/Rapipago \/ Pago Fácil/);
    expect(accountLinkErrorMessage(new Error("amount_exceeds_debt"))).toBe("El monto supera la deuda del cliente");
  });

  it("WhatsApp y tipo", () => {
    expect(
      accountCuponWhatsappMessage({ name: "Ana", amount: "$ 700", url: "https://mp.test/c", where: "Rapipago", code: "1234 5678", business: "Kiosco" }),
    ).toBe(
      "Hola Ana! Te paso el cupón para pagar $ 700 de tu cuenta corriente de Kiosco en efectivo en Rapipago: https://mp.test/c Número para pagar: 1234 5678.",
    );
    expect(isAccountCupon({ provider_key: "mp_cupon" })).toBe(true);
    expect(isAccountCupon({ provider_key: "mercadopago" })).toBe(false);
  });
});
