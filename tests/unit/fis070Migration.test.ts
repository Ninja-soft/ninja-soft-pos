// @vitest-environment node
// FIS-070: la migración 20270208110000 recrea arca_snapshot, libro_iva_data,
// _sale_return_perception_split y report_iva_ventas. Las copias tienen que
// ser las definiciones vivas + sólo lo marcado "FIS-070", con los mismos
// grants, y el reparto SQL tiene que seguir el mismo orden que el worker.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208110000_fis070_nc_parciales_centavos.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

const body = (s: string, fn: RegExp) => {
  const i = s.search(fn);
  expect(i, String(fn)).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
// Quita lo agregado por FIS-070: bloques entre marcas, líneas "era:" vuelven a
// su texto original y el resto de las líneas marcadas se van.
const strip = (s: string) =>
  s
    .replace(/[ \t]*-- FIS-070 >>>[\s\S]*?-- <<< FIS-070\n/g, "")
    .split("\n")
    .map((l) => {
      const m = /-- FIS-070 era: (.*)$/.exec(l);
      return m ? m[1]! : l;
    })
    .filter((l) => !l.includes("FIS-070"))
    .join("\n")
    .replace(/\s+/g, " ");
const norm = (s: string) => s.replace(/\s+/g, " ");
const grants = (s: string, fn: string) =>
  s
    .split("\n")
    .map((l) => l.replace("public.", ""))
    .filter((l) => /^(revoke|grant) /.test(l) && l.includes(` function ${fn}(`));

const COPIES: { fn: string; from: string }[] = [
  { fn: "arca_snapshot", from: "20270207270000_plt53_nc_financiera.sql" },
  { fn: "libro_iva_data", from: "20270207270000_plt53_nc_financiera.sql" },
  { fn: "public._sale_return_perception_split", from: "20270204130000_fis014_reversa_percepciones_devolucion.sql" },
  { fn: "report_iva_ventas", from: "20270204130000_fis014_reversa_percepciones_devolucion.sql" },
];

describe("migración FIS-070 · copias de definiciones vivas", () => {
  for (const { fn, from } of COPIES) {
    const re = new RegExp(`create or replace function ${fn.replace(".", "\\.")}\\(`);
    it(`${fn} = la de ${from} + sólo lo marcado`, () => {
      const base = norm(body(read(from), re));
      const mine = body(sql, re);
      expect(base.length).toBeGreaterThan(200);
      expect(mine).toContain("FIS-070");
      expect(strip(mine)).toBe(base);
    });

    it(`${fn}: mismos grants que en ${from}`, () => {
      const name = fn.replace("public.", "");
      const g = grants(read(from), name);
      expect(g.length).toBeGreaterThan(0);
      expect(grants(sql, name)).toEqual(g);
    });

    it(`${fn}: ${from} es la última definición antes de FIS-070`, () => {
      const name = fn.replace("public.", "");
      const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > from && f !== MIG);
      for (const f of later) expect(read(f), f).not.toMatch(new RegExp(`create or replace function (public\\.)?${name}\\(`));
    });
  }

  it("arca_snapshot y libro_iva_data mandan las devoluciones anteriores del comprobante", () => {
    expect(body(sql, /create or replace function arca_snapshot\(/)).toContain("'prior_credits', _arca_prior_credits(v_doc.id)");
    expect(body(sql, /create or replace function libro_iva_data\(/)).toContain("'prior_credits', _arca_prior_credits(d.id)");
    const prior = body(sql, /create or replace function public\._arca_prior_credits\(/);
    expect(prior).toContain("d.origin = 'return' and d.return_id is not null");
    expect(prior).toContain("_sale_return_prior_totals(d.sale_id, null)");
  });

  it("devoluciones anteriores en el orden del worker (created_at, id) y sólo con total", () => {
    const fn = body(sql, /create or replace function public\._sale_return_prior_totals\(/);
    expect(fn).toContain("array_agg(r.total order by r.created_at, r.id)");
    expect(fn).toContain("r.total > 0");
    expect(fn).toContain("(r.created_at, r.id) < (select me.created_at, me.id");
  });

  it("el reparto de la percepción sigue a scaleBreakdown: lo que queda, sin anteriores como antes", () => {
    const fn = body(sql, /create or replace function public\._sale_return_perception_split\(/);
    expect(fn).toContain("_sale_return_prior_totals(s.id, r.id)");
    expect(fn).toContain("+ v_target <= v_total then");
    expect(fn).toContain("foreach v_p in array v_prior || v_target loop");
    expect(fn).toContain("v_parts := _tax_allocate(v_p, v_rem);");
  });

  it("report_iva_ventas: by_store[].perceptions neto de las reversas", () => {
    const fn = body(sql, /create or replace function report_iva_ventas\(/);
    expect(fn).toContain("select sv.store_id, 0, 0, l.amount, 0 from rtl l join sales sv on sv.id = l.sale_id");
  });

  it("helpers nuevos sólo para service_role", () => {
    for (const fn of ["_sale_return_prior_totals(uuid, uuid)", "_arca_prior_credits(uuid)"]) {
      expect(sql).toContain(`revoke all on function public.${fn} from public, anon, authenticated;`);
      expect(sql).toContain(`grant execute on function public.${fn} to service_role;`);
    }
  });
});
