// @vitest-environment node
// Logística · autorización NULL-safe: la migración 20270207310000 recrea
// route_detail, route_items y route_positions_push. Las copias tienen que ser
// las últimas definiciones + sólo las líneas marcadas "-- FIX null-auth", y la
// condición de acceso no puede quedar NULL (hoja sin acompañante).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270207310000_fix_logistica_null_autorizacion.sql";
const read = (f: string) =>
  readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

const body = (s: string, fn: RegExp) => {
  const i = s.search(fn);
  expect(i, String(fn)).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
// Las líneas "era:" vuelven a su texto original.
const strip = (s: string) =>
  s
    .split("\n")
    .map((l) => {
      const m = /-- FIX null-auth era: (.*)$/.exec(l);
      return m ? m[1]! : l;
    })
    .join("\n")
    .replace(/\s+/g, " ");
const norm = (s: string) => s.replace(/\s+/g, " ");

const CASES = [
  {
    fn: "route_detail",
    src: "20261230100000_logistica_l2_flota.sql",
    fixed: true,
  },
  {
    fn: "route_items",
    src: "20270103100000_logistica_l5_expedicion.sql",
    fixed: true,
  },
  {
    fn: "route_positions_push",
    src: "20270102100000_logistica_l3_mapa.sql",
    fixed: false,
  },
] as const;

describe("migración FIX null-auth (logística)", () => {
  for (const c of CASES) {
    it(`${c.fn} = la de ${c.src.slice(0, 14)} + sólo lo marcado`, () => {
      const re = new RegExp(`create or replace function public\\.${c.fn}\\(`);
      const base = body(read(c.src), re);
      const mine = body(sql, re);
      expect(base.length).toBeGreaterThan(500);
      expect(strip(mine)).toBe(norm(base));
      if (c.fixed) {
        expect(mine.match(/-- FIX null-auth era:/g)).toHaveLength(2);
        // Toda la condición dentro de coalesce(..., false).
        expect(
          norm(mine.replace(/ *-- FIX null-auth era:.*$/gm, "")),
        ).toContain(
          "if not coalesce(((v_r.driver_user_id = auth.uid() or v_r.helper_user_id = auth.uid()) and member_has_capability(v_tenant, 'logistics.deliver')) or member_has_capability(v_tenant, 'logistics.view'), false) then",
        );
      } else {
        expect(mine).not.toContain("FIX null-auth");
        expect(mine).toContain(
          "if not coalesce(v_r.driver_user_id = auth.uid() or v_r.helper_user_id = auth.uid(), false) then",
        );
      }
      // Misma forma: security definer y search_path fijo.
      expect(mine).toContain(
        "security definer\nset search_path = public, pg_temp",
      );
    });

    it(`${c.fn}: no hay definiciones posteriores fuera de esta migración`, () => {
      const later = readdirSync(DIR).filter(
        (f) => f.endsWith(".sql") && f > MIG,
      );
      for (const f of later)
        expect(read(f)).not.toMatch(
          new RegExp(`function (public\\.)?${c.fn}\\(`),
        );
      const between = readdirSync(DIR).filter(
        (f) => f.endsWith(".sql") && f > c.src && f < MIG,
      );
      for (const f of between)
        expect(read(f), f).not.toMatch(
          new RegExp(`function (public\\.)?${c.fn}\\(`),
        );
    });
  }

  it("re-declara los grants de siempre", () => {
    for (const sig of [
      "route_detail(uuid)",
      "route_items(uuid)",
      "route_positions_push(uuid, jsonb)",
    ]) {
      expect(sql).toContain(
        `revoke all on function public.${sig} from public, anon;`,
      );
      expect(sql).toContain(
        `grant execute on function public.${sig} to authenticated;`,
      );
    }
  });

  it("ninguna función de la migración deja el acceso del repartidor sin coalesce", () => {
    const conds = [...sql.matchAll(/\bif not\b([\s\S]*?)\bthen\b/g)].map(
      (m) => m[1]!,
    );
    for (const c of conds.filter((x) => /= auth\.uid\(\)/.test(x)))
      expect(c).toMatch(/^\s*coalesce\(/);
  });
});
