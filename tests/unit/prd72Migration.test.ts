// @vitest-environment node
// PRD-72 (ADR-264): la migración 20270208180000 recrea sales_report e
// internal_tenant_360 para agrupar por día de Argentina. Cada copia tiene que
// ser su última definición + sólo lo marcado con "-- PRD-72".
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208180000_prd72_reportes_dia_local.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);
const TZ = "'America/Argentina/Buenos_Aires'";

const FNS = [
  { name: "sales_report", base: "20270202160000_sec49d_reports_foreign_store.sql", min: 3000 },
  { name: "internal_tenant_360", base: "20261107100200_ficha_360_negocio.sql", min: 4000 },
] as const;

const body = (s: string, name: string) => {
  const i = s.search(new RegExp(`create or replace function ${name}\\(`));
  expect(i).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
// "-- PRD-72 era: X" vuelve a X; las líneas marcadas "-- PRD-72" se van.
const strip = (s: string) =>
  s
    .split("\n")
    .map((l) => {
      const m = /-- PRD-72 era: (.*)$/.exec(l);
      return m ? m[1]! : l;
    })
    .filter((l) => !l.includes("-- PRD-72"))
    .join("\n")
    .replace(/\s+/g, " ");

describe("migración PRD-72", () => {
  for (const fn of FNS) {
    it(`${fn.name} = su última definición + sólo lo marcado`, () => {
      const base = body(read(fn.base), fn.name).replace(/\s+/g, " ");
      expect(base.length).toBeGreaterThan(fn.min);
      expect(strip(body(sql, fn.name))).toBe(base);
    });

    it(`${fn.name}: la base es la última definición`, () => {
      const re = new RegExp(`function (public\\.)?${fn.name}\\(`);
      const others = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f !== MIG && f > fn.base);
      for (const f of others) expect(read(f), f).not.toMatch(re);
    });
  }

  it("by_day y 'hoy' usan el día de Argentina", () => {
    const sr = body(sql, "sales_report");
    expect(sr).toContain(`select to_char((created_at at time zone ${TZ})::date, 'YYYY-MM-DD') as day,  -- PRD-72`);
    const it360 = body(sql, "internal_tenant_360");
    const day0 = `(date_trunc('day', now() at time zone ${TZ}) at time zone ${TZ})`;
    expect(it360).toContain(`'today_count', count(*) filter (where sa.created_at >= ${day0}),  -- PRD-72`);
    expect(it360).toContain(`'today_total', coalesce(sum(sa.total) filter (where sa.created_at >= ${day0}), 0),  -- PRD-72`);
    // Ninguna línea activa (no comentada) agrupa por el día UTC.
    const active = (s: string) => s.split("\n").filter((l) => !/^\s*--/.test(l)).join("\n");
    expect(active(sr)).not.toMatch(/date_trunc\('day', created_at\)/);
    expect(active(it360)).not.toMatch(/date_trunc\('day', now\(\)\)/);
  });

  it("grants iguales", () => {
    expect(sql).toContain("revoke all on function sales_report(timestamptz, timestamptz, uuid, text, uuid) from public, anon;");
    expect(sql).toContain("grant execute on function sales_report(timestamptz, timestamptz, uuid, text, uuid) to authenticated;");
    expect(sql).toContain("revoke all on function internal_tenant_360(uuid) from public, anon;");
    expect(sql).toContain("grant execute on function internal_tenant_360(uuid) to authenticated;");
    expect(sql).not.toMatch(/grant [^;]* to (anon|public)\b/);
  });
});
