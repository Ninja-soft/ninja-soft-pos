// @vitest-environment node
// FIS-013 (ADR-319): la migración 20270216130000 siembra el flag
// `arca_moneda_extranjera` apagado, agrega columnas nulas (pesos por
// defecto), exige el flag en la RPC antes de escribir, congela la moneda en el
// comprobante (trigger) y recrea arca_log_event desde su última definición
// sumando sólo 'cotizacion_arca'.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RPC_ROLE_MANIFEST } from "../fixtures/rpcRoleManifest";

const ROOT = join(__dirname, "..", "..");
const read = (f: string) => readFileSync(join(ROOT, "supabase", "migrations", f), "utf8").replace(/\r\n/g, "\n");
const sql = read("20270216130000_fis013_moneda_extranjera.sql");
const grants = JSON.parse(readFileSync(join(ROOT, "supabase", "security", "grants.expected.json"), "utf8")) as {
  functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean; config: string }[];
};

const fnIn = (src: string, name: string) => {
  const i = src.indexOf(`create or replace function ${name}(`);
  expect(i, name).toBeGreaterThanOrEqual(0);
  const end = src.indexOf("\n$$;", i);
  expect(end, name).toBeGreaterThan(i);
  return src.slice(i, end);
};
const fn = (name: string) => fnIn(sql, name);

describe("migración FIS-013 · moneda extranjera", () => {
  it("flag apagado y columnas nulas (null = pesos)", () => {
    expect(sql).toMatch(
      /insert into feature_flags \(key, description, default_enabled\)\s*values \('arca_moneda_extranjera', '\[per_tenant\][^']*', false\)\s*on conflict \(key\) do nothing;/,
    );
    expect(sql).toMatch(/add column if not exists invoice_currency\s+text,/);
    expect(sql).toMatch(/add column if not exists invoice_fx\s+numeric\(18,6\),/);
    expect(sql).toMatch(/add column if not exists mon_id\s+text,/);
    expect(sql).not.toMatch(/invoice_currency\s+text\s+not null/);
    expect(sql).toContain("invoice_currency <> 'PES'");
  });

  it("el flag: override del negocio → default del catálogo → false", () => {
    const f = fn("arca_moneda_flag_on");
    expect(f).toContain("tff.tenant_id = p_tenant and ff.key = 'arca_moneda_extranjera'");
    expect(f).not.toMatch(/is_internal/);
  });

  it("sale_set_invoice_currency: SECURITY DEFINER, guard → plan → flag antes de tocar datos, auditada", () => {
    const f = fn("sale_set_invoice_currency");
    expect(f).toContain("security definer\nset search_path = public, pg_temp");
    const forb = f.indexOf("raise exception 'forbidden'");
    const plan = f.indexOf("feature_not_in_plan: facturacion_afip");
    const flag = f.indexOf("raise exception 'feature_disabled: arca_moneda_extranjera'");
    expect(forb).toBeGreaterThan(0);
    expect(plan).toBeGreaterThan(forb);
    expect(flag).toBeGreaterThan(plan);
    for (const w of ["insert into", "update ", "for update", "from sales"]) {
      const at = f.indexOf(w);
      if (at >= 0) expect(at, w).toBeGreaterThan(flag);
    }
    expect(f).toContain("raise exception 'fiscal_document_already_sent'");
    expect(f).toContain("insert into audit_logs");
    expect(sql).toMatch(/revoke all on function sale_set_invoice_currency\(uuid, text, numeric, boolean\) from public, anon;/);
    expect(sql).toMatch(/grant execute on function sale_set_invoice_currency\(uuid, text, numeric, boolean\) to authenticated;/);
  });

  it("trigger: la factura toma la moneda con el flag; NC/ND siguen a su asociado; congelada después del alta", () => {
    const f = fn("trg_fiscal_documents_moneda");
    expect(f).toContain("security definer\nset search_path = public, pg_temp");
    expect(f).toContain("not arca_moneda_flag_on(new.tenant_id)");
    expect(f).toContain("new.mon_id := old.mon_id;");
    const nc = f.slice(f.indexOf("-- NC / ND"));
    expect(nc).toContain("v_assoc.mon_id");
    expect(nc).not.toContain("arca_moneda_flag_on");
    expect(sql).toMatch(/create trigger fiscal_documents_moneda\s+before insert or update of mon_id, mon_fx, mon_cancela/);
    expect(sql).toMatch(/create trigger sales_invoice_currency_guard\s+before insert on sales/);
    expect(sql).toMatch(/create trigger sales_invoice_currency_guard_upd\s+before update of invoice_currency, invoice_fx, invoice_pay_in_currency on sales/);
  });

  it("arca_log_event: copia de la última definición (20270128100000) + 'cotizacion_arca'", () => {
    const before = fnIn(read("20270128100000_fis001_offline_cbte_date.sql"), "arca_log_event");
    const now = fn("arca_log_event");
    expect(now).toContain("v_action not in ('fecha_ajustada', 'cotizacion_arca')");
    const norm = (s: string) =>
      s
        .replace("  -- FIS-013: + 'cotizacion_arca'.\n", "")
        .replace("('fecha_ajustada', 'cotizacion_arca')", "('fecha_ajustada')");
    expect(norm(now)).toBe(before);
  });

  it("grants.expected.json y el manifiesto de roles", () => {
    const by = new Map(grants.functions.map((g) => [g.sig, g]));
    const want: [string, boolean, boolean][] = [
      ["sale_set_invoice_currency(p_sale_id uuid, p_currency text, p_fx numeric, p_pay_in_currency boolean)", true, true],
      ["arca_moneda_flag_on(p_tenant uuid)", false, true],
      ["trg_fiscal_documents_moneda()", false, true],
      ["trg_sales_invoice_currency_guard()", false, false],
      ["arca_log_event(p_doc uuid, p jsonb)", false, true],
    ];
    for (const [sig, auth, secdef] of want) {
      const g = by.get(sig);
      expect(g, sig).toBeDefined();
      expect(g).toMatchObject({ anon: false, authenticated: auth, secdef, config: "search_path=public, pg_temp" });
    }
    expect(RPC_ROLE_MANIFEST[want[0]![0]]).toEqual({ min: "manager" });
  });
});
