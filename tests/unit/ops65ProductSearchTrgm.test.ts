// @vitest-environment node
// OPS-65 (ADR-276): product_search ('coca' con 20k artículos, 177 ms) no usaba
// el GIN trigram porque el LIKE no es LEAKPROOF y products tiene RLS. La
// consulta pasa a product_search_ids (SECURITY DEFINER, ids de la página) y
// product_search vuelve a leer esas filas con la RLS del que llama. La copia
// tiene que ser la definición anterior (PLT-49) + sólo el cambio de OPS-65.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CASES, PRODUCT_SEARCH_QUERIES, productSearchInner } from "@/scripts/explain-hot.mjs";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270209140000_ops65_product_search_trgm.sql";
const BASE = "20270207220000_plt49_busqueda_sin_acentos.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

/** Desde "create or replace function public.<fn>(" hasta el "$$;" que cierra el cuerpo. */
function fnBody(src: string, fn: string): string {
  const head = `create or replace function public.${fn}(`;
  const start = src.indexOf(head);
  if (start < 0) throw new Error(`sin ${fn}`);
  const end = src.indexOf("\n$$;", start);
  return src.slice(start, end + "\n$$;".length);
}

describe("OPS-65 · product_search con el GIN trigram", () => {
  it("son las últimas definiciones de product_search y product_search_ids", () => {
    const later = readdirSync(DIR)
      .filter((f) => f.endsWith(".sql") && f > MIG)
      .filter((f) => /function\s+(public\.)?product_search(_ids)?\(/i.test(read(f)));
    expect(later).toEqual([]);
    // Entre PLT-49 y OPS-65 nadie redefinió product_search.
    const between = readdirSync(DIR)
      .filter((f) => f.endsWith(".sql") && f > BASE && f < MIG)
      .filter((f) => /function\s+(public\.)?product_search\(/i.test(read(f)));
    expect(between).toEqual([]);
  });

  it("product_search_ids arma el filtro igual que PLT-49 (copia + sólo el cambio de OPS-65)", () => {
    const base = fnBody(read(BASE), "product_search");
    const mine = fnBody(sql, "product_search_ids");
    // Hasta el armado del filtro (inclusive) es la misma función.
    const cut = (src: string, marker: string) => src.slice(0, src.indexOf(marker));
    const baseHead = cut(base, "  return query execute format(");
    const mineHead = cut(mine, "  -- OPS-65: sin palabras, o sin límite, la consulta de siempre.");
    const edits: [string, string][] = [
      ["create or replace function public.product_search(\n", "create or replace function public.product_search_ids(\n"],
      ["returns setof public.products\n", "returns setof uuid\n"],
      ["stable\nset search_path", "stable\nsecurity definer  -- OPS-65: sin RLS, para que el GIN trigram pueda entrar\nset search_path"],
      [
        "  i        int;\n",
        "  i        int;\n" +
          "  -- OPS-65\n" +
          "  v_walk   int := greatest(500, 2 * coalesce(least(p_limit, 1000), 0));  -- filas del paso 1\n" +
          "  v_ids    uuid[] := '{}';\n" +
          "  v_rows   int := 0;\n" +
          "  r        record;\n" +
          "  -- /OPS-65\n",
      ],
    ];
    let expected = baseHead;
    for (const [from, to] of edits) {
      expect(expected).toContain(from);
      expected = expected.replace(from, to);
    }
    expect(mineHead).toBe(expected);
  });

  it("las tres consultas de product_search_ids tienen el filtro, el orden y el límite de antes", () => {
    const base = fnBody(read(BASE), "product_search");
    const mine = fnBody(sql, "product_search_ids");
    // Consulta de PLT-49, sin el select.
    const old = /'select p\.\* (from public\.products p\n[\s\S]*?limit \$3)',\n\s+'purchase', v_filter\n\s+\) using v_t, p_for_sale, v_limit;/.exec(base);
    expect(old).not.toBeNull();
    const norm = (x: string) => x.replace(/\s+/g, " ").trim();
    // a) sin palabras o sin límite: idéntica (select p.id).
    expect(norm(mine)).toContain(norm(`'select p.id ${old![1]}', 'purchase', v_filter ) using v_t, p_for_sale, v_limit;`));
    expect(mine).toContain("if v_filter = '' or v_limit is null then");
    // b) paso 1: mismo where sin el filtro de palabras, que se evalúa como "hit";
    // mismo orden; corta al juntar la página.
    expect(norm(mine)).toContain(
      norm(`'select p.id, (true%s) as hit from public.products p
        where p.tenant_id = $1
          and p.deleted_at is null
          and ($2 is not true or p.usage <> %L)
        order by p.name, p.id
        limit $3',
      v_filter, 'purchase'
    ) using v_t, p_for_sale, v_walk loop`),
    );
    expect(mine).toContain("exit when cardinality(v_ids) >= v_limit;");
    expect(mine).toContain("if cardinality(v_ids) >= v_limit or v_rows < v_walk then");
    // c) paso 2: el where de antes en un CTE materializado, mismo orden y límite.
    expect(norm(mine)).toContain(
      norm(`'with cand as materialized (
       select p.id, p.name from public.products p
        where p.tenant_id = $1
          and p.deleted_at is null
          and ($2 is not true or p.usage <> %L)%s
     )
     select c.id from cand c
      order by c.name, c.id
      limit $3',
    'purchase', v_filter
  ) using v_t, p_for_sale, v_limit;`),
    );
  });

  it("product_search sigue SECURITY INVOKER, misma firma y retorno, y lee las filas con RLS", () => {
    const body = fnBody(sql, "product_search");
    expect(body).toMatch(/^create or replace function public\.product_search\(\n  p_q        text,\n  p_limit    int     default 200,\n  p_for_sale boolean default false\n\)\nreturns setof public\.products\n/);
    expect(body).not.toMatch(/security definer/i);
    expect(body).toContain("v_t     uuid := (select current_tenant_id());");
    // Mismo recorte del límite que antes (1..1000, null = sin límite).
    expect(body).toContain("greatest(1, least(p_limit, 1000))");
    // Lee products (con la RLS del que llama), mismo orden y límite.
    expect(body).toMatch(/select p\.\*\n\s+from products p\n\s+where p\.id = any\(v_ids\)\n\s+order by p\.name, p\.id\n\s+limit v_limit;/);
    // Si la RLS esconde filas de la página, repite sin límite.
    expect(body).toMatch(/if v_limit is not null and v_seen < coalesce\(array_length\(v_ids, 1\), 0\) then\n\s+v_ids := array\(select public\.product_search_ids\(p_q, null, p_for_sale\)\);/);
    // Sin SQL dinámico: nada del usuario entra al texto de una consulta acá.
    expect(body).not.toMatch(/execute/i);
  });

  it("product_search_ids no recibe el negocio: usa current_tenant_id()", () => {
    const body = fnBody(sql, "product_search_ids");
    expect(body).not.toMatch(/p_tenant/);
    expect(body).toContain("v_t      uuid := (select current_tenant_id());");
    expect(body).toContain("where p.tenant_id = $1");
    expect(body).toContain("set search_path = public, pg_temp");
  });

  it("permisos: authenticated y service_role sí, public y anon no", () => {
    for (const fn of ["product_search", "product_search_ids"]) {
      expect(sql).toContain(`revoke all on function public.${fn}(text, int, boolean) from public, anon;`);
      expect(sql).toContain(`grant execute on function public.${fn}(text, int, boolean) to authenticated, service_role;`);
    }
    const grants = JSON.parse(readFileSync(join(__dirname, "..", "..", "supabase", "security", "grants.expected.json"), "utf8")) as {
      functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean }[];
    };
    const fns = grants.functions!;
    const ids = fns.find((f) => f?.sig === "product_search_ids(p_q text, p_limit integer, p_for_sale boolean)");
    expect(ids).toMatchObject({ anon: false, authenticated: true, secdef: true });
    const ps = fns.find((f) => f?.sig === "product_search(p_q text, p_limit integer, p_for_sale boolean)");
    expect(ps).toMatchObject({ anon: false, authenticated: true, secdef: false });
  });

  it("el índice trigram existe con la misma definición de PLT-49, sin CONCURRENTLY", () => {
    const idx =
      /create index if not exists products_search_text_trgm_idx\s+on public\.products using gin \(public\.product_search_text\(name, sku, barcode, plu, tags\) gin_trgm_ops\);/;
    expect(sql).toMatch(idx);
    expect(read(BASE)).toMatch(idx);
    expect(sql.replace(/^--.*$/gm, "")).not.toMatch(/concurrently/i);
  });

  it("explain-hot explica la consulta de product_search_ids sin RLS y cubre los casos nuevos", () => {
    expect(PRODUCT_SEARCH_QUERIES).toEqual(expect.arrayContaining(["coca", "perf", "zzzz", "gaseosa coca"]));
    const inner = CASES.find((c) => c.id === "product_search_coca_inner")!;
    expect(inner.as).toBe("definer");
    expect(inner.sql).toContain("with cand as materialized (\nselect p.id, p.name from public.products p");
    expect(productSearchInner("gaseosa coca")).toContain("like '%gaseosa%'");
    expect(productSearchInner("gaseosa coca")).toContain("like '%coca%'");
    expect(productSearchInner("")).not.toContain("like");
    // "co" y "perf" salen por el paso 1: su consulta interna no es la del trigram.
    expect(CASES.some((c) => c.id === "product_search_perf_inner")).toBe(false);
    expect(CASES.find((c) => c.id === "product_search_perf")?.as).toBe("cashier");
    expect(CASES.find((c) => c.id === "product_search_gaseosa_coca")?.sql).toBe(
      "select * from product_search('gaseosa coca', 50, true)",
    );
  });
});
