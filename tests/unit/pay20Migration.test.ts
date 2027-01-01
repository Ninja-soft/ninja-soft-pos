// @vitest-environment node
// PAY-20 (ADR-067, adenda): la migración 20270207170000 recrea return_sale_v2,
// _mp_refund_claim/_finish, mp_refund_fallback y acc_sync_sale_return. Las
// copias tienen que ser las definiciones vivas + sólo lo marcado, y el gating
// tiene que estar en el servidor.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REFUND_PROVIDERS } from "@/lib/payments/refundProviders";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270207170000_pay20_reintegro_medio_original.sql";
const sql = readFileSync(join(DIR, MIG), "utf8").replace(/\r\n/g, "\n");
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");

const body = (s: string, fn: RegExp) => {
  const i = s.search(fn);
  expect(i, String(fn)).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
// Quita lo agregado por PAY-20: bloques entre marcas, líneas "era:" vuelven a
// su texto original y el resto de las líneas marcadas se van.
const strip = (s: string) =>
  s
    .replace(/[ \t]*-- PAY-20 >>>[\s\S]*?-- <<< PAY-20\n/g, "")
    .split("\n")
    .map((l) => {
      const m = /-- PAY-20 era: (.*)$/.exec(l);
      return m ? m[1]! : l;
    })
    .filter((l) => !l.includes("PAY-20"))
    .join("\n")
    .replace(/\s+/g, " ");

describe("migración PAY-20", () => {
  it("return_sale_v2 = la de ADR-093 (20261108600000) + p_refund_provider y bloques marcados", () => {
    const fn = /create or replace function return_sale_v2\(/;
    const base = body(read("20261108600000_perf_f4_create_sale_tenant.sql"), fn).replace(/\s+/g, " ");
    const mine = body(sql, fn);
    expect(base.length).toBeGreaterThan(1000);
    expect(strip(mine)).toBe(base);
    // Lo agregado: gating del medio en el servidor y el tope de cobro completo.
    expect(mine).toContain("p_refund_provider text default null");
    expect(mine).toMatch(/tenant_has_feature_for\(v_tenant, 'reintegro_mp'\)/);
    expect(mine).toMatch(/tenant_has_feature_for\(v_tenant, v_prov\)/);
    expect(mine).toContain("provider_refund_full_only");
    expect(mine).toContain("_provider_refundable(v_tenant, p_mp_payment_id)");
    // El PIN es el de siempre para cualquier medio.
    expect(mine).toContain("require_supervisor('reintegro_mp', v_mp, p_sale_id)");
  });

  it("es la última definición de return_sale_v2 (salvo la copia marcada de PAY-21)", () => {
    // PAY-21 la recrea (copia + 'payway'); tests/unit/pay21Migration.test.ts
    // compara esa copia contra esta.
    const later = readdirSync(DIR).filter(
      (f) => f.endsWith(".sql") && f > MIG &&
        f !== "20270207210000_pay21_devolucion_payway.sql" &&
        // PRD-15 (ADR-312): copia marcada de la de PAY-21.
        f !== "20270215100000_prd15_deposito_motivo.sql",
    );
    for (const f of later) expect(read(f)).not.toMatch(/function (public\.)?return_sale_v2\(/);
  });

  it("reemplaza la firma de 9 argumentos (sin sobrecarga ambigua) con grants explícitos", () => {
    expect(sql).toContain(
      "drop function if exists public.return_sale_v2(uuid, jsonb, uuid, text, uuid, uuid[], uuid, uuid, numeric);",
    );
    expect(sql).toContain(
      "grant execute on function public.return_sale_v2(uuid, jsonb, uuid, text, uuid, uuid[], uuid, uuid, numeric, text) to authenticated;",
    );
    expect(sql).toContain("drop function if exists public._mp_refund_claim(uuid, uuid, uuid);");
    expect(sql).toContain("grant execute on function _mp_refund_claim(uuid, uuid, uuid, text, uuid) to service_role;");
    expect(sql).toContain("revoke all on function _provider_refundable(uuid, uuid) from public, anon, authenticated;");
    expect(sql).toContain("grant execute on function provider_refund_options(uuid) to authenticated;");
  });

  it("el claim sin medio sólo toma filas de Mercado Pago (la Edge mp_refund de siempre)", () => {
    const claim = body(sql, /create or replace function _mp_refund_claim\(/);
    expect(claim).toContain("p_provider is null and v.provider_key not in ('mercadopago', 'mercadopago_point')");
    expect(claim).toContain("'provider_mismatch'");
    // El intent se valida antes de pasar la pata a 'processing'.
    expect(claim.indexOf("'intent_mismatch'")).toBeLessThan(claim.indexOf("set status = 'processing'"));
    // Otro medio trabado: a 'error', no se vuelve a mandar.
    expect(claim).toContain("set status = 'error', error_code = 'stale_processing'");
  });

  it("Talo: lo devuelto incluye talo_refunds de cualquier tipo, sin contar dos veces la pata", () => {
    const fn = body(sql, /create or replace function _provider_refundable\(/);
    expect(fn).toContain("from talo_refunds tr");
    expect(fn).toContain("tr.status in ('requested', 'initiated', 'refunded')");
    expect(fn).toContain("m.id = tr.return_refund_id");
  });

  it("el respaldo no paga si la plata del medio pudo haber salido", () => {
    const fn = body(sql, /create or replace function mp_refund_fallback\(/);
    expect(fn).toContain("raise exception 'refund_needs_review'");
    for (const t of ["talo_refunds", "ualabis_refunds", "dlocalgo_refunds"]) expect(fn).toContain(`from ${t} x where x.return_refund_id = v.id`);
  });

  it("payment_disputes sólo para Mercado Pago", () => {
    const finish = body(sql, /create or replace function _mp_refund_finish\(/);
    expect(finish).toContain("v.provider_key in ('mercadopago', 'mercadopago_point')");
  });

  it("partial del servidor = partial del registro", () => {
    const m = /select coalesce\(p_provider in \(([^)]*)\), false\)/.exec(sql);
    const partial = (m?.[1] ?? "").split(",").map((x) => x.trim().replace(/'/g, ""));
    // Payway lo suma PAY-21 (tests/unit/pay21Migration.test.ts).
    for (const p of Object.values(REFUND_PROVIDERS).filter((x) => x.key !== "payway")) {
      for (const k of p.intentKeys) expect(partial.includes(k), k).toBe(p.partial);
    }
  });

  it("acc_sync_sale_return = la de FIS-014 + la cuenta de cobro de cada medio", () => {
    const fn = /create or replace function acc_sync_sale_return\(/;
    const base = body(read("20270204130000_fis014_reversa_percepciones_devolucion.sql"), fn);
    const mine = body(sql, fn);
    const norm = (s: string) =>
      s
        .replace(/\n\s*when '(talo|ualabis|dlocalgo)' then '\*:\1'/g, "")
        .replace(/case r\.refund_method when 'mercadopago' then 'Reintegro por Mercado Pago'[\s\S]*?else 'Reintegro' end\);/, "case when r.refund_method = 'mercadopago' then 'Reintegro por Mercado Pago' else 'Reintegro' end);")
        .replace(/\s+/g, " ");
    expect(norm(mine)).toBe(norm(base));
    for (const k of ["talo", "ualabis", "dlocalgo"]) expect(mine).toContain(`when '${k}' then '*:${k}'`);
  });

  it("sale_returns.refund_method acepta los medios nuevos", () => {
    expect(sql).toContain("check (refund_method in ('cash', 'store_credit', 'account', 'mercadopago', 'talo', 'ualabis', 'dlocalgo'))");
  });
});
