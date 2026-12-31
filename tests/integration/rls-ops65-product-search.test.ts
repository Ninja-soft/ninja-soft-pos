// @vitest-environment node
// =============================================================================
// OPS-65 (ADR-276): product_search sale de product_search_ids (SECURITY
// DEFINER, para que el GIN trigram entre) y vuelve a leer las filas con RLS
// (migración 20270209140000_ops65_product_search_trgm).
//
//   * Mismo resultado y mismo orden que la definición anterior: (name, id),
//     con empates de nombre, límite, sin límite, p_for_sale, marca y dos
//     palabras, por los dos pasos de product_search_ids (recorrido por nombre
//     y GIN trigram). Se compara contra el orden esperado calculado acá.
//   * Otro negocio no ve nada; product_search_ids no devuelve ids de otro
//     negocio; anon no ejecuta ninguna de las dos.
//   * psql (DB_URL local): si una policy RESTRICTIVE escondiera filas de la
//     página, la página se completa con las siguientes visibles (como antes).
//   * psql: las policies de lectura de products, brands y product_barcodes
//     siguen siendo "tenant_id = current_tenant_id()" (lo que asume leerlas
//     sin RLS en product_search_ids).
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
const withPsql = isLocal(DB_URL) && hasPsql;

const STAMP = `ops65${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const FILLERS = 600;

type Row = { id: string; name: string; usage: string; brand: boolean };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  cashier: SupabaseClient;
  cashierId: string;
  ownerB: SupabaseClient;
  anon: SupabaseClient;
  userIds: string[];
  rows: Row[];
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
  const { error: tuErr } = await admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

type Res<T> = { data: T[] | null; error: { message: string } | null };
const search = (c: SupabaseClient, q: string, limit: number | null, forSale = false) =>
  c.rpc("product_search" as never, { p_q: q, p_limit: limit, p_for_sale: forSale } as never) as unknown as Promise<
    Res<{ id: string; name: string }>
  >;

/** Orden de la RPC: name y después id (uuid = orden de bytes = hex en minúsculas). */
const byNameId = (a: Row, b: Row) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const expected = (pred: (r: Row) => boolean, limit: number | null, forSale = false) => {
  const all = ctx.rows.filter((r) => pred(r) && (!forSale || r.usage !== "purchase")).sort(byNameId);
  return (limit == null ? all : all.slice(0, limit)).map((r) => r.id);
};

function psql(sql: string): string {
  return execFileSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    encoding: "utf8",
    input: sql,
  }).trim();
}

describe.skipIf(!enabled)("OPS-65 · product_search con trigram: mismo resultado y mismo orden", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });

    const tenants = await admin
      .from("tenants")
      .insert([
        { name: `OPS65 ${STAMP}`, slug: `a-${STAMP}`, status: "active" },
        { name: `OPS65B ${STAMP}`, slug: `b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (tenants.error || !tenants.data) throw tenants.error ?? new Error("tenants");
    ctx.tenant = tenants.data.find((t) => t.slug === `a-${STAMP}`)!.id;
    ctx.tenantB = tenants.data.find((t) => t.slug === `b-${STAMP}`)!.id;

    const cashier = await makeUser(admin, `cajero-${STAMP}@test.local`, ctx.tenant, "cashier");
    const ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.cashier = cashier.client;
    ctx.cashierId = cashier.id;
    ctx.ownerB = ownerB.client;
    ctx.userIds.push(cashier.id, ownerB.id);

    const brand = await admin.from("brands").insert({ tenant_id: ctx.tenant, name: `Marca${STAMP}` } as never).select("id").single();
    if (brand.error || !brand.data) throw brand.error ?? new Error("brand");
    const brandId = (brand.data as { id: string }).id;

    // Nombres en ASCII (mismo orden en JS y en la collation de la base) y con
    // empates (el desempate es por id).
    const names = [
      `Gaseosa Cola ${STAMP} 03`,
      `Gaseosa Cola ${STAMP} 01`,
      `Gaseosa Cola ${STAMP} 01`,
      `Gaseosa Cola ${STAMP} 01`,
      `Gaseosa Cola ${STAMP} 02`,
      `Agua Cola ${STAMP} 05`,
      `Zumo Cola ${STAMP} 04`,
      `Gaseosa Lima ${STAMP} 06`,
      `Galletitas ${STAMP} 07`,
    ];
    ctx.rows = names.map((name, i) => ({
      id: randomUUID(),
      name,
      usage: i === 4 ? "purchase" : "both",
      brand: i === 8, // la galletita matchea "cola" sólo por la marca
    }));
    // 600 artículos que van antes en el orden por nombre: el paso 1 de
    // product_search_ids (recorrido de 500 filas) no llega a "Agua Cola…" y la
    // búsqueda de "cola" sale por el paso 2 (GIN trigram). "${STAMP}" solo sí
    // junta la página en el paso 1.
    for (let n = 0; n < FILLERS; n++) {
      ctx.rows.push({ id: randomUUID(), name: `Aa Relleno ${STAMP} ${String(n).padStart(3, "0")}`, usage: "both", brand: false });
    }
    const ins = await admin.from("products").insert(
      [
        ...ctx.rows.map((r) => ({
          id: r.id,
          tenant_id: ctx.tenant,
          name: r.name,
          price: 100,
          tags: [],
          usage: r.usage,
          brand_id: r.brand ? brandId : null,
        })),
        // Otro negocio, mismos nombres: nunca aparece en A.
        ...names.map((name) => ({ id: randomUUID(), tenant_id: ctx.tenantB, name, price: 100, tags: [], usage: "both" })),
      ] as never,
    );
    if (ins.error) throw ins.error;
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    for (const t of [ctx.tenant, ctx.tenantB]) {
      await admin.from("products").delete().eq("tenant_id", t);
      await admin.from("brands").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  const cola = (r: Row) => r.name.includes(" Cola ");
  const gaseosaCola = (r: Row) => r.name.startsWith("Gaseosa Cola");

  it("una palabra (trigram): orden (name, id) con empates, con y sin límite", async () => {
    for (const limit of [1, 2, 3, 4, 200, null]) {
      const r = await search(ctx.cashier, `cola ${STAMP}`, limit);
      expect(r.error).toBeNull();
      expect(r.data!.map((x) => x.id)).toEqual(expected(cola, limit));
    }
  });

  it("dos palabras en cualquier orden y p_for_sale", async () => {
    const r = await search(ctx.cashier, `${STAMP} cola gaseosa`, 3);
    expect(r.data!.map((x) => x.id)).toEqual(expected(gaseosaCola, 3));
    const s = await search(ctx.cashier, `gaseosa cola ${STAMP}`, null, true);
    expect(s.data!.map((x) => x.id)).toEqual(expected(gaseosaCola, null, true));
    expect(s.data!.length).toBe(4);
  });

  it("la marca suma artículos como antes", async () => {
    const r = await search(ctx.cashier, `marca${STAMP}`, null);
    expect(r.data!.map((x) => x.id)).toEqual(expected((x) => x.brand, null));
  });

  it("palabras de 2 caracteres (sin trigramas) y sin texto: mismo orden", async () => {
    const r = await search(ctx.cashier, `${STAMP} co`, 5);
    expect(r.data!.map((x) => x.id)).toEqual(expected((x) => x.name.toLowerCase().includes("co"), 5));
    const all = await search(ctx.cashier, STAMP, null);
    expect(all.data!.map((x) => x.id)).toEqual(expected(() => true, null));
    expect(all.data!.length).toBe(9 + FILLERS);
  });

  it("término frecuente (sale en el paso 1) y término tardío (paso 2), con límite", async () => {
    for (const limit of [1, 5, 200]) {
      const r = await search(ctx.cashier, STAMP, limit);
      expect(r.data!.map((x) => x.id)).toEqual(expected(() => true, limit));
    }
    // 2 × límite > 600: el paso 1 recorre todo el negocio y no hace falta el paso 2.
    const big = await search(ctx.cashier, `cola ${STAMP}`, 400);
    expect(big.data!.map((x) => x.id)).toEqual(expected(cola, 400));
  });

  it("otro negocio no ve los artículos de A, ni por product_search ni por product_search_ids", async () => {
    const r = await search(ctx.ownerB, `cola ${STAMP}`, null);
    expect(r.error).toBeNull();
    const mine = new Set(ctx.rows.map((x) => x.id));
    expect(r.data!.length).toBe(ctx.rows.filter(cola).length);
    expect(r.data!.some((x) => mine.has(x.id))).toBe(false);
    const ids = (await ctx.ownerB.rpc("product_search_ids" as never, { p_q: `cola ${STAMP}`, p_limit: null } as never)) as unknown as Res<string>;
    expect(ids.error).toBeNull();
    expect((ids.data ?? []).some((id) => mine.has(id))).toBe(false);
  });

  it("anon no ejecuta product_search ni product_search_ids", async () => {
    expect((await search(ctx.anon, "cola", 5)).error).not.toBeNull();
    const ids = (await ctx.anon.rpc("product_search_ids" as never, { p_q: "cola" } as never)) as unknown as Res<string>;
    expect(ids.error).not.toBeNull();
  });

  it.runIf(withPsql)("si la RLS esconde filas de la página, se completa con las siguientes visibles", () => {
    const sorted = ctx.rows.filter(cola).sort(byNameId);
    const hidden = sorted[1]!.id; // la segunda de la página
    const claims = JSON.stringify({
      sub: ctx.cashierId,
      role: "authenticated",
      aud: "authenticated",
      app_metadata: { current_tenant_id: ctx.tenant },
    }).replace(/'/g, "''");
    const out = psql(`
begin;
create policy ops65_probe_hide on public.products as restrictive for select to authenticated
  using (id <> '${hidden}'::uuid);
set local role authenticated;
select set_config('request.jwt.claims', '${claims}', true) \\g /dev/null
select string_agg(t.id::text, ',' order by t.ordinality) from product_search('cola ${STAMP}', 3) with ordinality as t;
rollback;`);
    const want = sorted.filter((r) => r.id !== hidden).slice(0, 3).map((r) => r.id);
    expect(out.split("\n").pop()!.trim()).toBe(want.join(","));
  }, 60_000);

  it.runIf(withPsql)("las policies de lectura de products, brands y product_barcodes son por negocio", () => {
    const out = psql(`
select string_agg(format('%s|%s|%s|%s', tablename, policyname, permissive, regexp_replace(qual, '\\s+', ' ', 'g')), E'\\n' order by tablename, policyname)
  from pg_policies
 where schemaname = 'public'
   and tablename in ('products', 'brands', 'product_barcodes')
   and cmd in ('SELECT', 'ALL');`);
    const lines = out.split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      const [table, , permissive, qual] = line.split("|");
      expect(permissive, line).toBe("PERMISSIVE");
      expect(qual, line).toMatch(/^\(tenant_id = (\( SELECT )?current_tenant_id\(\)( AS current_tenant_id\))?\)$/);
      expect(["products", "brands", "product_barcodes"]).toContain(table);
    }
  });
});
