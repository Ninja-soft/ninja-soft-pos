// @vitest-environment node
// =============================================================================
// PRD-08 (ADR-296) · Gift cards: emisión al vender, contra la base
// (migración 20270212120000_prd08_gift_cards.sql):
//   · sin la feature `gift_cards` no se marca un producto como gift card ni se
//     vende (feature_not_in_plan: gift_cards);
//   · vender una gift card de $5.000 emite un vale origin='gift_card' sin
//     cliente, con código al azar GC-XXXX-XXXX-XXXX-XXXX; la auditoría guarda
//     hash + últimos 4, nunca el código;
//   · se canjea con el flujo de vales (redeem_store_credit_voucher → saldo a
//     favor) una sola vez, y la venta siguiente la consume con store_credit;
//   · el reintento de create_sale (SEC-43) no emite otra gift card;
//   · anular la venta deja sus gift cards en 'void'; con una usada se rechaza
//     (gift_card_used); la devolución anula una por unidad devuelta;
//   · RLS: otro negocio no las ve ni las canjea; el cajero no las crea ni las
//     modifica por el Data API.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHash, randomUUID } from "node:crypto";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd08-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const CODE_RE = /^GC-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;

type User = { id: string; client: SupabaseClient };
type Voucher = {
  id: string;
  code: string;
  amount: number;
  status: string;
  origin: string;
  customer_id: string | null;
  sale_id: string;
  sale_item_id: string;
  unit_index: number;
  code_hash: string;
  code_last4: string;
  expires_at: string | null;
};
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenant2: string;
  owner: User;
  cashier: User;
  owner2: User;
  userIds: string[];
  shift: string;
  gift: string;
  remera: string;
  customer: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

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

