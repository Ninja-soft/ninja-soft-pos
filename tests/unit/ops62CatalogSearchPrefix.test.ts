// @vitest-environment node
// OPS-62 (ADR-274): catalog_search con 1 o 2 caracteres busca por prefijo del
// título con un btree text_pattern_ops sobre lower(titulo), en vez del seq scan
// de "titulo ilike '%co%'". Con 3 o más caracteres sigue el trigram. La copia
// de la función tiene que ser la última definición (20261115200000) + sólo el
// cambio de OPS-62.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CASES, catalogTitleCondition } from "@/scripts/explain-hot.mjs";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270209120000_ops62_catalog_search_prefijo.sql";
const BASE = "20261115200000_catalogo_sin_ean.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

function fnBody(src: string, re: RegExp): string {
  const m = re.exec(src);
  if (!m) throw new Error(`sin ${re}`);
  const end = src.indexOf("$function$;", m.index);
  return src.slice(m.index, end + "$function$;".length);
}

const NEW_HEAD = /create or replace function public\.catalog_search\(/;
const BASE_HEAD = /create function public\.catalog_search\(/;

describe("OPS-62 · catalog_search por prefijo con 1 o 2 caracteres", () => {
  it("crea el btree text_pattern_ops sobre lower(titulo), idempotente y sin CONCURRENTLY", () => {
    expect(sql).toMatch(
      /create index if not exists catalog_items_titulo_lower_prefix_idx\s+on public\.catalog_items \(lower\(titulo\) text_pattern_ops\);/,
    );
    // Las migraciones corren en una transacción: CONCURRENTLY rompería.
    expect(sql.replace(/^--.*$/gm, "")).not.toMatch(/concurrently/i);
    // El script de prod lo crea antes con CONCURRENTLY (misma definición).
    const prod = readFileSync(join(__dirname, "..", "..", "scripts", "prod-indexes-concurrently.sql"), "utf8");
    expect(prod).toMatch(
      /create index concurrently if not exists catalog_items_titulo_lower_prefix_idx\s+on public\.catalog_items \(lower\(titulo\) text_pattern_ops\);/,
    );
  });

  it("es la última definición de catalog_search", () => {
    const later = readdirSync(DIR)
      .filter((f) => f.endsWith(".sql") && f > MIG)
      .filter((f) => /function\s+(public\.)?catalog_search\(/i.test(read(f)));
    expect(later).toEqual([]);
  });

  it("la copia es la definición anterior + sólo el cambio de OPS-62", () => {
    const base = fnBody(read(BASE), BASE_HEAD).replace(BASE_HEAD, "create or replace function public.catalog_search(");
    const mine = fnBody(sql, NEW_HEAD);
    const edits: [string, string][] = [
      ["  v_eans   text[];\n", "  v_eans   text[];\n  v_title  text;  -- OPS-62: condición sobre el título según el largo\n"],
      [
        "  v_like := '%' || replace(replace(v_q, '%', '\\%'), '_', '\\_') || '%';\n",
        "  -- OPS-62 (ADR-274): con 1 o 2 caracteres no hay trigramas completos y el\n" +
          "  -- GIN no entra; se busca por prefijo del título con el btree\n" +
          "  -- text_pattern_ops sobre lower(titulo). Con 3 o más, substring por trigram.\n" +
          "  if char_length(v_q) < 3 then\n" +
          "    v_like  := lower(replace(replace(v_q, '%', '\\%'), '_', '\\_')) || '%';\n" +
          "    v_title := 'lower(i.titulo) like $2';\n" +
          "  else\n" +
          "    v_like  := '%' || replace(replace(v_q, '%', '\\%'), '_', '\\_') || '%';\n" +
          "    v_title := 'i.titulo ilike $2';\n" +
          "  end if;\n" +
          "  -- /OPS-62\n",
      ],
      [
        "  -- el trigram, \"ean = any\" la unique (ean, store_scope) y el código de la\n" +
          "  -- tienda la unique parcial (store_scope, codigo_tienda) where ean is null).\n" +
          "  return query execute\n",
        "  -- el trigram, \"lower(titulo) like 'co%'\" el btree de prefijo, \"ean = any\" la\n" +
          "  -- unique (ean, store_scope) y el código de la tienda la unique parcial\n" +
          "  -- (store_scope, codigo_tienda) where ean is null). v_title es una de las dos\n" +
          "  -- constantes de arriba: nada del usuario entra al texto de la consulta.\n" +
          "  return query execute format(\n",
      ],
      ["       where (i.titulo ilike $2\n", "       where (%s\n"],
      [
        "             o.disponible, o.updated_at as o_upd\n        from catalog_items i\n",
        "             o.disponible, o.updated_at as o_upd, i.titulo  -- OPS-62\n        from catalog_items i\n",
      ],
      [
        "                c.disponible desc, c.o_upd desc, c.offer_id desc\n    )\n",
        "                c.disponible desc, c.o_upd desc, c.offer_id desc\n" +
          "    ), top as (\n" +
          "      -- OPS-62: orden y página sobre los candidatos (el título ya viene en\n" +
          "      -- cand); la ficha completa se lee sólo para las filas de la página.\n" +
          "      select pk.* from picked pk\n" +
          "       order by pk.disponible desc, pk.titulo, pk.offer_id\n" +
          "       limit $4 offset $5\n" +
          "    )\n",
      ],
      [
        "      from picked p\n      join catalog_items i on i.id = p.item_id\n" +
          "     order by p.disponible desc, i.titulo, p.offer_id\n     limit $4 offset $5\n    $q$\n",
        "      from top p\n      join catalog_items i on i.id = p.item_id\n" +
          "     order by p.disponible desc, p.titulo, p.offer_id\n    $q$, v_title)\n",
      ],
    ];
    let expected = base;
    for (const [from, to] of edits) {
      expect(expected).toContain(from);
      expected = expected.replace(from, to);
    }
    expect(mine).toBe(expected);
  });

  it("el único %s de format es la condición del título (los patrones van por USING)", () => {
    const q = /format\(\n\s+\$q\$([\s\S]*?)\$q\$, v_title\)/.exec(sql);
    expect(q).not.toBeNull();
    expect(q![1]!.match(/%/g)).toEqual(["%"]);
    expect(q![1]).toContain("where (%s\n");
    // Mismo orden que antes (disponibles primero, título, id) y la página
    // se corta antes de leer la ficha completa.
    expect(q![1]).toContain("order by pk.disponible desc, pk.titulo, pk.offer_id\n       limit $4 offset $5");
    expect(q![1]!.trimEnd().endsWith("order by p.disponible desc, p.titulo, p.offer_id")).toBe(true);
  });

  it("mantiene permisos: authenticated sí, public y anon no", () => {
    expect(sql).toContain("revoke all on function public.catalog_search(uuid, text, integer, integer) from public, anon;");
    expect(sql).toContain("grant execute on function public.catalog_search(uuid, text, integer, integer) to authenticated;");
  });

  it("explain-hot explica la consulta interna con la misma regla y cubre 'c' y 'co'", () => {
    expect(catalogTitleCondition("c")).toMatchObject({ prefix: true, column: "lower(i.titulo)", op: "like" });
    expect(catalogTitleCondition("co")).toMatchObject({ prefix: true });
    expect(catalogTitleCondition("coc")).toMatchObject({ prefix: false, column: "i.titulo", op: "ilike" });
    const inner = (id: string) => CASES.find((c) => c.id === id)!.sql;
    expect(inner("catalog_search_co_inner")).toContain("lower(i.titulo) like 'co%'");
    expect(inner("catalog_search_c_inner")).toContain("lower(i.titulo) like 'c%'");
    expect(inner("catalog_search_coca_inner")).toContain("i.titulo ilike '%coca%'");
  });
});
