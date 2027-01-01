// @vitest-environment node
// FIS-015 (ADR-307): la migración 20270213130000 siembra el flag `arca_fce`
// apagado, exige el flag en las RPC antes de escribir (feature_disabled), deja
// los atributos de seguridad (SECURITY DEFINER + search_path, revoke de anon),
// y su tabla de tipos coincide con FCE_TIPOS / _arca_fce_applies del worker.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FCE_TIPOS } from "@/supabase/functions/_shared/arca/comprobante";
import { RPC_ROLE_MANIFEST } from "../fixtures/rpcRoleManifest";

const ROOT = join(__dirname, "..", "..");
const sql = readFileSync(join(ROOT, "supabase", "migrations", "20270213130000_fis015_fce.sql"), "utf8").replace(/\r\n/g, "\n");
const grants = JSON.parse(readFileSync(join(ROOT, "supabase", "security", "grants.expected.json"), "utf8")) as {
  functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean; config: string }[];
};

const fn = (name: string) => {
  const i = sql.indexOf(`create or replace function ${name}(`);
  expect(i, name).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf("\n$$;", i);
  expect(end, name).toBeGreaterThan(i);
  return sql.slice(i, end);
};

const RPCS = ["arca_fce_settings_save", "customer_set_fce_obligado"];

describe("migración FIS-015 · FCE MiPyME", () => {
  it("siembra el flag apagado y el mínimo sin configurar, sin pisar valores", () => {
    expect(sql).toMatch(/insert into feature_flags \(key, description, default_enabled\)\s*values \('arca_fce', '\[per_tenant\][^']*', false\)\s*on conflict \(key\) do nothing;/);
    expect(sql).toMatch(/insert into tax_parameters \(key, valid_from, value, note\)\s*values \('fce_min_amount', '2000-01-01', 0,/);
    expect(sql).toMatch(/fce_enabled\s+boolean not null default false/);
  });

  it("el flag: override del negocio → default del catálogo → false", () => {
    const f = fn("arca_fce_flag_on");
    expect(f).toContain("tff.tenant_id = p_tenant and ff.key = 'arca_fce'");
    expect(f).toContain("(select ff.default_enabled from feature_flags ff where ff.key = 'arca_fce')");
    expect(f).not.toMatch(/is_internal/);
  });

  for (const name of RPCS) {
    it(`${name}: SECURITY DEFINER, guard y flag antes de tocar datos`, () => {
      const f = fn(name);
      expect(f).toContain("security definer\nset search_path = public, pg_temp");
      const forb = f.indexOf("raise exception 'forbidden'");
      const plan = f.indexOf("feature_not_in_plan: facturacion_afip");
      const flag = f.indexOf("raise exception 'feature_disabled: arca_fce'");
      expect(forb).toBeGreaterThan(0);
      expect(plan).toBeGreaterThan(forb);
      expect(flag).toBeGreaterThan(plan);
      for (const w of ["insert into", "update ", "for update"]) {
        const at = f.indexOf(w);
        if (at >= 0) expect(at, w).toBeGreaterThan(flag);
      }
      expect(f).toContain("insert into audit_logs");
      expect(sql).toMatch(new RegExp(`revoke all on function ${name}\\([^)]*\\) from public, anon;`));
      expect(sql).toMatch(new RegExp(`grant execute on function ${name}\\([^)]*\\) to authenticated;`));
    });
  }

  it("arca_fce_cbte_tipo = FCE_TIPOS del worker", () => {
    const f = fn("arca_fce_cbte_tipo");
    for (const [letter, m] of Object.entries(FCE_TIPOS)) {
      expect(f).toContain(`when '${letter}' then case p_kind when 'factura' then ${m.factura} when 'nd' then ${m.nd} when 'nc' then ${m.nc} end`);
    }
  });

  it("_arca_fce_applies pide lo mismo que fceApplies", () => {
    const f = fn("_arca_fce_applies");
    for (const c of ["p_flag and p_enabled", "p_cbu ~ '^[0-9]{22}$'", "p_letter in ('A', 'B', 'C')", "p_doc_tipo = 80", "p_obligado", "p_min > 0", "p_amount >= p_min"]) {
      expect(f).toContain(c);
    }
  });

  it("el trigger: flag y switch para la factura; NC/ND siguen a su FCE; la decisión no cambia", () => {
    const f = fn("trg_fiscal_documents_fce");
    expect(f).toContain("security definer\nset search_path = public, pg_temp");
    expect(f).toContain("not v_set.fce_enabled or not arca_fce_flag_on(new.tenant_id)");
    expect(f).toContain("tax_param_for(new.tenant_id, 'fce_min_amount'");
    expect(f).toContain("v_assoc.fce");
    expect(f).toContain("new.fce_anulacion := false;");
    expect(f).toContain("new.fce := old.fce;");
    // La NC/ND no depende del flag de hoy.
    const nc = f.slice(f.indexOf("-- NC / ND"));
    expect(nc).not.toContain("arca_fce_flag_on");
    expect(sql).toMatch(/create trigger fiscal_documents_fce\s+before insert or update of cbte_tipo, cbte_letter, fce,/);
    expect(sql).toMatch(/create trigger customers_fce_guard\s+before insert or update of fce_obligado on customers/);
  });

  it("grants.expected.json y el manifiesto de roles", () => {
    const by = new Map(grants.functions.map((g) => [g.sig, g]));
    const want: [string, boolean, boolean][] = [
      ["arca_fce_settings_save(p_enabled boolean, p_cbu text, p_alias text, p_transfer text, p_payment_days integer, p_min_amount numeric, p_min_from date)", true, true],
      ["customer_set_fce_obligado(p_customer_id uuid, p_obligado boolean)", true, true],
      ["arca_fce_get()", true, true],
      ["arca_fce_flag_on(p_tenant uuid)", false, true],
      ["trg_fiscal_documents_fce()", false, true],
      ["arca_fce_cbte_tipo(p_letter text, p_kind text)", true, false],
      ["_cbu_valid(p text)", false, false],
    ];
    for (const [sig, auth, secdef] of want) {
      const g = by.get(sig);
      expect(g, sig).toBeDefined();
      expect(g).toMatchObject({ anon: false, authenticated: auth, secdef, config: "search_path=public, pg_temp" });
    }
    expect(RPC_ROLE_MANIFEST[want[0]![0]]).toEqual({ min: "manager" });
    expect(RPC_ROLE_MANIFEST[want[1]![0]]).toEqual({ min: "manager" });
  });
});
