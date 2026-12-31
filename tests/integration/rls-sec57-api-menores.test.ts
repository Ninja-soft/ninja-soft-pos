// @vitest-environment node
// =============================================================================
// SEC-57 (ADR-259, migración 20270208140000_sec57_api_menores):
//   1. api_token_issue responde igual (401 / 429, mismo cuerpo, sin `rate`)
//      para un client_id inexistente y para uno existente con secreto malo.
//   2. Los errores de datos de la API (_api_from_exception) no devuelven el
//      texto del error SQL: código estable + details {reason, sqlstate}.
//   3. public_product_sheet exige `catalogo_publico` y excluye los insumos.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `s57-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Env = {
  status: number;
  body: Record<string, unknown> & { error?: { code: string; message: string; details?: Record<string, unknown> } };
  rate?: unknown;
};
type Cred = { id: string; client_id: string; client_secret: string };
type RpcRes = { data: unknown; error: { message: string } | null };

const ctx = {} as {
  admin: SupabaseClient;
  anon: SupabaseClient;
  tApi: string;
  tSheet: string;
  tNoCat: string;
  slugSheet: string;
  slugNoCat: string;
  owner: User;
  userIds: string[];
  products: Record<"normal" | "sale" | "purchase" | "noCat", string>;
};

const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

async function api(fn: string, args: Record<string, unknown>): Promise<Env> {
  const r = await rpc(ctx.anon, fn, args);
  if (r.error) throw new Error(`${fn}: ${r.error.message}`);
  return r.data as Env;
}

