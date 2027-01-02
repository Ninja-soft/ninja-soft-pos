// @vitest-environment node
// =============================================================================
// PRD-20 (ADR-333): pos_sale_timings (segundos y toques por venta).
//
//   * El cajero registra el timing de SU venta; el reintento (upsert con
//     ignoreDuplicates) no duplica ni tira.
//   * No se puede insertar el timing de una venta de otro negocio (ni con el
//     tenant propio ni poniendo el ajeno), ni de una venta de otro cajero.
//   * Sin UPDATE ni DELETE desde el Data API. El viewer no inserta.
//   * Con pos_settings.measure_sale_timing = false el servidor lo rechaza.
//   * internal_tenant_activation devuelve la mediana de segundos y toques.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd20${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  cashierA: User;
  ownerA: User;
  viewerA: User;
  ownerB: User;
  internalScoped: SupabaseClient;
  userIds: string[];
  saleCashier: string;
  saleCashier2: string;
  saleOwner: string;
  saleB: string;
};
const ctx = {} as Ctx;

async function makeUser(
  admin: SupabaseClient,
  email: string,
  tenantId: string,
  role: string | null,
  appMeta: Record<string, unknown> = {},
  headers?: Record<string, string>,
): Promise<User> {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId, ...appMeta },
  });
  if (error) throw error;
  const id = data.user!.id;
  await admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  if (role) {
    const { error: tuErr } = await admin
      .from("tenant_users")
      .insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
    if (tuErr) throw tuErr;
  }
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false }, ...(headers ? { global: { headers } } : {}) });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

const timing = (saleId: string, extra: Record<string, unknown> = {}) => ({
  sale_id: saleId,
  ms: 8000,
  taps: 6,
  items: 2,
  is_touch: true,
  ...extra,
});

const insert = (c: SupabaseClient, rows: Record<string, unknown>[]) =>
  c.from("pos_sale_timings" as never).upsert(rows as never, { onConflict: "sale_id", ignoreDuplicates: true });

async function countFor(saleId: string) {
  const { count } = await ctx.admin
    .from("pos_sale_timings" as never)
    .select("id", { count: "exact", head: true })
    .eq("sale_id", saleId);
  return count ?? 0;
}

