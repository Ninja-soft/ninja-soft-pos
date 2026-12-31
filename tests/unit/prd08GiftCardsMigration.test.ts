// @vitest-environment node
// PRD-08 (ADR-296): guard estático de la migración de gift cards. Lo dinámico
// (emitir, canjear, anular, RLS) corre en tests/integration/rls-gift-cards.test.ts.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { featureInfo } from "@/lib/saas/featureInfo";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270212120000_prd08_gift_cards.sql";
const sql = readFileSync(join(DIR, MIG), "utf8").replace(/\r\n/g, "\n");

/** Cuerpo de `create or replace function name(...)` hasta su `$$;`. */
const fn = (name: string) => {
  const i = sql.search(new RegExp(`create or replace function ${name}\\s*\\(`, "i"));
  expect(i, name).toBeGreaterThan(-1);
  const end = sql.indexOf("\n$$;", i);
  return sql.slice(i, end);
};
/** Saca comentarios `--` (los strings de esta migración no llevan `--`). */
const code = (s: string) => s.replace(/--.*$/gm, "");

describe("PRD-08 · migración de gift cards", () => {
  it("el código sale de gen_random_bytes (no de random()) y tiene 16 símbolos de 32", () => {
    const g = code(fn("gen_gift_card_code"));
    expect(g).toContain("gen_random_bytes(16)");
    expect(g).not.toMatch(/\brandom\(\)/);
    expect(g).toContain("'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'");
    expect("ABCDEFGHJKLMNPQRSTUVWXYZ23456789").toHaveLength(32);
    expect(g).toContain("& 31");
    expect(g).toMatch(/set search_path = public, extensions, pg_temp/);
  });

  it("ningún insert en audit_logs de una gift card lleva el código en claro", () => {
    for (const name of [
      "trg_sale_items_gift_card_issue",
      "trg_sales_gift_card_void",
      "trg_sale_return_items_gift_card",
    ]) {
      const body = code(fn(name));
      const audits = body.split("insert into audit_logs").slice(1);
      expect(audits.length, name).toBeGreaterThan(0);
      for (const a of audits) {
        const stmt = a.slice(0, a.indexOf(";"));
        expect(stmt, name).toContain("'code_hash'");
        expect(stmt, name).toContain("'code_last4'");
        expect(stmt, name).not.toMatch(/'code',|\bv_code\b|\.code\b/);
      }
    }
    // El canje: la rama de gift card usa hash + últimos 4; el código sólo en la de vales.
    const redeem = code(fn("redeem_store_credit_voucher"));
    const audit = redeem.slice(redeem.indexOf("insert into audit_logs"));
    const giftBranch = audit.slice(audit.indexOf("then jsonb_build_object"), audit.indexOf("else jsonb_build_object"));
    expect(giftBranch).toContain("'code_hash'");
    expect(giftBranch).not.toContain("'code',");
  });

  it("emisión idempotente: índice único por línea y unidad + on conflict do nothing", () => {
    expect(sql).toMatch(/create unique index if not exists uq_store_credit_vouchers_sale_item_unit\s+on store_credit_vouchers \(sale_item_id, unit_index\) where sale_item_id is not null;/);
    expect(code(fn("trg_sale_items_gift_card_issue"))).toContain(
      "on conflict (sale_item_id, unit_index) where sale_item_id is not null do nothing",
    );
  });

  it("gating real de gift_cards en el trigger de productos y en la emisión", () => {
    expect(code(fn("trg_products_gift_card"))).toContain("tenant_has_feature_for(new.tenant_id, 'gift_cards')");
    expect(code(fn("trg_sale_items_gift_card_issue"))).toContain("tenant_has_feature_for(new.tenant_id, 'gift_cards')");
    // El canje no se gatea: una gift card vendida se honra.
    expect(code(fn("redeem_store_credit_voucher"))).not.toContain("gift_cards");
    expect(sql).toMatch(/insert into features \(key, label, description, grupo, is_basic, sort\) values\s+\('gift_cards'/);
    expect(sql).toContain("coalesce((p.limits -> 'modules' ->> 'promociones')::boolean, false)");
  });

  it("featureInfo tiene la copy de gift_cards (desde Pro)", () => {
    expect(featureInfo("gift_cards")).toMatchObject({ minPlan: "Pro" });
  });

  it("anulación y devolución: rechazan con gift_card_used y bloquean las filas", () => {
    for (const name of ["trg_sales_gift_card_void", "trg_sale_return_items_gift_card"]) {
      const body = code(fn(name));
      expect(body, name).toContain("raise exception 'gift_card_used'");
      expect(body, name).toMatch(/for update;/);
      expect(body, name).toContain("status = 'void'");
    }
    expect(sql).toMatch(/after update of status on sales\s+for each row when \(new\.status = 'voided' and old\.status is distinct from 'voided'\)/);
  });

  it("redeem_store_credit_voucher: DEFINER con guard de rol, cliente del negocio y UPDATE verificado", () => {
    const r = fn("redeem_store_credit_voucher");
    expect(r).toMatch(/security definer/);
    expect(r).toMatch(/set search_path = public, pg_temp/);
    const begin = r.search(/\nbegin\n/);
    expect(r.indexOf("member_role_in(v_tenant) = 'viewer'")).toBeGreaterThan(begin);
    expect(r.indexOf("member_role_in(v_tenant) = 'viewer'")).toBeLessThan(r.indexOf("from store_credit_vouchers"));
    expect(r).toContain("c.tenant_id = v_tenant and c.deleted_at is null");
    expect(r).toContain("get diagnostics v_n = row_count");
    expect(sql).toContain("grant execute on function redeem_store_credit_voucher(text, uuid, uuid) to authenticated;");
  });

  it("funciones de trigger y el generador no se ejecutan por el Data API", () => {
    for (const name of [
      "gen_gift_card_code()",
      "trg_products_gift_card()",
      "trg_store_credit_vouchers_gift_guard()",
      "trg_sale_items_gift_card_issue()",
      "trg_sales_gift_card_void()",
      "trg_sale_return_items_gift_card()",
    ]) {
      expect(sql, name).toContain(`revoke all on function ${name} from public, anon, authenticated;`);
    }
    // El guard es INVOKER a propósito (current_user = el rol que escribe).
    expect(fn("trg_store_credit_vouchers_gift_guard")).not.toMatch(/security definer/);
  });

  it("no recrea create_sale ni void_sale, sin is_internal() ni DELETE físico", () => {
    expect(sql).not.toMatch(/function (public\.)?create_sale\s*\(/i);
    expect(sql).not.toMatch(/function (public\.)?void_sale\s*\(/i);
    expect(code(sql)).not.toContain("is_internal()");
    expect(code(sql)).not.toMatch(/\bdelete from\b/i);
  });

  it("es la última definición de redeem_store_credit_voucher", () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files.filter((x) => x > MIG)) {
      expect(readFileSync(join(DIR, f), "utf8"), f).not.toMatch(/function (public\.)?redeem_store_credit_voucher\s*\(/i);
    }
  });
});