async function makeTenant(admin: SupabaseClient, name: string): Promise<string> {
  const t = await admin
    .from("tenants")
    .insert({ name: `${name} ${STAMP}`, slug: `${name.toLowerCase()}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (t.error || !t.data) throw t.error ?? new Error("tenant");
  return (t.data as { id: string }).id;
}

const item = (productId: string, quantity: number, unitPrice: number) => ({
  product_id: productId,
  quantity,
  unit_price: unitPrice,
  discount: 0,
});

const sell = (args: Record<string, unknown>) =>
  rpc(ctx.cashier.client, "create_sale", { p_cash_shift_id: ctx.shift, ...args });

async function sellGift(qty: number, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await sell({
    p_items: [item(ctx.gift, qty, 5000)],
    p_payments: [{ method: "cash", amount: 5000 * qty }],
    ...extra,
  });
  if (r.error) throw new Error(r.error.message);
  return (r.data as { sale_id: string }).sale_id;
}

/** Gift cards de una venta (lectura del dueño, con RLS). */
async function cardsOf(saleId: string): Promise<Voucher[]> {
  const { data, error } = await ctx.owner.client
    .from("store_credit_vouchers" as never)
    .select("id, code, amount, status, origin, customer_id, sale_id, sale_item_id, unit_index, code_hash, code_last4, expires_at")
    .eq("sale_id", saleId)
    .order("unit_index");
  if (error) throw error;
  return (data ?? []) as unknown as Voucher[];
}

async function setAddon(on: boolean) {
  if (on) {
    const { error } = await ctx.admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: "gift_cards", status: "active", source: "granted" } as never);
    if (error) throw error;
  } else {
    const { error } = await ctx.admin
      .from("subscription_addons")
      .delete()
      .eq("tenant_id", ctx.tenant)
      .eq("addon_key", "gift_cards");
    if (error) throw error;
  }
}

async function balance(customerId: string): Promise<{ sum: number; rows: number }> {
  const { data, error } = await ctx.admin
    .from("store_credit_movements")
    .select("delta")
    .eq("tenant_id", ctx.tenant)
    .eq("customer_id", customerId);
  if (error) throw error;
  const rows = (data ?? []) as { delta: number }[];
  return { sum: rows.reduce((a, r) => a + Number(r.delta), 0), rows: rows.length };
}

describe.skipIf(!enabled)("PRD-08 · gift cards: emisión al vender", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    ctx.tenant = await makeTenant(admin, "PRD08A");
    ctx.tenant2 = await makeTenant(admin, "PRD08B");

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.owner2 = await makeUser(admin, `owner2-${STAMP}@test.local`, ctx.tenant2, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.owner2.id);

    const st = await ctx.owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    const store = (st.data as { id: string }).id;

    const p = await admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Remera ${STAMP}`, price: 5000, stock: 0, track_stock: false } as never)
      .select("id")
      .single();
    if (p.error || !p.data) throw p.error ?? new Error("product");
    ctx.remera = (p.data as { id: string }).id;

    const c = await admin
      .from("customers")
      .insert({ tenant_id: ctx.tenant, name: `Cliente ${STAMP}` } as never)
      .select("id")
      .single();
    if (c.error || !c.data) throw c.error ?? new Error("customer");
    ctx.customer = (c.data as { id: string }).id;

    const reg = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: store, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
    const sh = await rpc(ctx.cashier.client, "open_cash_shift", {
      p_register_id: (reg.data as { id: string }).id,
      p_opening_amount: 50_000,
    });
    if (sh.error) throw new Error(sh.error.message);
    ctx.shift = sh.data as string;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenant, ctx.tenant2].filter(Boolean)) {
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      await admin.from("store_credit_movements").delete().eq("tenant_id", t);
      await admin.from("store_credit_vouchers" as never).delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("sin la feature: no se marca un producto como gift card", async () => {
    const r = await ctx.owner.client
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Gift ${STAMP}`, price: 5000, is_gift_card: true } as never)
      .select("id")
      .single();
    expect(r.error?.message).toMatch(/feature_not_in_plan: gift_cards/);
    const r2 = await ctx.owner2.client
      .from("products")
      .insert({ tenant_id: ctx.tenant2, name: `Gift2 ${STAMP}`, price: 5000, is_gift_card: true } as never)
      .select("id")
      .single();
    expect(r2.error?.message).toMatch(/feature_not_in_plan: gift_cards/);
  });

  it("con la feature: el producto gift card queda sin stock", async () => {
    await setAddon(true);
    const r = await ctx.owner.client
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Gift ${STAMP}`, price: 5000, stock: 0, track_stock: true, is_gift_card: true } as never)
      .select("id, track_stock, is_gift_card")
      .single();
    expect(r.error).toBeNull();
    const row = r.data as unknown as { id: string; track_stock: boolean; is_gift_card: boolean };
    expect(row.is_gift_card).toBe(true);
    expect(row.track_stock).toBe(false);
    ctx.gift = row.id;
  });

  it("vender una gift card de $5.000 emite un código canjeable sin cliente; la auditoría no lleva el código", async () => {
    const saleId = await sellGift(1);
    const cards = await cardsOf(saleId);
    expect(cards).toHaveLength(1);
    const v = cards[0]!;
    expect(v).toMatchObject({ origin: "gift_card", status: "active", customer_id: null, unit_index: 1 });
    expect(Number(v.amount)).toBe(5000);
    expect(v.code).toMatch(CODE_RE);
    expect(v.code_hash).toBe(sha256(v.code));
    expect(v.code_last4).toBe(v.code.slice(-4));
    // Vence a los 365 días por defecto.
    const days = (new Date(v.expires_at!).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(364);
    expect(days).toBeLessThan(366);

    const { data: logs, error } = await ctx.admin
      .from("audit_logs")
      .select("action, after_data")
      .eq("tenant_id", ctx.tenant)
      .eq("entity_id", v.id);
    expect(error).toBeNull();
    const issued = (logs ?? []).filter((l) => (l as { action: string }).action === "gift_card_issued");
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({ after_data: { code_hash: v.code_hash, code_last4: v.code_last4, sale_id: saleId } });
    expect(JSON.stringify(logs)).not.toContain(v.code);
  });

  it("se canjea una sola vez como saldo a favor y la venta siguiente lo consume con store_credit", async () => {
    const saleId = await sellGift(1);
    const [v] = await cardsOf(saleId);
    const before = await balance(ctx.customer);

    const r = await rpc(ctx.cashier.client, "redeem_store_credit_voucher", {
      p_code: v!.code.toLowerCase(),
      p_customer_id: ctx.customer,
    });
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ voucher_id: v!.id, customer_id: ctx.customer });

    // Idempotente: el segundo canje se rechaza y no vuelve a acreditar.
    const again = await rpc(ctx.cashier.client, "redeem_store_credit_voucher", {
      p_code: v!.code,
      p_customer_id: ctx.customer,
    });
    expect(again.error?.message).toMatch(/voucher_already_redeemed/);
    const after = await balance(ctx.customer);
    expect(after.sum - before.sum).toBe(5000);
    expect(after.rows - before.rows).toBe(1);
    expect((await cardsOf(saleId))[0]!.status).toBe("redeemed");

    // El motivo del ledger y la auditoría del canje no llevan el código.
    const { data: mov } = await ctx.admin
      .from("store_credit_movements")
      .select("reason")
      .eq("voucher_id", v!.id);
    expect(JSON.stringify(mov)).not.toContain(v!.code);
    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("action, after_data")
      .eq("tenant_id", ctx.tenant)
      .eq("entity_id", v!.id)
      .eq("action", "gift_card_redeemed");
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(v!.code);

    const pay = await sell({
      p_items: [item(ctx.remera, 1, 5000)],
      p_payments: [{ method: "store_credit", amount: 5000 }],
      p_customer_id: ctx.customer,
    });
    expect(pay.error).toBeNull();
    expect((await balance(ctx.customer)).sum).toBe(before.sum);
  });

  it("el reintento de create_sale (misma clave) no emite otra gift card", async () => {
    const key = randomUUID();
    const first = await sellGift(1, { p_client_request_id: key });
    const second = await sellGift(1, { p_client_request_id: key });
    expect(second).toBe(first);
    expect(await cardsOf(first)).toHaveLength(1);
  });

  it("2 unidades emiten 2 gift cards distintas; anular la venta las deja en void", async () => {
    const saleId = await sellGift(2);
    const cards = await cardsOf(saleId);
    expect(cards.map((c) => c.unit_index)).toEqual([1, 2]);
    expect(cards[0]!.code).not.toBe(cards[1]!.code);

    const r = await rpc(ctx.owner.client, "void_sale", { p_sale_id: saleId, p_reason: "Prueba PRD-08" });
    expect(r.error).toBeNull();
    const voided = await cardsOf(saleId);
    expect(voided.map((c) => c.status)).toEqual(["void", "void"]);

    const redeem = await rpc(ctx.cashier.client, "redeem_store_credit_voucher", {
      p_code: voided[0]!.code,
      p_customer_id: ctx.customer,
    });
    expect(redeem.error?.message).toMatch(/voucher_void/);

    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("action, after_data")
      .eq("tenant_id", ctx.tenant)
      .eq("action", "gift_card_voided")
      .in("entity_id", voided.map((c) => c.id));
    expect(logs).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain(voided[0]!.code);
  });

  it("anular una venta con una gift card ya usada se rechaza con gift_card_used", async () => {
    const saleId = await sellGift(1);
    const [v] = await cardsOf(saleId);
    const red = await rpc(ctx.cashier.client, "redeem_store_credit_voucher", {
      p_code: v!.code,
      p_customer_id: ctx.customer,
    });
    expect(red.error).toBeNull();
    const r = await rpc(ctx.owner.client, "void_sale", { p_sale_id: saleId, p_reason: "Prueba PRD-08" });
    expect(r.error?.message).toMatch(/gift_card_used/);
    const { data: sale } = await ctx.owner.client.from("sales").select("status").eq("id", saleId).single();
    expect((sale as { status: string }).status).toBe("completed");
  });

  it("la devolución anula una gift card sin usar por unidad; si no quedan, gift_card_used", async () => {
    const saleId = await sellGift(2);
    const cards = await cardsOf(saleId);
    const red = await rpc(ctx.cashier.client, "redeem_store_credit_voucher", {
      p_code: cards[0]!.code,
      p_customer_id: ctx.customer,
    });
    expect(red.error).toBeNull();

    const back = (qty: number) =>
      rpc(ctx.cashier.client, "return_sale_v2", {
        p_sale_id: saleId,
        p_items: [{ sale_item_id: cards[0]!.sale_item_id, quantity: qty }],
        p_refund: "cash",
        p_cash_shift_id: ctx.shift,
      });
    const one = await back(1);
    expect(one.error).toBeNull();
    expect((await cardsOf(saleId)).map((c) => c.status)).toEqual(["redeemed", "void"]);

    const two = await back(1);
    expect(two.error?.message).toMatch(/gift_card_used/);
  });

  it("sin la feature no se vende una gift card (el canje de las ya vendidas sigue)", async () => {
    const saleId = await sellGift(1);
    const [v] = await cardsOf(saleId);
    await setAddon(false);
    try {
      const r = await sell({
        p_items: [item(ctx.gift, 1, 5000)],
        p_payments: [{ method: "cash", amount: 5000 }],
      });
      expect(r.error?.message).toMatch(/feature_not_in_plan: gift_cards/);
      const red = await rpc(ctx.cashier.client, "redeem_store_credit_voucher", {
        p_code: v!.code,
        p_customer_id: ctx.customer,
      });
      expect(red.error).toBeNull();
    } finally {
      await setAddon(true);
    }
  });

  it("RLS: otro negocio no ve ni canjea las gift cards", async () => {
    const saleId = await sellGift(1);
    const [v] = await cardsOf(saleId);
    const { data, error } = await ctx.owner2.client
      .from("store_credit_vouchers" as never)
      .select("id")
      .eq("id", v!.id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
    const r = await rpc(ctx.owner2.client, "redeem_store_credit_voucher", { p_code: v!.code, p_customer_id: ctx.customer });
    expect(r.error?.message).toMatch(/voucher_not_found/);
    expect((await cardsOf(saleId))[0]!.status).toBe("active");
  });

  it("el cajero no crea ni modifica gift cards por el Data API", async () => {
    const saleId = await sellGift(1);
    const [v] = await cardsOf(saleId);
    const ins = await ctx.cashier.client.from("store_credit_vouchers" as never).insert({
      tenant_id: ctx.tenant,
      code: `GC-FAKE-${STAMP}`,
      amount: 100000,
      origin: "gift_card",
      sale_id: saleId,
      sale_item_id: v!.sale_item_id,
      unit_index: 9,
      code_hash: "x",
      code_last4: "FAKE",
    } as never);
    expect(ins.error).not.toBeNull();
    // Sin policy de UPDATE: no toca la fila.
    await ctx.cashier.client
      .from("store_credit_vouchers" as never)
      .update({ amount: 999999, status: "active" } as never)
      .eq("id", v!.id);
    const [after] = await cardsOf(saleId);
    expect(Number(after!.amount)).toBe(5000);
    // Un canje con un cliente de otro negocio se rechaza.
    const c2 = await ctx.admin
      .from("customers")
      .insert({ tenant_id: ctx.tenant2, name: `Otro ${STAMP}` } as never)
      .select("id")
      .single();
    const r = await rpc(ctx.cashier.client, "redeem_store_credit_voucher", {
      p_code: v!.code,
      p_customer_id: (c2.data as { id: string }).id,
    });
    expect(r.error?.message).toMatch(/customer_not_found/);
    expect((await cardsOf(saleId))[0]!.status).toBe("active");
  });
});
