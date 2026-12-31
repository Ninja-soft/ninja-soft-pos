// @vitest-environment node
// SEC-54 / SEC-55 (ADR-258): la migración 20270208130000 recrea quote_public_get,
// quote_public_respond y public_catalog_order_status con el chequeo del negocio,
// la feature y el vencimiento del link. Cada copia tiene que ser la última
// definición (SEC-34) + sólo lo marcado.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208130000_sec54_presupuesto_publico_estado.sql";
const BASE = "20270201100000_sec34_public_rpc_rate_limit.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);
const base = read(BASE);

const FNS = {
  quote_public_get: /create or replace function quote_public_get\(/,
  quote_public_respond: /create or replace function quote_public_respond\(/,
  public_catalog_order_status: /create or replace function public_catalog_order_status\(/,
} as const;
type Fn = keyof typeof FNS;

const body = (s: string, fn: Fn) => {
  const i = s.search(FNS[fn]);
  expect(i, fn).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
// Quita los bloques agregados por SEC-54 / SEC-55.
const strip = (s: string) =>
  s
    .replace(/[ \t]*-- SEC-5[45] >>>[\s\S]*?-- <<< SEC-5[45]\n/g, "")
    .replace(/\s+/g, " ");

describe("migración SEC-54 / SEC-55", () => {
  for (const fn of Object.keys(FNS) as Fn[]) {
    it(`${fn} = la de SEC-34 + sólo lo marcado`, () => {
      const orig = body(base, fn).replace(/\s+/g, " ");
      const mine = body(sql, fn);
      expect(orig.length).toBeGreaterThan(1500);
      expect(mine).toMatch(/-- SEC-54 >>>/);
      expect(strip(mine)).toBe(orig);
    });
  }

  it("negocio activo, feature y vencimiento del link en el servidor", () => {
    const get = body(sql, "quote_public_get");
    const resp = body(sql, "quote_public_respond");
    const st = body(sql, "public_catalog_order_status");
    for (const b of [get, resp, st]) {
      expect(b).toContain("t.deleted_at is null and t.status in ('trial', 'active')");
    }
    for (const b of [get, resp]) {
      expect(b).toContain("tenant_has_feature_for(v_q.tenant_id, 'presupuestos')");
      expect(b).toContain("v_q.valid_until + 30 >= _quote_today()");
      expect(b).toContain("v_q.updated_at >= now() - interval '180 days'");
    }
    expect(st).toContain("tenant_has_feature_for(v_o.tenant_id, 'catalogo_pedidos')");
    // Un bloqueo responde igual que un token inexistente.
    expect(get.slice(get.indexOf("-- SEC-54 >>>"), get.indexOf("-- <<< SEC-54"))).toContain("return null;");
    expect(st.slice(st.indexOf("-- SEC-54 >>>"), st.indexOf("-- <<< SEC-54"))).toContain("return null;");
    expect(resp.slice(resp.indexOf("-- SEC-54 >>>"), resp.indexOf("-- <<< SEC-54"))).toContain("v_err := 'quote_not_found';");
  });

  it("SEC-55: sólo se responde un presupuesto enviado", () => {
    const resp = body(sql, "quote_public_respond");
    const block = resp.slice(resp.indexOf("-- SEC-55 >>>"), resp.indexOf("-- <<< SEC-55"));
    expect(block).toContain("elsif v_q.status <> 'sent' then");
    expect(block).toContain("v_err := 'quote_not_found';");
    // Antes de escribir la respuesta.
    expect(resp.indexOf("-- SEC-55 >>>")).toBeLessThan(resp.indexOf("update quotes"));
  });

  it("grants re-declarados iguales", () => {
    expect(sql).toContain("revoke all on function quote_public_get(text) from public;");
    expect(sql).toContain("grant execute on function quote_public_get(text) to anon, authenticated;");
    expect(sql).toContain("revoke all on function quote_public_respond(text, boolean, text, text) from public;");
    expect(sql).toContain("grant execute on function quote_public_respond(text, boolean, text, text) to anon, authenticated;");
    expect(sql).toContain("revoke all on function public_catalog_order_status(text) from public;");
    expect(sql).toContain("grant execute on function public_catalog_order_status(text) to anon, authenticated;");
  });

  it("es la última definición de las tres funciones", () => {
    const re = /function (public\.)?(quote_public_get|quote_public_respond|public_catalog_order_status)\(/;
    // SEC-53 (ADR-260) recrea quote_public_get / quote_public_respond desde
    // esta copia (lo verifica tests/unit/sec53Migration.test.ts).
    const SEC53 = "20270208150000_sec53_presupuesto_token_hash.sql";
    const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > MIG);
    for (const f of later) {
      if (f === SEC53) expect(read(f), f).not.toMatch(/function (public\.)?public_catalog_order_status\(/);
      else expect(read(f), f).not.toMatch(re);
    }
    const between = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > BASE && f < MIG);
    for (const f of between) expect(read(f), f).not.toMatch(re);
  });
});
