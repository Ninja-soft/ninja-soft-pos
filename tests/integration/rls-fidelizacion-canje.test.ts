// @vitest-environment node
// =============================================================================
// PRD-07 (ADR-298) · Fidelización: canje de puntos a saldo a favor, contra la
// base (migración 20270212140000_prd07_canje_puntos.sql):
//   · canjear 100 puntos crea 100 × point_value de saldo a favor y la venta
//     siguiente lo usa con el medio store_credit (sin sumar puntos por esa
//     parte). El libro cuadra con el saldo;
//   · saldo insuficiente y canje mínimo: se rechaza sin escribir nada;
//   · concurrencia: dos canjes a la vez por todo el saldo → uno solo pasa,
//     nunca saldo negativo;
//   · idempotencia: misma clave = mismo canje (también en paralelo); la misma
//     clave con otros datos se rechaza;
//   · permisos: el cajero canjea; solo lectura no; el otro negocio no ve al
//     cliente; sin la feature no se canjea; con el programa pausado tampoco;
//   · la línea de tiempo del cliente 360 muestra los eventos de puntos.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd07-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PRICE = 1000;
const POINT_VALUE = 2;

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  cashier: User;
  viewer: User;
  ownerB: User;
  userIds: string[];
  shift: string;
  product: string;
  ana: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

type Redeem = { id: string; points: number; amount: number; balance: number; store_credit: number; store_credit_movement_id: string; replayed: boolean };
type LedgerRow = { id: string; kind: string; points: number; amount: number | null; client_request_id: string | null; store_credit_movement_id: string | null };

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
  return { id, client };
}

async function setAddon(key: string, on: boolean) {
  if (on) {
    const { error } = await ctx.admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: key, status: "active", source: "granted" } as never);
    if (error) throw error;
  } else {
    const { error } = await ctx.admin.from("subscription_addons").delete().eq("tenant_id", ctx.tenant).eq("addon_key", key);
    if (error) throw error;
  }
}

async function addCustomer(name: string): Promise<string> {
  const { data, error } = await ctx.admin
    .from("customers")
    .insert({ tenant_id: ctx.tenant, name: `${name} ${STAMP}` } as never)
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("customer");
  return (data as { id: string }).id;
}

/** Venta de qty × $1.000 con cliente (cada $100 = 1 punto → qty × 10 puntos). */
async function sell(customer: string, qty: number, payments?: { method: string; amount: number }[]): Promise<string> {
  const r = await rpc(ctx.owner.client, "create_sale", {
    p_cash_shift_id: ctx.shift,
    p_items: [{ product_id: ctx.product, quantity: qty, unit_price: PRICE, discount: 0 }],
    p_payments: payments ?? [{ method: "cash", amount: qty * PRICE }],
    p_customer_id: customer,
  });
  if (r.error) throw new Error(r.error.message);
  return (r.data as { sale_id: string }).sale_id;
}

async function ledgerOf(customer: string): Promise<LedgerRow[]> {
  const { data, error } = await ctx.admin
    .from("customer_points_ledger")
    .select("id, kind, points, amount, client_request_id, store_credit_movement_id")
    .eq("customer_id", customer)
    .order("created_at");
  if (error) throw new Error(error.message);
  return (data ?? []) as LedgerRow[];
}

async function storeCreditOf(customer: string): Promise<number> {
  const { data, error } = await ctx.admin.from("store_credit_movements").select("delta").eq("customer_id", customer);
  if (error) throw new Error(error.message);
  return ((data ?? []) as { delta: number }[]).reduce((s, r) => s + Number(r.delta), 0);
}

async function pointsOf(c: SupabaseClient, customer: string): Promise<{ balance: number; available: number }> {
  const r = await rpc(c, "customer_points_balance", { p_customer: customer });
  if (r.error) throw new Error(r.error.message);
  return r.data as { balance: number; available: number };
}

const redeem = (c: SupabaseClient, customer: string, points: number, key: string | null = randomUUID()) =>
  rpc(c, "loyalty_redeem", { p_customer: customer, p_points: points, p_client_request_id: key });

const sum = (rows: { points: number }[]) => rows.reduce((s, r) => s + r.points, 0);

