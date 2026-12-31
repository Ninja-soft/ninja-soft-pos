// @vitest-environment node
// FIS-012b (ADR-288 · Activación): la migración 20270211140000 recrea
// arca_enqueue_debit_note desde su definición viva (FIS-012) con SÓLO el
// chequeo del flag `arca_debit_notes` (marcado "FIS-012b"), y siembra el flag
// apagado. Mismo SECURITY DEFINER, search_path y grants.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEBIT_NOTE_FLAG } from "@/lib/arca/debitNote";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270211140000_fis012b_nd_flag.sql";
const FROM = "20270211100000_fis012_nota_debito.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

const FN = /create or replace function arca_enqueue_debit_note\(/;
// Desde el create hasta los grants (incluidos): firma, atributos y cuerpo.
const unit = (s: string) => {
  const i = s.search(FN);
  expect(i).toBeGreaterThanOrEqual(0);
  const tail = "grant execute on function arca_enqueue_debit_note(uuid, numeric, text, text) to authenticated;";
  const end = s.indexOf(tail, i);
  expect(end).toBeGreaterThan(i);
  return s.slice(i, end + tail.length);
};
const strip = (s: string) => s.replace(/[ \t]*-- FIS-012b >>>[\s\S]*?-- <<< FIS-012b\n/g, "");
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

describe("migración FIS-012b · flag de la nota de débito", () => {
  it("la RPC = la de FIS-012 + sólo el bloque marcado (atributos y grants idénticos)", () => {
    const base = unit(read(FROM));
    const mine = unit(sql);
    expect(base.length).toBeGreaterThan(2000);
    expect(mine).toContain("-- FIS-012b >>>");
    expect(norm(strip(mine))).toBe(norm(base));
    expect(mine).toContain("security definer\nset search_path = public, pg_temp");
    expect(mine).toContain("revoke all on function arca_enqueue_debit_note(uuid, numeric, text, text) from public, anon;");
  });

  it(`${FROM} es la última definición antes de FIS-012b`, () => {
    const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > FROM && f !== MIG);
    for (const f of later) expect(read(f), f).not.toMatch(/create or replace function (public\.)?arca_enqueue_debit_note\(/);
  });

  it("el bloque: override del negocio → default del catálogo → false; apagado = feature_disabled", () => {
    const block = /-- FIS-012b >>>([\s\S]*?)-- <<< FIS-012b/.exec(unit(sql))![1]!;
    expect(block).toContain("tff.tenant_id = v_tenant and ff.key = 'arca_debit_notes'");
    expect(block).toContain("(select ff.default_enabled from feature_flags ff where ff.key = 'arca_debit_notes')");
    expect(block).toMatch(/false\s*\) then\s*raise exception 'feature_disabled: arca_debit_notes';/);
    expect(block).not.toMatch(/is_internal/);
  });

  it("el chequeo va después del plan y antes de tocar datos", () => {
    const fn = unit(sql);
    const plan = fn.indexOf("feature_not_in_plan: facturacion_afip");
    const flag = fn.indexOf("feature_disabled: arca_debit_notes");
    expect(plan).toBeGreaterThan(0);
    expect(flag).toBeGreaterThan(plan);
    expect(flag).toBeLessThan(fn.indexOf("from sales where id = p_sale_id"));
    expect(flag).toBeLessThan(fn.indexOf("insert into fiscal_documents"));
  });

  it("siembra el flag apagado sin pisar un valor existente", () => {
    expect(sql).toMatch(/insert into feature_flags \(key, description, default_enabled\)\s*values \('arca_debit_notes', '\[per_tenant\][^']*', false\)\s*on conflict \(key\) do nothing;/);
    expect(DEBIT_NOTE_FLAG).toBe("arca_debit_notes");
  });
});
