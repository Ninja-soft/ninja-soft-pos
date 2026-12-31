// @vitest-environment node
// OPS-64 (ADR-275): auditoría de H3 (OPS-44). Funciones SECURITY INVOKER que
// filtran ventas, pagos, caja o renglones con rangos de fecha bajo RLS. La
// única es top_products; su costo no era el rango sino current_tenant_id()
// evaluado por fila. La copia nueva es la definición anterior + sólo el
// subselect, y el guard de abajo avisa si aparece otra función así.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CASES, topProductsInner } from "@/scripts/explain-hot.mjs";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270209130000_ops64_rangos_fecha.sql";
const BASE = "20260531090000_top_products.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);
const MIGRATIONS = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();

function fnDef(src: string): string {
  const start = src.indexOf("create or replace function top_products(");
  if (start < 0) throw new Error("sin top_products");
  const end = src.indexOf("$$;", src.indexOf("as $$", start) + 5);
  return src.slice(start, end + 3);
}

type Fn = { file: string; head: string; body: string };

/** Última definición de cada función de public (por nombre) en las migraciones. */
function latestFunctions(): Map<string, Fn> {
  const latest = new Map<string, Fn>();
  for (const f of MIGRATIONS) {
    const src = read(f);
    const re = /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?"?(\w+)"?\s*\(/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const rest = src.slice(m.index);
      const tag = /\bas\s+(\$\w*\$)/i.exec(rest);
      if (!tag) continue;
      const b0 = tag.index + tag[0].length;
      const b1 = rest.indexOf(tag[1]!, b0);
      const end = rest.indexOf(";", b1 + tag[1]!.length);
      latest.set(m[1]!.toLowerCase(), { file: f, head: rest.slice(0, tag.index) + rest.slice(b1, end), body: rest.slice(b0, b1) });
    }
  }
  return latest;
}

const TABLES = /\b(sales|payments|cash_movements|cash_shifts|sale_items)\b/i;
// Comparación contra una expresión de fecha (no un parámetro ni un literal):
// "x >= current_date", "x > now() - interval", "x >= date_trunc(...)",
// "current_date - 30", "now() + interval".
const DATE_RANGE =
  /(?:>=?|<=?|\bbetween)\s*\(?\s*(?:current_date|now\(\)|current_timestamp|localtimestamp|clock_timestamp\(\)|date_trunc\s*\()|(?:current_date|now\(\)|current_timestamp)\s*[-+]/i;

describe("OPS-64 · rangos de fecha en funciones INVOKER bajo RLS", () => {
  it("la única función INVOKER que filtra esas tablas por un rango de fecha es top_products (medida)", () => {
    const hits = [...latestFunctions()]
      .filter(([, d]) => !/security\s+definer/i.test(d.head))
      .filter(([, d]) => TABLES.test(d.body) && DATE_RANGE.test(d.body))
      .map(([name, d]) => `${name} (${d.file})`);
    // Si aparece otra: medirla con un caso de scripts/explain-hot.mjs (como
    // cajero y como dueño) antes de sumarla acá (docs/perf/…, §6).
    expect(hits).toEqual([`top_products (${MIG})`]);
  });

  it("es la última definición de top_products", () => {
    const later = MIGRATIONS.filter((f) => f > MIG).filter((f) => /function\s+(public\.)?top_products\(/i.test(read(f)));
    expect(later).toEqual([]);
  });

  it("la copia es la definición anterior + sólo current_tenant_id() en subselect", () => {
    const base = fnDef(read(BASE));
    const mine = fnDef(sql);
    const from = "  where p.tenant_id = current_tenant_id()\n";
    const to = "  where p.tenant_id = (select current_tenant_id())  -- OPS-64: una vez, no por fila\n";
    expect(base).toContain(from);
    expect(mine).toBe(base.replace(from, to));
    // Mismo rango, mismo lenguaje, misma seguridad.
    expect(mine).toContain("and s.created_at > now() - interval '60 days'");
    expect(mine).toMatch(/language sql\nstable\nsecurity invoker\nset search_path = public, pg_temp\n/);
  });

  it("mantiene permisos: authenticated sí, public y anon no", () => {
    expect(sql).toContain("revoke execute on function top_products(int) from public, anon;");
    expect(sql).toContain("grant  execute on function top_products(int) to authenticated;");
  });

  it("explain-hot mide la RPC y la consulta interna previa y nueva, como cajero y dueño", () => {
    const byId = (id: string) => CASES.find((c) => c.id === id);
    for (const as of ["cashier", "owner"] as const) {
      expect(byId(`top_products_${as}`)).toMatchObject({ as, sql: "select * from top_products(12)" });
      expect(byId(`top_products_${as}_inner`)?.sql).toContain("p.tenant_id = (select current_tenant_id())");
      expect(byId(`top_products_${as}_inner_prev`)?.sql).toMatch(/p\.tenant_id = current_tenant_id\(\)\n/);
      expect(byId(`top_products_${as}_inner_prev_literal`)?.sql).toMatch(/s\.created_at > '\d{4}-\d\d-\d\dT[\d:.]+Z'::timestamptz/);
    }
    // La consulta interna nueva es el cuerpo de la función (salvo el límite).
    const body = fnDef(sql);
    for (const line of topProductsInner().split("\n").slice(0, -1)) {
      expect(body.replace(/\s+--.*$/gm, "").replace(/\s+/g, " ")).toContain(line.trim().replace(/\s+/g, " "));
    }
  });

  it("seed-perf carga sale_items para top_products", () => {
    const seed = readFileSync(join(__dirname, "..", "..", "supabase", "seed-perf.sql"), "utf8");
    expect(seed).toContain("insert into public.sale_items (tenant_id, sale_id, product_id");
    expect(seed).toContain("alter table public.sale_items disable trigger user;");
    expect(seed).toContain("alter table public.sale_items enable trigger user;");
    expect(seed).toContain("analyze public.sale_items;");
  });
});
