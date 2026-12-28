// @vitest-environment node
// =============================================================================
// ADR-212 (SEC-49d): sales_report y gastro_*_report con un local de otro
// negocio dan forbidden siempre, también sin filas que filtrar (antes el guard
// de report_store_filter sólo corría si había ventas y el barrido de
// superficie veía ceros como `data`).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
//
// Escenario: negocio A (dueña, sin ventas) y negocio B (otro dueño), con un
// local cada uno.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `s49d-test-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

const FROM = "2020-01-01T00:00:00Z";
const TO = "2100-01-01T00:00:00Z";

// Reporte → una clave que la forma normal siempre trae.
const REPORTS: [string, string][] = [
  ["sales_report", "by_day"],
  ["gastro_tables_report", "by_table"],
  ["gastro_kitchen_report", "by_station"],
  ["gastro_delivery_report", "by_channel"],
  ["gastro_top_items_report", "top"],
  ["gastro_turnover_report", "by_waiter"],
];

type User = { id: string; email: string; client: SupabaseClient };
const ctx = {} as {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  storeA: string;
  storeB: string;
  ownerA: User;
  ownerB: User;
  userIds: string[];
};

async function makeUser(admin: SupabaseClient, email: string, tenantId: string, role: string): Promise<User> {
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
  return { id, email, client };
}

type RpcOut = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcOut>;

async function newTenant(admin: SupabaseClient, name: string) {
  const { data, error } = await admin
    .from("tenants")
    .insert({ name, slug: `${name.toLowerCase().replace(/\s+/g, "-")}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("tenant");
  return data.id as string;
}

async function storeOf(admin: SupabaseClient, tenantId: string) {
  const { data: existing } = await admin.from("stores").select("id").eq("tenant_id", tenantId).limit(1);
  if (existing?.[0]) return existing[0].id as string;
  const { data, error } = await admin
    .from("stores")
    .insert({ tenant_id: tenantId, name: `Local ${STAMP}`, is_default: true })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("store");
  return data.id as string;
}

describe.skipIf(!enabled)("ADR-212 · SEC-49d reportes con un local ajeno", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    ctx.tenantA = await newTenant(admin, `S49d A ${STAMP}`);
    ctx.tenantB = await newTenant(admin, `S49d B ${STAMP}`);
    ctx.storeA = await storeOf(admin, ctx.tenantA);
    ctx.storeB = await storeOf(admin, ctx.tenantB);
    ctx.ownerA = await makeUser(admin, `owner-a-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.ownerB = await makeUser(admin, `owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.ownerA.id, ctx.ownerB.id);
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      await admin.from("audit_logs").delete().eq("tenant_id", t);
      await admin.from("stores").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it.each(REPORTS)("%s con un local de B → forbidden aunque A no tenga ventas", async (fn) => {
    const r = await rpc(ctx.ownerA.client, fn, { p_from: FROM, p_to: TO, p_store_id: ctx.storeB });
    expect(r.error?.message, fn).toMatch(/forbidden/);
    expect(r.data ?? null, fn).toBeNull();
  });

  it.each(REPORTS)("%s con un UUID que no es local de nadie → forbidden", async (fn) => {
    const r = await rpc(ctx.ownerA.client, fn, {
      p_from: FROM,
      p_to: TO,
      p_store_id: "00000000-0000-0000-0000-0000000049d0",
    });
    expect(r.error?.message, fn).toMatch(/forbidden/);
  });

  it.each(REPORTS)("%s con el local propio y sin local → la forma normal", async (fn, key) => {
    for (const store of [ctx.storeA, null]) {
      const r = await rpc(ctx.ownerA.client, fn, { p_from: FROM, p_to: TO, p_store_id: store });
      expect(r.error, `${fn} ${store}`).toBeNull();
      const data = r.data as Record<string, unknown>;
      expect(data, `${fn} ${store}`).not.toBeNull();
      expect(Array.isArray(data[key]), `${fn}.${key} ${store}`).toBe(true);
    }
  });

  it("sales_report del propio local de B sigue andando para su dueño", async () => {
    const r = await rpc(ctx.ownerB.client, "sales_report", { p_from: FROM, p_to: TO, p_store_id: ctx.storeB });
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ total: 0, count: 0 });
  });
});
