// @vitest-environment node
// PLT-53 (H168, ADR-254): la migración 20270207270000 recrea arca_snapshot,
// acc_sync_cc_movement, libro_iva_data y security_default_policy. Las copias
// tienen que ser las definiciones vivas + sólo lo marcado "PLT-53", y el
// gating de la NC financiera tiene que estar en el servidor.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270207270000_plt53_nc_financiera.sql";
const FIS070 = "20270208110000_fis070_nc_parciales_centavos.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

const body = (s: string, fn: RegExp) => {
  const i = s.search(fn);
  expect(i, String(fn)).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
// Quita lo agregado por PLT-53: bloques entre marcas, líneas "era:" vuelven a
// su texto original y el resto de las líneas marcadas se van.
const strip = (s: string) =>
  s
    .replace(/[ \t]*-- PLT-53 >>>[\s\S]*?-- <<< PLT-53\n/g, "")
    .split("\n")
    .map((l) => {
      const m = /-- PLT-53 era: (.*)$/.exec(l);
      return m ? m[1]! : l;
    })
    .filter((l) => !l.includes("PLT-53"))
    .join("\n")
    .replace(/\s+/g, " ");
const norm = (s: string) => s.replace(/\s+/g, " ");

const COPIES: { fn: string; from: string }[] = [
  { fn: "arca_snapshot", from: "20270205100000_fis008_snapshot_nro_taken.sql" },
  { fn: "acc_sync_cc_movement", from: "20270117100000_h160_cobros.sql" },
  { fn: "libro_iva_data", from: "20261103100000_libro_iva_digital.sql" },
  { fn: "security_default_policy", from: "20270110100000_h159_caja_pro.sql" },
];

describe("migración PLT-53 · copias de definiciones vivas", () => {
  for (const { fn, from } of COPIES) {
    it(`${fn} = la de ${from} + sólo lo marcado`, () => {
      const re = new RegExp(`create or replace function ${fn}\\(`);
      const base = norm(body(read(from), re));
      const mine = body(sql, re);
      expect(base.length).toBeGreaterThan(200);
      expect(mine).toContain("PLT-53");
      expect(strip(mine)).toBe(base);
    });

    it(`${fn}: ${from} es la última definición antes de PLT-53`, () => {
      // FIS-070 recrea arca_snapshot y libro_iva_data (copia + lo marcado);
      // tests/unit/fis070Migration.test.ts compara esa copia contra ésta.
      const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > from && f !== MIG && f !== FIS070);
      for (const f of later) expect(read(f), f).not.toMatch(new RegExp(`create or replace function (public\\.)?${fn}\\(`));
    });
  }

  it("arca_snapshot: total, fecha y desglose de la nota; la anulación descuenta las NC financieras", () => {
    const fn = body(sql, /create or replace function arca_snapshot\(/);
    expect(fn).toContain("'total', coalesce(v_note.amount, v_sale.total)");
    expect(fn).toContain("'created_at', coalesce(v_note.created_at, v_sale.created_at)");
    expect(fn).toContain("case when v_note.id is not null then v_note.tax_lines else coalesce((");
    expect(fn).toContain("o.origin in ('return', 'financial_credit')");
  });

  it("acc_sync_cc_movement: Devoluciones + IVA DF + percepciones contra Deudores", () => {
    const fn = body(sql, /create or replace function acc_sync_cc_movement\(/);
    expect(fn).toContain("'devoluciones_ventas'");
    expect(fn).toContain("'iva_df'");
    expect(fn).toContain("'percepcion_venta'");
    expect(fn).toContain("acc_line(v_deu, -v_amt, 'Deudores')");
    expect(fn).toContain("elsif m.method = 'rounding' then");
  });

  it("libro_iva_data: la NC sin venta entra (left join y nota)", () => {
    const fn = body(sql, /create or replace function libro_iva_data\(/);
    expect(fn.match(/left join financial_credit_notes n on n\.id = d\.financial_credit_id/g)).toHaveLength(2);
    expect(fn.match(/and \(s\.id is not null or n\.id is not null\)/g)).toHaveLength(2);
    expect(fn).not.toMatch(/\n\s+join sales s on s\.id = d\.sale_id/);
  });

  it("security_default_policy suma credit_note apagada", () => {
    expect(sql).toMatch(/'credit_note',\s+jsonb_build_object\('enabled', false, 'threshold', 0\)\);/);
  });
});

describe("migración PLT-53 · esquema, gating y grants", () => {
  it("fiscal_documents: origin nueva, sale_id opcional sólo para la NC financiera e idempotencia con la nota", () => {
    expect(sql).toContain("check (origin in ('sale', 'return', 'void', 'financial_credit'))");
    expect(sql).toContain("alter table fiscal_documents alter column sale_id drop not null;");
    expect(sql).toContain("check (sale_id is not null or origin = 'financial_credit')");
    expect(sql).toContain("check ((origin = 'financial_credit') = (financial_credit_id is not null))");
    expect(sql).toContain("coalesce(financial_credit_id, '00000000-0000-0000-0000-000000000000'::uuid))");
    // El índice nuevo se crea antes de soltar el viejo.
    expect(sql.indexOf("fiscal_documents_idem_v2_uq")).toBeLessThan(sql.indexOf("drop index if exists fiscal_documents_idem_uq;"));
  });

  it("financial_credit_notes: RLS por negocio, sólo lectura por el Data API, nunca OR is_internal()", () => {
    expect(sql).toContain("alter table financial_credit_notes enable row level security;");
    expect(sql).toContain("revoke all on financial_credit_notes from anon, authenticated;");
    expect(sql).toContain("grant select on financial_credit_notes to authenticated;");
    const policies = [...sql.matchAll(/create policy [\s\S]*?;/g)].map((m) => m[0]);
    expect(policies).toHaveLength(2);
    for (const p of policies) {
      expect(p).not.toMatch(/is_internal\(\)/);
      expect(p).toMatch(/internal_scope\(\)/);
    }
    expect(sql).toContain("tenant_id = (select current_tenant_id())");
  });

  it("la RPC: plan, capacidad en la sucursal, PIN, tope, idempotencia, cuenta corriente, comprobante y auditoría", () => {
    const fn = body(sql, /create or replace function financial_credit_note_create\(/);
    expect(fn).toContain("tenant_has_feature_for(v_tenant, 'cuenta_corriente')");
    expect(fn).toContain("has_capability_at('sales.credit_note', v_store)");
    expect(fn).toContain("'forbidden_capability' using errcode = '42501', detail = 'capability:sales.credit_note'");
    expect(fn).toContain("require_supervisor('credit_note', v_amount, coalesce(p_sale, p_customer))");
    expect(fn).toContain("'amount_exceeds_balance'");
    expect(fn).toContain("'customer_without_account'");
    expect(fn).toContain("'adjust_credit', -v_amount, p_sale, 'Nota de crédito'");
    expect(fn).toContain("account_reconcile(p_customer)");
    expect(fn).toContain("arca_enqueue_financial_credit(v_note)");
    expect(fn).toContain("'financial_credit_note_created'");
    // La capacidad se mira antes de devolver una nota ya hecha.
    expect(fn.indexOf("forbidden_capability")).toBeLessThan(fn.indexOf("return _fcn_result(v_prev.id, true)"));
    // Sin stock: ni movimientos ni devoluciones.
    expect(fn).not.toMatch(/stock_movements|apply_stock|sale_returns \(/);
  });

  it("revisión: anulación bloqueada, tope de devoluciones con notas y orden de bloqueo", () => {
    expect(sql).toContain("raise exception 'sale_has_credit_notes'");
    expect(sql).toContain("before update of status on sales");
    expect(sql).toContain("raise exception 'return_exceeds_credit_balance'");
    expect(sql).toContain("before insert or update of total on sale_returns");
    expect(body(sql, /create or replace function trg_sale_returns_credit_cap\(/)).toContain("from sales s where s.id = new.sale_id for update");
    const fn = body(sql, /create or replace function financial_credit_note_create\(/);
    expect(fn.indexOf("perform 1 from sales where id = p_sale and tenant_id = v_tenant for update")).toBeLessThan(
      fn.indexOf("select * into v_cust from customers"),
    );
    expect(fn).toContain("perform assert_account_active(v_tenant);");
    for (const sig of ["trg_sales_block_void_with_credit_notes()", "trg_sale_returns_credit_cap()"]) {
      expect(sql).toContain(`revoke all on function ${sig} from public, anon, authenticated;`);
    }
  });

  it("grants explícitos: la RPC para authenticated; los internos sólo service_role", () => {
    expect(sql).toContain(
      "revoke all on function financial_credit_note_create(uuid, uuid, numeric, numeric, text, text, uuid) from public, anon;",
    );
    expect(sql).toContain(
      "grant execute on function financial_credit_note_create(uuid, uuid, numeric, numeric, text, text, uuid) to authenticated;",
    );
    for (const sig of ["_fcn_tax_lines(uuid, uuid, numeric, text)", "arca_enqueue_financial_credit(uuid)", "_fcn_result(uuid, boolean)"]) {
      expect(sql).toContain(`revoke all on function ${sig} from public, anon, authenticated;`);
      expect(sql).toContain(`grant execute on function ${sig} to service_role;`);
    }
    expect(sql).toContain("revoke all on function arca_snapshot(uuid) from public, anon, authenticated;");
    expect(sql).toContain("revoke all on function acc_sync_cc_movement(uuid, uuid, boolean) from public, anon, authenticated;");
  });

  it("la NC sin factura sale con la letra de la matriz y el receptor de la ficha; con factura, la de la factura", () => {
    const fn = body(sql, /create or replace function arca_enqueue_financial_credit\(/);
    expect(fn).toContain("arca_cbte_tipo(v_orig.cbte_letter, 'nc')");
    expect(fn).toContain("_arca_blocker(v_n.cbte_letter, v_pv, v_rec, 'financial_credit')");
    expect(fn).toContain("tenant_has_feature_for(v_n.tenant_id, 'facturacion_afip')");
    const create = body(sql, /create or replace function financial_credit_note_create\(/);
    expect(create).toContain("cbte_letter_infer(v_tax ->> 'iva_condition', v_cust.iva_condition");
  });
});
