// @vitest-environment node
// =============================================================================
// ADR-210 (SEC-49a / SEC-49b): guards cross-tenant que marcó el barrido de
// superficie (ADR-209, fase 3).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
//
// Escenario: negocio A (dueña y cajera) y negocio B (otro dueño con PIN de
// supervisor cargado), los dos con cuenta corriente por addon y un local cada uno.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `s49-test-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; email: string; client: SupabaseClient };
const ctx = {} as {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  storeA: string;
  storeB: string;
  ownerA: User;
  cashierA: User;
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
  const { error: addonErr } = await admin
    .from("subscription_addons")
    .insert({ tenant_id: data.id, addon_key: "cuenta_corriente", status: "active", source: "granted" });
  if (addonErr) throw addonErr;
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

/** Filas de audit_logs de un negocio sobre una persona y una acción. */
async function auditCount(tenantId: string, entityId: string, action: string) {
  const { count, error } = await ctx.admin
    .from("audit_logs")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenantId)
    .eq("entity_id", entityId)
    .eq("action", action);
  if (error) throw error;
  return count ?? 0;
}

describe.skipIf(!enabled)("ADR-210 · SEC-49a/b guards cross-tenant", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    ctx.tenantA = await newTenant(admin, `S49 A ${STAMP}`);
    ctx.tenantB = await newTenant(admin, `S49 B ${STAMP}`);
    ctx.storeA = await storeOf(admin, ctx.tenantA);
    ctx.storeB = await storeOf(admin, ctx.tenantB);
    ctx.ownerA = await makeUser(admin, `owner-a-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.cashierA = await makeUser(admin, `caj-a-${STAMP}@test.local`, ctx.tenantA, "cashier");
    ctx.ownerB = await makeUser(admin, `owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.ownerA.id, ctx.cashierA.id, ctx.ownerB.id);
    const pin = await rpc(ctx.ownerB.client, "account_set_supervisor_pin", { p_pin: "5831" });
    if (pin.error) throw new Error(pin.error.message);
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      await admin.from("supervisor_one_time_pins").delete().eq("tenant_id", t);
      await admin.from("supervisor_pin_methods").delete().eq("tenant_id", t);
      await admin.from("supervisor_pin_guard").delete().eq("tenant_id", t);
      await admin.from("account_supervisor_pins").delete().eq("tenant_id", t);
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      await admin.from("audit_logs").delete().eq("tenant_id", t);
      await admin.from("stores").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  // ---------------------------------------------------------------------------
  // SEC-49a
  // ---------------------------------------------------------------------------
  it("SEC-49a: supervisor_unlock con un usuario de B → forbidden y sin audit", async () => {
    const r = await rpc(ctx.ownerA.client, "supervisor_unlock", { p_user_id: ctx.ownerB.id });
    expect(r.error?.message).toMatch(/forbidden/);
    expect(await auditCount(ctx.tenantA, ctx.ownerB.id, "supervisor_pin_unlocked")).toBe(0);
  });

  it("SEC-49a: supervisor_methods_reset con un usuario de B → forbidden y sin audit", async () => {
    const r = await rpc(ctx.ownerA.client, "supervisor_methods_reset", { p_user_id: ctx.ownerB.id });
    expect(r.error?.message).toMatch(/forbidden/);
    expect(await auditCount(ctx.tenantA, ctx.ownerB.id, "supervisor_methods_reset")).toBe(0);
  });

  it("SEC-49a: borrar el PIN de un usuario de B → forbidden y el PIN de B sigue", async () => {
    for (const fn of ["supervisor_clear_pin", "account_clear_supervisor_pin"]) {
      const r = await rpc(ctx.ownerA.client, fn, { p_user_id: ctx.ownerB.id });
      expect(r.error?.message, fn).toMatch(/forbidden/);
    }
    const { count } = await ctx.admin
      .from("account_supervisor_pins")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantB)
      .eq("user_id", ctx.ownerB.id);
    expect(count).toBe(1);
    expect(await auditCount(ctx.tenantA, ctx.ownerB.id, "supervisor_pin_cleared")).toBe(0);
  });

  it("SEC-49a: con un miembro del propio negocio sigue funcionando y audita", async () => {
    const unlock = await rpc(ctx.ownerA.client, "supervisor_unlock", { p_user_id: ctx.cashierA.id });
    expect(unlock.error).toBeNull();
    expect(unlock.data).toMatchObject({ ok: true });
    expect(await auditCount(ctx.tenantA, ctx.cashierA.id, "supervisor_pin_unlocked")).toBe(1);

    const reset = await rpc(ctx.ownerA.client, "supervisor_methods_reset", { p_user_id: ctx.cashierA.id });
    expect(reset.error).toBeNull();
    expect(reset.data).toMatchObject({ ok: true });
    expect(await auditCount(ctx.tenantA, ctx.cashierA.id, "supervisor_methods_reset")).toBe(1);

    for (const fn of ["supervisor_clear_pin", "account_clear_supervisor_pin"]) {
      const self = await rpc(ctx.ownerA.client, fn, {});
      expect(self.error, fn).toBeNull();
      expect(self.data, fn).toMatchObject({ ok: true });
    }
  });

  // ---------------------------------------------------------------------------
  // SEC-49b
  // ---------------------------------------------------------------------------
  it("SEC-49b: user_store_role con un local de B → null; con el propio, el rol", async () => {
    const foreign = await rpc(ctx.ownerA.client, "user_store_role", { p_store_id: ctx.storeB });
    expect(foreign.error).toBeNull();
    expect(foreign.data).toBeNull();
    const own = await rpc(ctx.ownerA.client, "user_store_role", { p_store_id: ctx.storeA });
    expect(own.error).toBeNull();
    expect(own.data).toBe("owner");
  });

  it("SEC-49b: owner_dashboard_stats con un local de B → null; con el propio, datos de A", async () => {
    const foreign = await rpc(ctx.ownerA.client, "owner_dashboard_stats", { p_store_id: ctx.storeB });
    expect(foreign.error).toBeNull();
    expect(foreign.data).toBeNull();

    const own = await rpc(ctx.ownerA.client, "owner_dashboard_stats", { p_store_id: ctx.storeA });
    expect(own.error).toBeNull();
    const data = own.data as { by_store: { store_id: string }[]; by_hour: unknown[] };
    expect(data.by_store.map((s) => s.store_id)).toEqual([ctx.storeA]);
    expect(data.by_hour).toHaveLength(24);

    const all = await rpc(ctx.ownerA.client, "owner_dashboard_stats", { p_store_id: null });
    expect(all.error).toBeNull();
    const ids = (all.data as { by_store: { store_id: string }[] }).by_store.map((s) => s.store_id);
    expect(ids).toContain(ctx.storeA);
    expect(ids).not.toContain(ctx.storeB);
  });
});
