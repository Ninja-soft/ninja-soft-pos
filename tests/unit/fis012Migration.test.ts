// @vitest-environment node
// FIS-012 (ADR-288): la migración 20270211100000 recrea arca_document_retry y
// trg_ml_fiscal_status. Las copias tienen que ser las definiciones vivas + sólo
// lo marcado "FIS-012", y el gating de la nota de débito tiene que estar en el
// servidor (guard de rol y plan antes que los datos).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270211100000_fis012_nota_debito.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

const body = (s: string, fn: RegExp) => {
  const i = s.search(fn);
  expect(i, String(fn)).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
const strip = (s: string) =>
  s
    .replace(/[ \t]*-- FIS-012 >>>[\s\S]*?-- <<< FIS-012\n/g, "")
    .split("\n")
    .map((l) => {
      const m = /-- FIS-012 era: (.*)$/.exec(l);
      return m ? m[1]! : l;
    })
    .filter((l) => !l.includes("FIS-012"))
    .join("\n")
    .replace(/\s+/g, " ");
const norm = (s: string) => s.replace(/\s+/g, " ");

const COPIES: { fn: string; from: string }[] = [
  { fn: "arca_document_retry", from: "20261101100100_arca_facturacion.sql" },
  { fn: "trg_ml_fiscal_status", from: "20261208100200_ml_facturacion.sql" },
];

describe("migración FIS-012 · copias de definiciones vivas", () => {
  for (const { fn, from } of COPIES) {
    it(`${fn} = la de ${from} + sólo lo marcado`, () => {
      const re = new RegExp(`create or replace function ${fn}\\(`);
      const base = norm(body(read(from), re));
      const mine = body(sql, re);
      expect(base.length).toBeGreaterThan(200);
      expect(mine).toContain("FIS-012");
      expect(strip(mine)).toBe(base);
    });

    it(`${fn}: ${from} es la última definición antes de FIS-012`, () => {
      const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > from && f !== MIG);
      for (const f of later) expect(read(f), f).not.toMatch(new RegExp(`create or replace function (public\\.)?${fn}\\(`));
    });
  }

  it("el reproceso deja a la ND como ND (no la pasa a NC)", () => {
    const fn = body(sql, /create or replace function arca_document_retry\(/);
    expect(fn).toContain("when origin = 'debit' then 'nd'");
  });

  it("la ND no se sube a Mercado Libre", () => {
    const fn = body(sql, /create or replace function trg_ml_fiscal_status\(/);
    expect(fn).toMatch(/if new\.origin = 'debit' then\s+return null;/);
  });
});

describe("migración FIS-012 · esquema, gating, auditoría y grants", () => {
  it("fiscal_documents: origin 'debit', motivo y clave, idempotencia sin las ND", () => {
    expect(sql).toContain("check (origin in ('sale', 'return', 'void', 'financial_credit', 'debit'))");
    expect(sql).toContain("add column if not exists debit_reason text");
    expect(sql).toContain("add column if not exists debit_key text");
    expect(sql).toMatch(/\(origin = 'debit'\) = \(debit_reason is not null and debit_key is not null and assoc_document_id is not null/);
    expect(sql).toContain("where status <> 'cancelado' and origin <> 'debit';");
    expect(sql).toContain("on fiscal_documents (tenant_id, debit_key) where debit_key is not null;");
    // El índice nuevo se crea antes de soltar el viejo.
    expect(sql.indexOf("fiscal_documents_idem_v3_uq")).toBeLessThan(sql.indexOf("drop index if exists fiscal_documents_idem_v2_uq;"));
  });

  it("la RPC: rol y plan antes que los datos, factura aprobada, tipo ND con la letra de la factura, auditada", () => {
    const fn = body(sql, /create or replace function arca_enqueue_debit_note\(/);
    expect(fn).toContain("security definer");
    expect(fn).toContain("set search_path = public, pg_temp");
    expect(fn).toContain("if not coalesce(arca_can_manage(), false) then");
    expect(fn).toContain("tenant_has_feature_for(v_tenant, 'facturacion_afip')");
    expect(fn).toContain("user_can_access_store(v_sale.store_id)");
    expect(fn).toContain("'invoice_not_approved'");
    expect(fn).toContain("arca_cbte_tipo(v_inv.cbte_letter, 'nd')");
    expect(fn).toContain("'arca_debit_note_enqueued'");
    expect(fn).toContain("insert into audit_logs");
    expect(fn).not.toMatch(/is_internal\(\)/);
    // Guard primero: el rol y el plan se miran antes de leer la venta.
    expect(fn.indexOf("arca_can_manage()")).toBeLessThan(fn.indexOf("from sales"));
    expect(fn.indexOf("facturacion_afip")).toBeLessThan(fn.indexOf("from sales"));
  });

  it("grants: la RPC sólo para authenticated; el trigger para nadie", () => {
    expect(sql).toContain("revoke all on function arca_enqueue_debit_note(uuid, numeric, text, text) from public, anon;");
    expect(sql).toContain("grant execute on function arca_enqueue_debit_note(uuid, numeric, text, text) to authenticated;");
    expect(sql).toContain("revoke all on function trg_sales_block_void_with_debit_notes() from public, anon, authenticated;");
    const g = JSON.parse(readFileSync(join(__dirname, "..", "..", "supabase", "security", "grants.expected.json"), "utf8")) as {
      functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean }[];
    };
    const by = new Map(g.functions.map((f) => [f.sig, f]));
    expect(by.get("arca_enqueue_debit_note(p_sale_id uuid, p_amount numeric, p_reason text, p_idempotency_key text)")).toMatchObject({
      anon: false,
      authenticated: true,
      secdef: true,
    });
    expect(by.get("trg_sales_block_void_with_debit_notes()")).toMatchObject({ anon: false, authenticated: false, secdef: true });
  });

  it("una venta con ND vigente no se anula", () => {
    expect(sql).toContain("raise exception 'sale_has_debit_notes'");
    expect(sql).toContain("create trigger sales_block_void_with_debit_notes before update of status on sales");
  });
});