describe.skipIf(!enabled)("PRD-07 · fidelización: canje a saldo a favor", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const t = await admin
      .from("tenants")
      .insert([
        { name: `PRD07 ${STAMP}`, slug: `p7-${STAMP}`, status: "active" },
        { name: `PRD07 B ${STAMP}`, slug: `p7b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (t.error || !t.data) throw t.error ?? new Error("tenants");
    const rows = t.data as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `p7-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `p7b-${STAMP}`)!.id;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.viewer = await makeUser(admin, `ver-${STAMP}@test.local`, ctx.tenant, "viewer");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.viewer.id, ctx.ownerB.id);

    const st = await ctx.owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    const store = (st.data as { id: string }).id;

    const pr = await admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Remera ${STAMP}`, price: PRICE, stock: 0, track_stock: false } as never)
      .select("id")
      .single();
    if (pr.error || !pr.data) throw pr.error ?? new Error("product");
    ctx.product = (pr.data as { id: string }).id;

    ctx.ana = await addCustomer("Ana");

    const reg = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: store, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
    const sh = await rpc(ctx.owner.client, "open_cash_shift", {
      p_register_id: (reg.data as { id: string }).id,
      p_opening_amount: 0,
    });
    if (sh.error) throw new Error(sh.error.message);
    ctx.shift = sh.data as string;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("subscription_addons").delete().eq("tenant_id", ctx.tenant);
    await admin.from("tenants").delete().in("id", [ctx.tenant, ctx.tenantB]);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("sin la feature: no se canjea", async () => {
    const r = await redeem(ctx.owner.client, ctx.ana, 10);
    expect(r.error?.message).toMatch(/feature_not_in_plan: fidelizacion/);
  });

  it("con la feature: el dueño configura valor del punto y canje mínimo; la venta suma puntos", async () => {
    await setAddon("fidelizacion", true);
    await setAddon("clientes_360", true);
    const bad = await rpc(ctx.owner.client, "loyalty_program_save", { p_program: { min_redeem_points: 0 } });
    expect(bad.error?.message).toMatch(/invalid_program/);
    const cfg = await rpc(ctx.owner.client, "loyalty_program_save", {
      p_program: { amount_per_point: 100, points_per_step: 1, point_value: POINT_VALUE, min_redeem_points: 50 },
    });
    expect(cfg.error).toBeNull();
    expect(cfg.data).toMatchObject({ min_redeem_points: 50 });

    await sell(ctx.ana, 10);
    expect(await pointsOf(ctx.owner.client, ctx.ana)).toMatchObject({ balance: 100, available: 100 });
  });

  it("el cajero canjea 100 puntos: $200 de saldo a favor, libro y auditoría; la venta siguiente lo usa", async () => {
    const scBefore = await storeCreditOf(ctx.ana);
    const r = await redeem(ctx.cashier.client, ctx.ana, 100);
    expect(r.error).toBeNull();
    const res = r.data as Redeem;
    expect(res).toMatchObject({ points: 100, balance: 0, replayed: false });
    expect(Number(res.amount)).toBe(100 * POINT_VALUE);
    expect(Number(res.store_credit)).toBe(scBefore + 200);
    expect(await storeCreditOf(ctx.ana)).toBe(scBefore + 200);

    const rows = await ledgerOf(ctx.ana);
    const red = rows.find((x) => x.id === res.id)!;
    expect(red).toMatchObject({ kind: "redeem", points: -100, store_credit_movement_id: res.store_credit_movement_id });
    expect(Number(red.amount)).toBe(200);
    expect(sum(rows)).toBe((await pointsOf(ctx.owner.client, ctx.ana)).balance);

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action, actor_user_id, after_data")
      .eq("tenant_id", ctx.tenant)
      .eq("action", "loyalty_points_redeemed")
      .eq("entity_id", ctx.ana);
    expect(audit ?? []).toHaveLength(1);
    expect((audit![0] as { actor_user_id: string }).actor_user_id).toBe(ctx.cashier.id);

    // Venta de $1.000: $200 con saldo a favor y $800 en efectivo. Suma 8 puntos
    // (lo cobrado con saldo a favor no suma).
    const sale = await sell(ctx.ana, 1, [
      { method: "store_credit", amount: 200 },
      { method: "cash", amount: 800 },
    ]);
    expect(sale).toBeTruthy();
    expect(await storeCreditOf(ctx.ana)).toBe(scBefore);
    expect((await pointsOf(ctx.owner.client, ctx.ana)).balance).toBe(8);
  });

  it("saldo insuficiente y canje mínimo: se rechaza sin escribir nada", async () => {
    const before = await ledgerOf(ctx.ana);
    const sc = await storeCreditOf(ctx.ana);
    await sell(ctx.ana, 10); // +100
    const bal = (await pointsOf(ctx.owner.client, ctx.ana)).balance;
    const over = await redeem(ctx.cashier.client, ctx.ana, bal + 1);
    expect(over.error?.message).toMatch(/insufficient_points/);
    const low = await redeem(ctx.cashier.client, ctx.ana, 49);
    expect(low.error?.message).toMatch(/below_min_redeem/);
    const zero = await redeem(ctx.cashier.client, ctx.ana, 0);
    expect(zero.error?.message).toMatch(/invalid_points/);
    expect((await ledgerOf(ctx.ana)).length).toBe(before.length + 1);
    expect(await storeCreditOf(ctx.ana)).toBe(sc);
  });

  it("concurrencia: dos canjes a la vez por todo el saldo → uno solo pasa, sin saldo negativo", async () => {
    const beto = await addCustomer("Beto");
    await sell(beto, 10); // 100 puntos
    const [a, b] = await Promise.all([redeem(ctx.cashier.client, beto, 100), redeem(ctx.owner.client, beto, 100)]);
    const oks = [a, b].filter((x) => !x.error);
    const errs = [a, b].filter((x) => x.error);
    expect(oks).toHaveLength(1);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.error!.message).toMatch(/insufficient_points/);
    const rows = await ledgerOf(beto);
    expect(rows.filter((x) => x.kind === "redeem")).toHaveLength(1);
    expect(sum(rows)).toBe(0);
    expect(await storeCreditOf(beto)).toBe(200);
  });

  it("idempotencia: la misma clave devuelve el mismo canje, también en paralelo", async () => {
    const caro = await addCustomer("Caro");
    await sell(caro, 20); // 200 puntos
    const key = randomUUID();
    const [a, b] = await Promise.all([redeem(ctx.cashier.client, caro, 60, key), redeem(ctx.cashier.client, caro, 60, key)]);
    expect(a.error).toBeNull();
    expect(b.error).toBeNull();
    expect((a.data as Redeem).id).toBe((b.data as Redeem).id);
    expect([(a.data as Redeem).replayed, (b.data as Redeem).replayed].sort()).toEqual([false, true]);

    const again = await redeem(ctx.cashier.client, caro, 60, key);
    expect(again.error).toBeNull();
    expect(again.data).toMatchObject({ id: (a.data as Redeem).id, replayed: true, balance: 140 });

    const rows = await ledgerOf(caro);
    expect(rows.filter((x) => x.kind === "redeem")).toHaveLength(1);
    expect(rows.find((x) => x.kind === "redeem")!.client_request_id).toBe(key);
    expect(await storeCreditOf(caro)).toBe(120);

    const mismatch = await redeem(ctx.cashier.client, caro, 70, key);
    expect(mismatch.error?.message).toMatch(/idempotency_key_mismatch/);
    expect(sum(await ledgerOf(caro))).toBe(140);
  });

  it("solo lectura no canjea; el libro no se escribe por el Data API", async () => {
    const r = await redeem(ctx.viewer.client, ctx.ana, 50);
    expect(r.error).not.toBeNull();
    expect(r.error!.code === "42501" || /forbidden/.test(r.error!.message)).toBe(true);
    const ins = await ctx.cashier.client
      .from("customer_points_ledger")
      .insert({ tenant_id: ctx.tenant, customer_id: ctx.ana, kind: "redeem", points: -1 } as never);
    expect(ins.error).not.toBeNull();
  });

  it("otro negocio: no canjea ni ve los puntos del cliente", async () => {
    const before = sum(await ledgerOf(ctx.ana));
    const r = await redeem(ctx.ownerB.client, ctx.ana, 50);
    expect(r.error).not.toBeNull();
    const { data: led } = await ctx.ownerB.client.from("customer_points_ledger").select("id").eq("customer_id", ctx.ana);
    expect(led ?? []).toHaveLength(0);
    expect(sum(await ledgerOf(ctx.ana))).toBe(before);
  });

  it("la línea de tiempo 360 muestra los movimientos de puntos", async () => {
    const r = await rpc(ctx.owner.client, "customer_360_timeline", { p_customer: ctx.ana, p_kinds: ["points"], p_limit: 50 });
    expect(r.error).toBeNull();
    const items = (r.data as { items: { kind: string; sub: string; amount: number }[] }).items;
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.kind === "points")).toBe(true);
    expect(items.some((i) => i.sub === "redeem" && Number(i.amount) === -100)).toBe(true);
    expect(items.some((i) => i.sub === "earn")).toBe(true);
  });

  it("programa pausado o sin la feature: no se canjea (los puntos se conservan)", async () => {
    const bal = (await pointsOf(ctx.owner.client, ctx.ana)).balance;
    const pause = await rpc(ctx.owner.client, "loyalty_program_save", { p_program: { is_active: false } });
    expect(pause.error).toBeNull();
    const paused = await redeem(ctx.cashier.client, ctx.ana, 50);
    expect(paused.error?.message).toMatch(/loyalty_program_inactive/);
    await rpc(ctx.owner.client, "loyalty_program_save", { p_program: { is_active: true } });

    await setAddon("fidelizacion", false);
    const off = await redeem(ctx.cashier.client, ctx.ana, 50);
    expect(off.error?.message).toMatch(/feature_not_in_plan: fidelizacion/);
    expect((await pointsOf(ctx.owner.client, ctx.ana)).balance).toBe(bal);
  });
});