async function makeUser(email: string, tenantId: string, role: string): Promise<User> {
  const { admin } = ctx;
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

async function createCred(name: string): Promise<Cred> {
  const r = await rpc(ctx.owner.client, "api_client_create", {
    p_name: name,
    p_scopes: ["products:read", "products:write"],
    p_rate_limit: 600,
  });
  if (r.error) throw new Error(r.error.message);
  return r.data as Cred;
}

async function product(tenant: string, name: string, usage: string): Promise<string> {
  const r = await ctx.admin
    .from("products")
    .insert({ tenant_id: tenant, name: `${name} ${STAMP}`, price: 100, usage } as never)
    .select("id")
    .single();
  if (r.error || !r.data) throw r.error ?? new Error("product");
  return (r.data as { id: string }).id;
}

// Llama api_token_issue hasta el primer 429 (o `max`). Devuelve las respuestas.
async function untilLimited(clientId: string, secret: string, max = 130): Promise<Env[]> {
  const out: Env[] = [];
  for (let i = 0; i < max; i++) {
    const env = await api("api_token_issue", { p_client_id: clientId, p_client_secret: secret, p_scope: null });
    out.push(env);
    if (env.status === 429) break;
  }
  return out;
}

describe.skipIf(!enabled)("SEC-57 · token sin oráculo, errores sin SQL, ficha sin insumos", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.slugSheet = `fs-${STAMP}`;
    ctx.slugNoCat = `fn-${STAMP}`;

    const { data: t, error } = await admin
      .from("tenants")
      .insert([
        { name: `S57 API ${STAMP}`, slug: `ap-${STAMP}`, status: "active" },
        { name: `S57 Ficha ${STAMP}`, slug: ctx.slugSheet, status: "active" },
        { name: `S57 Sin catálogo ${STAMP}`, slug: ctx.slugNoCat, status: "active" },
      ])
      .select("id, slug");
    if (error || !t) throw error ?? new Error("tenants");
    const rows = t as { id: string; slug: string }[];
    ctx.tApi = rows.find((x) => x.slug === `ap-${STAMP}`)!.id;
    ctx.tSheet = rows.find((x) => x.slug === ctx.slugSheet)!.id;
    ctx.tNoCat = rows.find((x) => x.slug === ctx.slugNoCat)!.id;

    const addons = [
      { tenant_id: ctx.tApi, addon_key: "api_publica" },
      { tenant_id: ctx.tSheet, addon_key: "etiquetas_pro" },
      { tenant_id: ctx.tSheet, addon_key: "catalogo_publico" },
      { tenant_id: ctx.tNoCat, addon_key: "etiquetas_pro" },
    ].map((a) => ({ ...a, status: "active", source: "granted" }));
    const { error: aErr } = await admin.from("subscription_addons").insert(addons);
    if (aErr) throw aErr;

    ctx.owner = await makeUser(`ow-${STAMP}@test.local`, ctx.tApi, "owner");
    ctx.userIds.push(ctx.owner.id);

    ctx.products = {
      normal: await product(ctx.tSheet, "Normal", "both"),
      sale: await product(ctx.tSheet, "Sólo venta", "sale"),
      purchase: await product(ctx.tSheet, "Insumo", "purchase"),
      noCat: await product(ctx.tNoCat, "Sin catálogo", "both"),
    };
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tApi) return;
    for (const t of [ctx.tApi, ctx.tSheet, ctx.tNoCat]) {
      await admin.from("products").delete().eq("tenant_id", t);
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      // audit_logs es inmutable (ADR-083): si el negocio no se puede borrar
      // por sus auditorías, queda (datos de prueba con sello único).
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  // ── 1. Token ──────────────────────────────────────────────────────────────
  it("token: client_id inexistente y secreto equivocado responden igual, límite incluido", async () => {
    const known = await createCred("Conocida");
    const other = await createCred("Otra");
    const unknownId = `nsc_${"0".repeat(8)}${STAMP.replace(/[^a-z0-9]/g, "")}`;

    const a = await untilLimited(unknownId, other.client_secret);
    const b = await untilLimited(known.client_id, other.client_secret);
    for (const seq of [a, b]) {
      expect(seq.at(-1)!.status).toBe(429);
      expect(seq.length).toBeGreaterThan(1);
      for (const env of seq.slice(0, -1)) expect(env.status).toBe(401);
    }
    // Mismo sobre en cada caso: ni `rate` ni otro campo que delate el client_id.
    const shape = (seq: Env[]) => [...new Set(seq.map((e) => JSON.stringify(e)))].sort();
    expect(shape(a)).toEqual(shape(b));
    expect(shape(a)).toHaveLength(2);
    for (const env of [...a, ...b]) expect(env.rate).toBeUndefined();
    expect(a[0]!.body.error?.code).toBe("invalid_client");
    expect(a.at(-1)!.body.error?.code).toBe("rate_limited");

    // Otra credencial no se ve afectada: emite su token con límite por cliente.
    const ok = await api("api_token_issue", { p_client_id: other.client_id, p_client_secret: other.client_secret, p_scope: null });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.rate).toBeDefined();
  }, 120_000);

  // ── 2. Errores de datos ───────────────────────────────────────────────────
  it("errores de datos: validation_error con reason/sqlstate, sin el texto de Postgres", async () => {
    const cred = await createCred("Errores");
    const tok = await api("api_token_issue", { p_client_id: cred.client_id, p_client_secret: cred.client_secret, p_scope: null });
    expect(tok.status, JSON.stringify(tok.body)).toBe(200);
    const token = tok.body.access_token as string;
    const sku = `S57-${STAMP}`;

    const created = await api("api_v1_products_upsert", { p_token: token, p_items: [{ sku, name: "Producto API" }] });
    expect(created.status, JSON.stringify(created.body)).toBe(200);

    // stock_min fuera del rango de numeric(12,3): error 22003 de Postgres.
    const bad = await api("api_v1_products_upsert", { p_token: token, p_items: [{ sku, stock_min: 1e15 }] });
    expect(bad.status).toBe(422);
    expect(bad.body.error?.code).toBe("validation_error");
    expect(bad.body.error?.details).toEqual({ reason: "format", sqlstate: "22003" });
    const text = JSON.stringify(bad.body);
    expect(text).not.toMatch(/numeric|overflow|precision|column|constraint/i);
  });

  // ── 3. Ficha pública ──────────────────────────────────────────────────────
  it("ficha: sin insumos y sólo con catalogo_publico", async () => {
    const sheet = async (slug: string, id: string) => {
      const r = await rpc(ctx.anon, "public_product_sheet", { p_slug: slug, p_product: id });
      expect(r.error).toBeNull();
      return r.data as { product?: { id: string } } | null;
    };
    expect((await sheet(ctx.slugSheet, ctx.products.normal))?.product?.id).toBe(ctx.products.normal);
    expect((await sheet(ctx.slugSheet, ctx.products.sale))?.product?.id).toBe(ctx.products.sale);
    expect(await sheet(ctx.slugSheet, ctx.products.purchase)).toBeNull();
    expect(await sheet(ctx.slugNoCat, ctx.products.noCat)).toBeNull();
  });
});
