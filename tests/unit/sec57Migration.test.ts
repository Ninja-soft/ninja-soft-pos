// @vitest-environment node
// SEC-57 (ADR-259): la migración 20270208140000 recrea _api_from_exception,
// api_token_issue y public_product_sheet. Cada copia tiene que ser su última
// definición + sólo lo marcado `-- SEC-57`.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208140000_sec57_api_menores.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

const FNS = [
  { name: "_api_from_exception", re: /create or replace function _api_from_exception\(/, base: "20261109400200_api_publica_auth.sql", any: /function (public\.)?_api_from_exception\(/ },
  { name: "api_token_issue", re: /create or replace function api_token_issue\(/, base: "20261228100000_api_portal_sandbox.sql", any: /function (public\.)?api_token_issue\(/ },
  { name: "public_product_sheet", re: /create or replace function public\.public_product_sheet\(/, base: "20261216100000_etiquetas_pro.sql", any: /function (public\.)?public_product_sheet\(/ },
] as const;

const body = (s: string, re: RegExp) => {
  const i = s.search(re);
  expect(i).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$(function)?\$;/);
  expect(end).toBeGreaterThan(0);
  return s.slice(i, i + end);
};
// Quita lo agregado por SEC-57: bloques entre marcas, la línea "era:" vuelve a
// su texto original y el resto de las líneas marcadas se van.
const strip = (s: string) =>
  s
    .replace(/[ \t]*-- SEC-57 >>>[\s\S]*?-- <<< SEC-57\n/g, "")
    .split("\n")
    .map((l) => {
      const m = /-- SEC-57 era: (.*)$/.exec(l);
      return m ? m[1]! : l;
    })
    .filter((l) => !l.includes("SEC-57"))
    .join("\n")
    .replace(/\s+/g, " ");

describe("migración SEC-57", () => {
  for (const f of FNS) {
    it(`${f.name} = la de ${f.base} + sólo lo marcado`, () => {
      const base = body(read(f.base), f.re).replace(/\s+/g, " ");
      expect(base.length).toBeGreaterThan(500);
      expect(strip(body(sql, f.re))).toBe(base);
    });

    it(`${f.base} es la última definición previa de ${f.name} y ésta es la última`, () => {
      const files = readdirSync(DIR).filter((x) => x.endsWith(".sql"));
      for (const x of files.filter((x) => x > f.base && x !== MIG)) expect(read(x), x).not.toMatch(f.any);
    });
  }

  it("errores de datos: código estable, sin el texto del error SQL", () => {
    const fe = body(sql, FNS[0].re);
    const live = fe.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
    expect(live).not.toMatch(/p_message,\s*200/);
    expect(live).not.toMatch(/\|\|\s*(left\()?p_message/);
    expect(live).toContain("'reason'");
    expect(live).toContain("'sqlstate', p_state");
    expect(fe).toMatch(/\nimmutable\n/);
  });

  it("token: límite por client_id antes de buscarlo y 401 único sin rate", () => {
    const ti = body(sql, FNS[1].re);
    const live = ti.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
    expect(live.indexOf("_public_rate_hit('api_token_issue'")).toBeGreaterThan(0);
    expect(live.indexOf("_public_rate_hit('api_token_issue'")).toBeLessThan(live.indexOf("from api_clients c"));
    // El secreto se valida antes del límite por cliente.
    expect(live.indexOf("v_secret_hash is distinct from v_client.secret_hash")).toBeLessThan(live.indexOf("_api_rate_hit("));
    // Ningún 401 lleva `rate`.
    for (const l of live.split("\n").filter((x) => x.includes("'invalid_client'"))) expect(l).not.toContain("rate");
    expect(live.match(/'invalid_client'/g)).toHaveLength(1);
  });

  it("ficha: exige catalogo_publico y excluye insumos; sigue STABLE", () => {
    const ps = body(sql, FNS[2].re);
    expect(ps).toContain("tenant_has_feature_for(t.id, 'catalogo_publico')");
    expect(ps).toContain("coalesce(p.usage, 'both') <> 'purchase'");
    expect(ps).toMatch(/\nstable\n/);
  });

  it("grants y firmas re-declarados iguales", () => {
    expect(sql).toContain("revoke all on function _api_from_exception(text, text, text) from public, anon, authenticated;");
    expect(sql).toContain("revoke all on function api_token_issue(text, text, text) from public, authenticated;");
    expect(sql).toContain("grant execute on function api_token_issue(text, text, text) to anon;");
    expect(sql).toContain("revoke all on function public.public_product_sheet(text, uuid) from public;");
    expect(sql).toContain("grant execute on function public.public_product_sheet(text, uuid) to anon, authenticated;");
    expect(sql).toContain("create or replace function _api_from_exception(p_state text, p_message text, p_detail text)");
    expect(sql).toContain("create or replace function api_token_issue(p_client_id text, p_client_secret text, p_scope text default null)");
    expect(sql).toContain("create or replace function public.public_product_sheet(p_slug text, p_product uuid)");
  });
});
