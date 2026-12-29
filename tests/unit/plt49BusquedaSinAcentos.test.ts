// PLT-49 · H161: búsqueda sin acentos y con las palabras en cualquier orden.
// Contrato de la migración y la búsqueda offline del POS (misma regla).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { searchSnapshot } from "@/lib/pos/offline/snapshot";

const SQL = readFileSync(
  join(process.cwd(), "supabase/migrations/20270207220000_plt49_busqueda_sin_acentos.sql"),
  "utf8",
);
const API = readFileSync(join(process.cwd(), "modules/products/api.ts"), "utf8");
const CUSTOMERS_API = readFileSync(join(process.cwd(), "modules/customers/api.ts"), "utf8");

describe("PLT-49 · migración", () => {
  it("instala unaccent y un wrapper IMMUTABLE con el diccionario calificado", () => {
    expect(SQL).toMatch(/create extension if not exists unaccent with schema extensions;/);
    expect(SQL).toMatch(/create or replace function public\.f_unaccent\(p_text text\)[\s\S]*?immutable/);
    expect(SQL).toMatch(/%1\$I\.unaccent\(%2\$L::regdictionary, p_text\)/);
  });

  it("índices GIN trigram de expresión, sin columna nueva (no reescribe la tabla)", () => {
    expect(SQL).toMatch(
      /create index if not exists products_search_text_trgm_idx\s+on public\.products using gin \(public\.product_search_text\(name, sku, barcode, plu, tags\) gin_trgm_ops\);/,
    );
    expect(SQL).toMatch(
      /create index if not exists customers_search_text_trgm_idx\s+on public\.customers using gin \(public\.customer_search_text\(name, document_number, phone\) gin_trgm_ops\);/,
    );
    expect(SQL).not.toMatch(/alter table[^;]*add column/i);
  });

  it("las RPC son SECURITY INVOKER, filtran por el negocio actual y no se exponen a anon", () => {
    expect(SQL).not.toMatch(/security definer/i);
    expect(SQL).not.toMatch(/is_internal\(\)/);
    for (const fn of ["product_search", "customer_search"]) {
      const body = SQL.slice(SQL.indexOf(`create or replace function public.${fn}(`));
      expect(body).toMatch(/v_t\s+uuid := \(select current_tenant_id\(\)\)/);
      expect(body).toMatch(/tenant_id = \$1/);
    }
    expect(SQL).toMatch(/revoke all on function public\.product_search\(text, int, boolean\) from public, anon;/);
    expect(SQL).toMatch(/grant execute on function public\.product_search\(text, int, boolean\) to authenticated, service_role;/);
    expect(SQL).toMatch(/revoke all on function public\.customer_search\(text, int\) from public, anon;/);
    expect(SQL).toMatch(/grant execute on function public\.customer_search\(text, int\) to authenticated, service_role;/);
  });

  it("toda función nueva fija el search_path", () => {
    const fns = SQL.match(/create or replace function public\.\w+/g) ?? [];
    expect(fns.length).toBe(6);
    expect((SQL.match(/set search_path = public, pg_temp/g) ?? []).length).toBe(fns.length);
  });

  it("palabras de 2 o más caracteres, máximo 8, escapadas para LIKE", () => {
    expect(SQL).toMatch(/where char_length\(w\) >= 2/);
    expect(SQL).toMatch(/limit 8/);
    expect(SQL).toMatch(/replace\(replace\(replace\(w, '\\', '\\\\'\), '%', '\\%'\), '_', '\\_'\)/);
  });

  it("product_search respeta usage (p_for_sale) y suma los códigos alternativos", () => {
    expect(SQL).toMatch(/\(\$2 is not true or p\.usage <> %L\)/);
    expect(SQL).toMatch(/from product_barcodes pb/);
    expect(SQL).toMatch(/or p\.brand_id = any\(%L::uuid\[\]\)/);
  });
});

describe("PLT-49 · front", () => {
  it("el listado de artículos y el de clientes usan las RPC, con la búsqueda de antes como respaldo", () => {
    expect(API).toMatch(/\.rpc\("product_search" as never/);
    expect(API).toMatch(/isMissingFn\(res\.error\)/);
    expect(CUSTOMERS_API).toMatch(/\.rpc\("customer_search" as never/);
    expect(CUSTOMERS_API).toMatch(/isMissingFn\(res\.error\)/);
  });
});

describe("PLT-49 · búsqueda offline del POS", () => {
  const snap = [
    { id: "1", name: "Azúcar Ledesma 1kg", sku: "AZ-1", barcode: "7790150000011", plu: null, usage: "both" },
    { id: "2", name: "Azúcar Chango 1kg", sku: null, barcode: null, plu: "000042", usage: "both" },
    { id: "3", name: "Ledesma bolsa 50kg", sku: null, barcode: null, plu: null, usage: "purchase" },
    {
      id: "4",
      name: "Caramelos",
      sku: null,
      barcode: null,
      plu: null,
      usage: "both",
      product_barcodes: [{ code: "ALT123", deleted_at: null }],
    },
  ];
  const ids = (q: string) => searchSnapshot(snap, q).map((p) => p.id);

  it('"azucar ledesma" y "ledesma azúcar" encuentran "Azúcar Ledesma 1kg"', () => {
    expect(ids("azucar ledesma")).toEqual(["1"]);
    expect(ids("LEDESMA  azúcar")).toEqual(["1"]);
  });

  it("los insumos no aparecen y las palabras de 1 carácter se ignoran", () => {
    expect(ids("ledesma")).toEqual(["1"]);
    expect(ids("chango a")).toEqual(["2"]);
    expect(ids("a")).toEqual(["1", "2", "4"]);
  });

  it("sigue buscando por SKU, código, PLU y código alternativo", () => {
    expect(ids("az-1")).toEqual(["1"]);
    expect(ids("779015")).toEqual(["1"]);
    expect(ids("42")).toEqual(["2"]);
    expect(ids("alt12")).toEqual(["4"]);
  });
});
