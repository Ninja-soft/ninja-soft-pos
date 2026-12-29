// @vitest-environment node
// =============================================================================
// PLT-49 · H161: búsqueda sin acentos y con las palabras en cualquier orden
// (migración 20270207220000_plt49_busqueda_sin_acentos).
//
//   * product_search: "azucar ledesma" y "ledesma azúcar" encuentran
//     "Azúcar Ledesma 1kg"; también por marca, etiqueta y código alternativo;
//     p_for_sale saca los insumos; las palabras de 1 carácter se ignoran.
//   * Se usa como lo usa el front: embebe categories(name), count exact y
//     .range() de PostgREST encima de la RPC.
//   * customer_search: nombre / documento sin acentos y en cualquier orden.
//   * Aislamiento: otro negocio no ve nada; anon no ejecuta las RPC.
//   * EXPLAIN (psql, DB_URL local): con 50.000 artículos el filtro usa el
//     índice trigram de expresión y tarda menos de 50 ms.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const DB_URL = process.env.DB_URL;
const enabled = Boolean(URL_ && ANON && SERVICE);
const isLocal = (u: string | undefined) => {
  try {
    return ["127.0.0.1", "localhost", "host.docker.internal"].includes(new URL(u ?? "").hostname);
  } catch {
    return false;
  }
};
const hasPsql = (() => {
  try {
    execFileSync("psql", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const STAMP = `plt49${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const ALT = `ALT${STAMP.toUpperCase()}X`;

type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  cashier: SupabaseClient;
  ownerB: SupabaseClient;
  anon: SupabaseClient;
  userIds: string[];
  azucar: string;
  chango: string;
  insumo: string;
  tagged: string;
  altP: string;
  category: string;
};
const ctx = {} as Ctx;

async function makeUser(admin: SupabaseClient, email: string, tenantId: string, role: string) {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  await admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await admin
    .from("tenant_users")
    .insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

type Res<T> = { data: T[] | null; error: { message: string; code?: string } | null; count?: number | null };
const products = (c: SupabaseClient, q: string, extra: Record<string, unknown> = {}) =>
  c.rpc("product_search" as never, { p_q: q, p_limit: 200, ...extra } as never) as unknown as Promise<
    Res<{ id: string; name: string }>
  >;
const customers = (c: SupabaseClient, q: string) =>
  c.rpc("customer_search" as never, { p_q: q, p_limit: 200 } as never) as unknown as Promise<
    Res<{ id: string; name: string }>
  >;
const ids = (r: Res<{ id: string }>) => (r.data ?? []).map((x) => x.id).sort();

describe.skipIf(!enabled)("PLT-49 · búsqueda sin acentos y en cualquier orden", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });

    const tenants = await admin
      .from("tenants")
      .insert([
        { name: `PLT49 ${STAMP}`, slug: `a-${STAMP}`, status: "active" },
        { name: `PLT49B ${STAMP}`, slug: `b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (tenants.error || !tenants.data) throw tenants.error ?? new Error("tenants");
    ctx.tenant = tenants.data.find((t) => t.slug === `a-${STAMP}`)!.id;
    ctx.tenantB = tenants.data.find((t) => t.slug === `b-${STAMP}`)!.id;

    const cashier = await makeUser(admin, `cajero-${STAMP}@test.local`, ctx.tenant, "cashier");
    const ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.cashier = cashier.client;
    ctx.ownerB = ownerB.client;
    ctx.userIds.push(cashier.id, ownerB.id);

    const brand = await admin
      .from("brands")
      .insert({ tenant_id: ctx.tenant, name: `Arcór${STAMP}` } as never)
      .select("id")
      .single();
    if (brand.error || !brand.data) throw brand.error ?? new Error("brand");
    const cat = await admin
      .from("categories")
      .insert({ tenant_id: ctx.tenant, name: `Almacén ${STAMP}` } as never)
      .select("id")
      .single();
    if (cat.error || !cat.data) throw cat.error ?? new Error("category");
    ctx.category = (cat.data as { id: string }).id;

    ctx.azucar = randomUUID();
    ctx.chango = randomUUID();
    ctx.insumo = randomUUID();
    ctx.tagged = randomUUID();
    ctx.altP = randomUUID();
    const brandId = (brand.data as { id: string }).id;
    const rows = [
      { id: ctx.azucar, tenant_id: ctx.tenant, name: `Azúcar Ledesma 1kg ${STAMP}`, price: 100, category_id: ctx.category, tags: [], brand_id: null, usage: "both" },
      { id: ctx.chango, tenant_id: ctx.tenant, name: `Azúcar Chango 1kg ${STAMP}`, price: 90, category_id: null, tags: [], brand_id: null, usage: "both" },
      { id: ctx.insumo, tenant_id: ctx.tenant, name: `Azúcar Ledesma bolsa 50kg ${STAMP}`, price: 5000, category_id: null, tags: [], brand_id: null, usage: "purchase" },
      { id: ctx.tagged, tenant_id: ctx.tenant, name: `Bombón ${STAMP}`, price: 10, category_id: null, tags: ["Oferta Navideña"], brand_id: brandId, usage: "both" },
      { id: ctx.altP, tenant_id: ctx.tenant, name: `Caramelos ${STAMP}`, price: 5, category_id: null, tags: [], brand_id: null, usage: "both" },
      // Otro negocio, mismo nombre: nunca aparece en A.
      { id: randomUUID(), tenant_id: ctx.tenantB, name: `Azúcar Ledesma 1kg ${STAMP}`, price: 100, category_id: null, tags: [], brand_id: null, usage: "both" },
    ];
    const ins = await admin.from("products").insert(rows as never);
    if (ins.error) throw ins.error;

    const alt = await admin
      .from("product_barcodes" as never)
      .insert({ tenant_id: ctx.tenant, product_id: ctx.altP, code: ALT, kind: "alt" } as never);
    if (alt.error) throw alt.error;

    const cust = await admin.from("customers").insert([
      { tenant_id: ctx.tenant, name: `José Pérez ${STAMP}`, document_number: "20123456789" },
      { tenant_id: ctx.tenant, name: `María Gómez ${STAMP}`, document_number: "27999888777" },
      { tenant_id: ctx.tenantB, name: `José Pérez ${STAMP}`, document_number: "20123456789" },
    ] as never);
    if (cust.error) throw cust.error;
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    for (const t of [ctx.tenant, ctx.tenantB]) {
      await admin.from("product_barcodes" as never).delete().eq("tenant_id", t);
      await admin.from("customers").delete().eq("tenant_id", t);
      await admin.from("products").delete().eq("tenant_id", t);
      await admin.from("brands").delete().eq("tenant_id", t);
      await admin.from("categories").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it('"azucar ledesma" y "ledesma azúcar" encuentran "Azúcar Ledesma 1kg"', async () => {
    const a = await products(ctx.cashier, `azucar ledesma ${STAMP}`);
    expect(a.error).toBeNull();
    expect(ids(a)).toEqual([ctx.azucar, ctx.insumo].sort());
    const b = await products(ctx.cashier, `LEDESMA  azúcar 1KG ${STAMP}`);
    expect(b.error).toBeNull();
    expect(ids(b)).toEqual([ctx.azucar]);
  });

  it("p_for_sale saca los insumos (usage = purchase)", async () => {
    const r = await products(ctx.cashier, `ledesma azucar ${STAMP}`, { p_for_sale: true });
    expect(r.error).toBeNull();
    expect(ids(r)).toEqual([ctx.azucar]);
  });

  it("matchea por marca, etiqueta y código alternativo", async () => {
    const byBrand = await products(ctx.cashier, `arcor${STAMP} bombon`);
    expect(byBrand.error).toBeNull();
    expect(ids(byBrand)).toEqual([ctx.tagged]);
    const byTag = await products(ctx.cashier, `navidena ${STAMP}`);
    expect(ids(byTag)).toEqual([ctx.tagged]);
    const byAlt = await products(ctx.cashier, ALT.slice(0, -1).toLowerCase());
    expect(byAlt.error).toBeNull();
    expect(ids(byAlt)).toEqual([ctx.altP]);
  });

  it("las palabras de menos de 2 caracteres se ignoran", async () => {
    const r = await products(ctx.cashier, `a ${STAMP} x chango`);
    expect(r.error).toBeNull();
    expect(ids(r)).toEqual([ctx.chango]);
  });

  it("los comodines se buscan literales", async () => {
    const r = await products(ctx.cashier, `%% ${STAMP}__`);
    expect(r.error).toBeNull();
    expect(ids(r)).toEqual([]);
  });

  it("se usa como el front: embebe el rubro, count exact y range encima de la RPC", async () => {
    const r = (await ctx.cashier
      .rpc("product_search" as never, { p_q: `azucar ${STAMP}`, p_limit: null } as never, { count: "exact" })
      .select("*, categories(name)")
      .is("deleted_at", null)
      .order("name")
      .range(0, 0)) as unknown as Res<{ id: string; categories: { name: string } | null }>;
    expect(r.error).toBeNull();
    expect(r.count).toBe(3);
    expect(r.data?.length).toBe(1);
    // Orden por nombre: "Azúcar Chango…" va antes que "Azúcar Ledesma…".
    expect(r.data?.[0]?.id).toBe(ctx.chango);

    const withCat = (await ctx.cashier
      .rpc("product_search" as never, { p_q: `ledesma ${STAMP}`, p_limit: null } as never)
      .select("id, categories(name)")
      .eq("category_id", ctx.category)) as unknown as Res<{ id: string; categories: { name: string } | null }>;
    expect(withCat.error).toBeNull();
    expect(withCat.data?.map((x) => x.id)).toEqual([ctx.azucar]);
    expect(withCat.data?.[0]?.categories?.name).toBe(`Almacén ${STAMP}`);
  });

  it("otro negocio no ve los artículos ni los clientes de A", async () => {
    const r = await products(ctx.ownerB, `azucar ledesma ${STAMP}`);
    expect(r.error).toBeNull();
    expect(ids(r)).not.toContain(ctx.azucar);
    expect((r.data ?? []).length).toBe(1);
    const c = await customers(ctx.ownerB, `perez jose ${STAMP}`);
    expect(c.error).toBeNull();
    expect((c.data ?? []).length).toBe(1);
  });

  it("customer_search: sin acentos y en cualquier orden, también por documento", async () => {
    const a = await customers(ctx.cashier, `perez jose ${STAMP}`);
    expect(a.error).toBeNull();
    expect((a.data ?? []).map((x) => x.name)).toEqual([`José Pérez ${STAMP}`]);
    const b = await customers(ctx.cashier, `${STAMP} 2799988`);
    expect((b.data ?? []).map((x) => x.name)).toEqual([`María Gómez ${STAMP}`]);
  });

  it("anon no ejecuta las RPC de búsqueda", async () => {
    const p = await products(ctx.anon, "azucar");
    expect(p.error).not.toBeNull();
    const c = await customers(ctx.anon, "jose");
    expect(c.error).not.toBeNull();
  });

  // EXPLAIN con 50.000 artículos. Se carga una tabla TEMPORAL con la misma
  // estructura e índices que products (LIKE … INCLUDING INDEXES, sin triggers)
  // dentro de una transacción que se descarta, y se mide el mismo filtro que
  // arma product_search.
  it.runIf(isLocal(DB_URL) && hasPsql)("con 50.000 artículos usa el índice trigram y tarda menos de 50 ms", () => {
    const pst = "public.product_search_text(p.name, p.sku, p.barcode, p.plu, p.tags)";
    const sql = `
begin;
create temp table plt49_products (like public.products including defaults including indexes) on commit drop;
insert into plt49_products (id, tenant_id, name, price, tags)
select gen_random_uuid(), '${ctx.tenant}'::uuid,
       (array['Fideos','Arroz','Yerba','Aceite','Galletitas','Azúcar','Leche','Café'])[1 + g % 8]
         || ' ' || (array['Marolio','Lucchetti','Playadito','Natura','Bagley','Chango','Serenísima','Cabrales'])[1 + (g / 8) % 8]
         || ' ' || (g % 1000) || 'g #' || g,
       100, '{}'::text[]
  from generate_series(1, 50000) g;
insert into plt49_products (id, tenant_id, name, price, tags)
values (gen_random_uuid(), '${ctx.tenant}'::uuid, 'Azúcar Ledesma 1kg', 100, '{}');
analyze plt49_products;
explain (analyze, format json)
select p.* from plt49_products p
 where p.tenant_id = '${ctx.tenant}'::uuid
   and p.deleted_at is null
   and (false is not true or p.usage <> 'purchase')
   and (${pst} like '%azucar%')
   and (${pst} like '%ledesma%')
 order by p.name, p.id
 limit 200;
rollback;`;
    const out = execFileSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
      encoding: "utf8",
      input: sql,
      maxBuffer: 16 * 1024 * 1024,
    });
    const json = out.slice(out.indexOf("["), out.lastIndexOf("]") + 1);
    const plan = JSON.parse(json) as { Plan: unknown; "Execution Time": number }[];
    const first = plan[0]!;
    const text = JSON.stringify(first.Plan);
    expect(text).toMatch(/"Index Name":"[^"]*search_text[^"]*"/);
    expect(first["Execution Time"]).toBeLessThan(50);
  }, 120_000);

  it.runIf(isLocal(DB_URL) && hasPsql)("existen los índices de expresión en products y customers", () => {
    const out = execFileSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c",
      "select string_agg(indexname, ',' order by indexname) from pg_indexes where schemaname = 'public' and indexname in ('products_search_text_trgm_idx','customers_search_text_trgm_idx')"], {
      encoding: "utf8",
    });
    expect(out.trim()).toBe("customers_search_text_trgm_idx,products_search_text_trgm_idx");
  });
});
