// @vitest-environment node
// PAY-21 (ADR-067, adenda 2): la migración 20270207210000 recrea
// _provider_refundable, provider_refund_options, return_sale_v2,
// mp_refund_fallback y acc_sync_sale_return para sumar Payway. Cada copia tiene
// que ser la definición viva (PAY-20, 20270207170000) + sólo lo marcado
// "PAY-21", y la protección contra devolver dos veces tiene que estar en el
// servidor.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REFUND_PROVIDERS } from "@/lib/payments/refundProviders";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270207210000_pay21_devolucion_payway.sql";
const BASE = "20270207170000_pay20_reintegro_medio_original.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);
const base = read(BASE);

const body = (s: string, fn: RegExp) => {
  const i = s.search(fn);
  expect(i, String(fn)).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
// Quita lo agregado por PAY-21: bloques entre marcas, líneas "era:" vuelven a
// su texto original y el resto de las líneas marcadas se van.
const strip = (s: string) =>
  s
    .replace(/[ \t]*-- PAY-21 >>>[\s\S]*?-- <<< PAY-21\n/g, "")
    .split("\n")
    .map((l) => {
      const m = /^(\s*).*-- PAY-21 era: (.*)$/.exec(l);
      return m ? m[1]! + m[2]! : l;
    })
    .filter((l) => !l.includes("PAY-21"))
    .join("\n")
    .replace(/\s+/g, " ");
const norm = (s: string) => s.replace(/\s+/g, " ");

const FNS = [
  "_provider_refundable",
  "provider_refund_options",
  "return_sale_v2",
  "mp_refund_fallback",
  "acc_sync_sale_return",
] as const;

describe("migración PAY-21", () => {
  it.each(FNS)("%s = la de PAY-20 + sólo lo marcado", (name) => {
    const fn = new RegExp(`create or replace function ${name}\\(`);
    const mine = body(sql, fn);
    expect(mine).toContain("PAY-21");
    expect(strip(mine)).toBe(norm(body(base, fn)));
  });

  it.each([...FNS, "provider_refund_partial"])("es la última definición de %s", (name) => {
    // PRD-15 (ADR-312) recrea return_sale_v2 copiando ésta con bloques marcados
    // (tests/unit/prd15DepositoMotivo.test.ts compara la copia).
    const later = readdirSync(DIR).filter(
      (f) =>
        f.endsWith(".sql") &&
        f > MIG &&
        !(name === "return_sale_v2" && f === "20270215100000_prd15_deposito_motivo.sql"),
    );
    for (const f of later) expect(read(f)).not.toMatch(new RegExp(`function (public\\.)?${name}\\(`));
  });

  it("no toca la migración de PAY-20 (inmutable) ni las firmas", () => {
    expect(sql).not.toMatch(/drop function/i);
    expect(sql).toContain(
      "grant execute on function public.return_sale_v2(uuid, jsonb, uuid, text, uuid, uuid[], uuid, uuid, numeric, text) to authenticated;",
    );
    expect(sql).toContain("revoke all on function _provider_refundable(uuid, uuid) from public, anon, authenticated;");
    expect(sql).toContain("grant execute on function provider_refund_options(uuid) to authenticated;");
    expect(sql).toContain("grant execute on function mp_refund_fallback(uuid, text, uuid, uuid) to authenticated;");
    expect(sql).toContain("revoke all on function acc_sync_sale_return(uuid, uuid) from public, anon, authenticated;");
    expect(sql).toContain("grant execute on function provider_refund_partial(text) to authenticated, service_role;");
  });

  it("payway_refunds: RLS por tenant, el negocio sólo lee, una viva por cobro y por pata", () => {
    expect(sql).toContain("alter table payway_refunds enable row level security;");
    expect(sql).toContain("revoke all on payway_refunds from anon, authenticated;");
    expect(sql).toContain("grant select on payway_refunds to authenticated;");
    expect(sql).toMatch(/create policy payway_refunds_select on payway_refunds\s+for select using \(tenant_id = \(select current_tenant_id\(\)\)\);/);
    expect(sql).not.toMatch(/is_internal\(\)/);
    expect(sql).not.toMatch(/create policy payway_refunds_\w+ on payway_refunds\s+for (insert|update|delete|all)/);
    expect(sql).toMatch(/payway_refunds_live_uniq\s+on payway_refunds \(intent_id\) where status in \('requested', 'initiated'\)/);
    expect(sql).toMatch(/payway_refunds_leg_uniq\s+on payway_refunds \(return_refund_id\)/);
  });

  it("lo reintegrable de Payway resta las filas vivas o hechas sin contar dos veces la pata", () => {
    const fn = body(sql, /create or replace function _provider_refundable\(/);
    expect(fn).toContain("from payway_refunds pr, i");
    expect(fn).toContain("pr.status in ('requested', 'initiated', 'refunded')");
    expect(fn).toContain("m.id = pr.return_refund_id");
    expect(fn).toContain("when i.pkey = 'payway' then greatest(round(least(i.amount, i.iamount) - r.pos_refunded - w.payway_refunded, 2), 0)");
  });

  it("el respaldo no paga si una fila de Payway de la pata pudo devolver", () => {
    const fn = body(sql, /create or replace function mp_refund_fallback\(/);
    expect(fn).toContain("v.provider_key in ('talo', 'ualabis', 'dlocalgo', 'payway')");
    expect(fn).toContain("from payway_refunds x where x.return_refund_id = v.id");
    expect(fn).toContain("raise exception 'refund_needs_review'");
  });

  it("return_sale_v2 acepta Payway con el gating del medio en el servidor", () => {
    const fn = body(sql, /create or replace function return_sale_v2\(/);
    expect(fn).toContain("if v_prov not in ('talo', 'ualabis', 'dlocalgo', 'payway') then raise exception 'invalid_refund_provider'");
    expect(fn).toMatch(/tenant_has_feature_for\(v_tenant, v_prov\)/);
    expect(fn).toContain("require_supervisor('reintegro_mp', v_mp, p_sale_id)");
  });

  it("partial del servidor = partial del registro", () => {
    const m = /select coalesce\(p_provider in \(([^)]*)\), false\)/.exec(sql);
    const partial = (m?.[1] ?? "").split(",").map((x) => x.trim().replace(/'/g, ""));
    for (const p of Object.values(REFUND_PROVIDERS)) {
      for (const k of p.intentKeys) expect(partial.includes(k), k).toBe(p.partial);
    }
  });

  it("sale_returns.refund_method y la cuenta contable aceptan Payway", () => {
    expect(sql).toContain(
      "check (refund_method in ('cash', 'store_credit', 'account', 'mercadopago', 'talo', 'ualabis', 'dlocalgo', 'payway'))",
    );
    expect(body(sql, /create or replace function acc_sync_sale_return\(/)).toContain("when 'payway' then '*:payway'");
  });
});
