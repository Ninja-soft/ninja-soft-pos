// @vitest-environment node
// =============================================================================
// PRD-69 · Cuenta de ventas offline del turno que quedaron en revisión.
//
// El aviso del cierre de caja y el del Z leen offline_sales con la misma
// consulta que offlineApi.shiftReviewCount (sin RPC nueva):
//   count(*) where cash_shift_id = <turno> and status = 'needs_review'
// El alcance lo da la RLS vigente de offline_sales (ADR-077):
//   * dueño y encargado: todas las del turno;
//   * cajero: sólo las que mandó él;
//   * otro negocio y anon: 0.
// Las sincronizadas antes del cierre no cuentan, y el Z no cambia.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción (guard de host local).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(URL_ ?? "");
const enabled = Boolean(URL_ && ANON && SERVICE && isLocal);

const STAMP = `prd69-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PRICE = 1000;
const OPENING = 5000;

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;
type Row = Record<string, unknown>;

const ctx = {
  userIds: [] as string[],
  tenants: [] as string[],
} as {
  admin: SupabaseClient;
  owner: SupabaseClient;
  manager: SupabaseClient;
  cashier: SupabaseClient;
  ownerB: SupabaseClient;
  anon: SupabaseClient;
  ids: Record<string, string>;
  tenant: string;
  register: string;
  product: string;
  shift: string;
  z: Row;
  userIds: string[];
  tenants: string[];
};

// Misma consulta que modules/pos/offline/api.ts → shiftReviewCount.
async function reviewCount(c: SupabaseClient, shiftId: string): Promise<number> {
  const { count, error } = await c
    .from("offline_sales" as never)
    .select("id", { count: "exact", head: true })
    .eq("cash_shift_id", shiftId)
    .eq("status", "needs_review");
  if (error) throw new Error(error.message);
  return count ?? 0;
}

function offlineSale(shift: string): Row {
  return {
    items: [{ product_id: ctx.product, quantity: 1, unit_price: PRICE, discount: 0 }],
    payments: [{ method: "debit", amount: PRICE }],
    discount_total: 0,
    customer_id: null,
    notes: null,
    extras: [],
    promo_discount: 0,
    promo_id: null,
    promo_name: null,
    cash_shift_id: shift,
  };
}

async function sync(c: SupabaseClient, userId: string, shift: string) {
  const r = await rpc(c, "sync_offline_sale", {
    p_client_sale_id: randomUUID(),
    p_sale: offlineSale(shift),
    p_meta: { sold_at: new Date(Date.now() - 5 * 60_000).toISOString(), user_id: userId, integrity: "ok" },
  });
  if (r.error) throw new Error(r.error.message);
  return r.data as { status: string };
}

async function signIn(email: string) {
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (error) throw error;
  return client;
}

async function makeTenant(suffix: string) {
  const { data, error } = await ctx.admin
    .from("tenants")
    .insert({ name: `PRD69 ${suffix} ${STAMP}`, slug: `${STAMP}-${suffix}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("tenant");
  const id = (data as { id: string }).id;
  ctx.tenants.push(id);
  return id;
}

async function makeUser(name: string, tenantId: string, role: string) {
  const email = `${name}-${STAMP}@test.local`;
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  ctx.userIds.push(id);
  await ctx.admin.from("users").upsert({ id, email, full_name: name });
  const { error: tuErr } = await ctx.admin
    .from("tenant_users")
    .insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  ctx.ids[name] = id;
  return signIn(email);
}

describe.skipIf(!enabled)("PRD-69 · ventas offline del turno en revisión (aviso del cierre y del Z)", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    ctx.ids = {};
    ctx.tenant = await makeTenant("a");
    const tenantB = await makeTenant("b");
    ctx.owner = await makeUser("owner", ctx.tenant, "owner");
    ctx.manager = await makeUser("manager", ctx.tenant, "manager");
    ctx.cashier = await makeUser("cashier", ctx.tenant, "cashier");
    ctx.ownerB = await makeUser("ownerb", tenantB, "owner");

    const st = await ctx.owner.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    const reg = await ctx.owner
      .from("cash_registers")
      .insert({ store_id: (st.data as unknown as { id: string }).id, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("register");
    ctx.register = (reg.data as unknown as { id: string }).id;

    const pr = await ctx.admin
      .from("products")
      .insert({
        tenant_id: ctx.tenant,
        name: `Libre ${STAMP}`,
        price: PRICE,
        cost: PRICE / 2,
        track_stock: false,
        stock: 0,
      } as never)
      .select("id")
      .single();
    if (pr.error || !pr.data) throw pr.error ?? new Error("product");
    ctx.product = (pr.data as unknown as { id: string }).id;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    // audit_logs es inmutable (ADR-083): si el negocio no se puede borrar, queda.
    for (const t of ctx.tenants) await ctx.admin.from("tenants").delete().eq("id", t);
    for (const id of ctx.userIds) {
      await ctx.admin.from("users").delete().eq("id", id);
      await ctx.admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("1. turno abierto con una offline sincronizada: no hay nada en revisión", async () => {
    const r = await rpc(ctx.owner, "open_cash_shift", { p_register_id: ctx.register, p_opening_amount: OPENING });
    if (r.error) throw new Error(r.error.message);
    ctx.shift = r.data as string;
    expect((await sync(ctx.owner, ctx.ids.owner!, ctx.shift)).status).toBe("synced");
    expect(await reviewCount(ctx.owner, ctx.shift)).toBe(0);
  });

  it("2. sincronizadas después del cierre: cuentan en revisión y el Z no cambia", async () => {
    const close = await rpc(ctx.owner, "close_cash_shift", { p_shift_id: ctx.shift, p_closing_amount: OPENING });
    expect(close.error).toBeNull();
    const { data: z } = await ctx.admin.from("cash_z_closures").select("*").eq("cash_shift_id", ctx.shift).single();
    ctx.z = z as Row;

    expect((await sync(ctx.owner, ctx.ids.owner!, ctx.shift)).status).toBe("needs_review");
    expect((await sync(ctx.cashier, ctx.ids.cashier!, ctx.shift)).status).toBe("needs_review");

    const { data: zAfter } = await ctx.admin.from("cash_z_closures").select("*").eq("cash_shift_id", ctx.shift).single();
    expect(zAfter).toEqual(ctx.z);
  });

  it("3. alcance por rol: dueño y encargado ven todas; el cajero, las suyas", async () => {
    expect(await reviewCount(ctx.owner, ctx.shift)).toBe(2);
    expect(await reviewCount(ctx.manager, ctx.shift)).toBe(2);
    expect(await reviewCount(ctx.cashier, ctx.shift)).toBe(1);
  });

  it("4. otro negocio y anon no ven nada del turno", async () => {
    expect(await reviewCount(ctx.ownerB, ctx.shift)).toBe(0);
    const { count, error } = await ctx.anon
      .from("offline_sales" as never)
      .select("id", { count: "exact", head: true })
      .eq("cash_shift_id", ctx.shift)
      .eq("status", "needs_review");
    // anon tiene SELECT en la tabla (grants explícitos, ADR del Data API),
    // pero la política offline_sales_select exige current_tenant_id(): 0 filas.
    // Si algún día se le saca el grant, el error de permiso también vale.
    expect(error ? 0 : (count ?? 0)).toBe(0);
  });
});