describe.skipIf(!enabled)("PRD-20 · segundos y toques por venta", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const tenants = await admin
      .from("tenants")
      .insert([
        { name: `PRD20 ${STAMP}`, slug: `a-${STAMP}`, status: "active" },
        { name: `PRD20B ${STAMP}`, slug: `b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (tenants.error || !tenants.data) throw tenants.error ?? new Error("tenants");
    ctx.tenantA = tenants.data.find((t) => t.slug === `a-${STAMP}`)!.id;
    ctx.tenantB = tenants.data.find((t) => t.slug === `b-${STAMP}`)!.id;

    ctx.cashierA = await makeUser(admin, `caja-${STAMP}@test.local`, ctx.tenantA, "cashier");
    ctx.ownerA = await makeUser(admin, `ownera-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.viewerA = await makeUser(admin, `viewa-${STAMP}@test.local`, ctx.tenantA, "viewer");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    const internal = await makeUser(
      admin,
      `int-${STAMP}@test.local`,
      ctx.tenantB,
      null,
      { is_internal: true, internal_level: "admin" },
      { "x-ninja-scope": "internal" },
    );
    ctx.internalScoped = internal.client;
    ctx.userIds.push(ctx.cashierA.id, ctx.ownerA.id, ctx.viewerA.id, ctx.ownerB.id, internal.id);

    const stores = await admin
      .from("stores")
      .insert([
        { tenant_id: ctx.tenantA, name: "Centro" },
        { tenant_id: ctx.tenantB, name: "Centro B" },
      ])
      .select("id, tenant_id");
    if (stores.error || !stores.data) throw stores.error ?? new Error("stores");
    const storeA = stores.data.find((s) => s.tenant_id === ctx.tenantA)!.id;
    const storeB = stores.data.find((s) => s.tenant_id === ctx.tenantB)!.id;

    ctx.saleCashier = randomUUID();
    ctx.saleCashier2 = randomUUID();
    ctx.saleOwner = randomUUID();
    ctx.saleB = randomUUID();
    const base = { subtotal: 100, total: 100, status: "completed" };
    const sales = await admin.from("sales").insert([
      { ...base, id: ctx.saleCashier, tenant_id: ctx.tenantA, store_id: storeA, number: 920001, created_by: ctx.cashierA.id },
      { ...base, id: ctx.saleCashier2, tenant_id: ctx.tenantA, store_id: storeA, number: 920002, created_by: ctx.cashierA.id },
      { ...base, id: ctx.saleOwner, tenant_id: ctx.tenantA, store_id: storeA, number: 920003, created_by: ctx.ownerA.id },
      { ...base, id: ctx.saleB, tenant_id: ctx.tenantB, store_id: storeB, number: 920004, created_by: ctx.ownerB.id },
    ] as never);
    if (sales.error) throw sales.error;
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenantA) return;
    for (const t of [ctx.tenantA, ctx.tenantB]) {
      await admin.from("pos_sale_timings" as never).delete().eq("tenant_id", t);
      await admin.from("sales").delete().eq("tenant_id", t);
      await admin.from("stores").delete().eq("tenant_id", t);
      await admin.from("pos_settings").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("el cajero registra el timing de su venta y el reintento no duplica", async () => {
    const r1 = await insert(ctx.cashierA.client, [timing(ctx.saleCashier)]);
    expect(r1.error).toBeNull();
    const r2 = await insert(ctx.cashierA.client, [timing(ctx.saleCashier, { ms: 99_000 })]);
    expect(r2.error).toBeNull();
    expect(await countFor(ctx.saleCashier)).toBe(1);
    const { data } = await ctx.admin
      .from("pos_sale_timings" as never)
      .select("tenant_id, ms, taps, items, is_touch")
      .eq("sale_id", ctx.saleCashier)
      .single();
    expect(data).toEqual({ tenant_id: ctx.tenantA, ms: 8000, taps: 6, items: 2, is_touch: true });
  });

  it("no se puede insertar el timing de una venta de otro negocio", async () => {
    const propio = await insert(ctx.ownerB.client, [timing(ctx.saleCashier2)]);
    expect(propio.error).not.toBeNull();
    const ajeno = await insert(ctx.ownerB.client, [timing(ctx.saleCashier2, { tenant_id: ctx.tenantA })]);
    expect(ajeno.error).not.toBeNull();
    const alReves = await insert(ctx.cashierA.client, [timing(ctx.saleB, { tenant_id: ctx.tenantB })]);
    expect(alReves.error).not.toBeNull();
    expect(await countFor(ctx.saleCashier2)).toBe(0);
    expect(await countFor(ctx.saleB)).toBe(0);
  });

  it("sólo el cajero que hizo la venta; el viewer no inserta", async () => {
    const otroCajero = await insert(ctx.cashierA.client, [timing(ctx.saleOwner)]);
    expect(otroCajero.error).not.toBeNull();
    const viewer = await insert(ctx.viewerA.client, [timing(ctx.saleCashier2)]);
    expect(viewer.error).not.toBeNull();
    expect(await countFor(ctx.saleOwner)).toBe(0);
  });

  it("sin UPDATE ni DELETE desde el Data API", async () => {
    await ctx.ownerA.client.from("pos_sale_timings" as never).update({ ms: 1 } as never).eq("sale_id", ctx.saleCashier);
    await ctx.ownerA.client.from("pos_sale_timings" as never).delete().eq("sale_id", ctx.saleCashier);
    const { data } = await ctx.admin
      .from("pos_sale_timings" as never)
      .select("ms")
      .eq("sale_id", ctx.saleCashier)
      .single();
    expect((data as { ms: number } | null)?.ms).toBe(8000);
  });

  it("otro negocio no lee los timings", async () => {
    const { data } = await ctx.ownerB.client.from("pos_sale_timings" as never).select("id").eq("tenant_id", ctx.tenantA);
    expect(data ?? []).toEqual([]);
  });

  it("con el switch apagado el servidor rechaza la medición", async () => {
    const off = await ctx.admin
      .from("pos_settings")
      .upsert({ tenant_id: ctx.tenantA, measure_sale_timing: false } as never);
    expect(off.error).toBeNull();
    const r = await insert(ctx.cashierA.client, [timing(ctx.saleCashier2)]);
    expect(r.error).not.toBeNull();
    expect(await countFor(ctx.saleCashier2)).toBe(0);
    await ctx.admin.from("pos_settings").update({ measure_sale_timing: true } as never).eq("tenant_id", ctx.tenantA);
    const on = await insert(ctx.cashierA.client, [timing(ctx.saleCashier2, { ms: 12000, taps: 10 })]);
    expect(on.error).toBeNull();
  });

  it("la activación muestra la mediana de segundos y toques", async () => {
    const { data, error } = await ctx.internalScoped.rpc("internal_tenant_activation" as never, { p_tenant: ctx.tenantA } as never);
    expect(error).toBeNull();
    expect(data).toMatchObject({ sale_timing_count: 2, sale_timing_median_seconds: 10, sale_timing_median_taps: 8 });
    const sinScope = await ctx.ownerA.client.rpc("internal_tenant_activation" as never, { p_tenant: ctx.tenantA } as never);
    expect(sinScope.error?.message).toMatch(/forbidden/);
  });

  it("ninguna policy nueva filtra con is_internal() (ADR-052)", async () => {
    const { data, error } = await ctx.admin.rpc("rls_internal_scope_leaks" as never);
    expect(error).toBeNull();
    expect(data ?? []).toEqual([]);
  });
});
