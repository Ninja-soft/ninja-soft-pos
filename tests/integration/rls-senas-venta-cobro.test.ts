// @vitest-environment node
// =============================================================================
// PRD-13 (ADR-302) · create_sale aplica la seña de venta de una reserva al
// cobrar el saldo, contra la base (migración 20270212180000_prd13_sena_create_sale.sql):
//   · seña exacta: la venta cobra sólo el saldo, la seña queda `applied` con
//     la venta, la reserva entregada y el stock se descuenta UNA vez; la caja
//     cuadra (la seña entró al cobrarla, en la venta va como medio 'sena');
//   · seña de menos, de más o sin pago 'sena': deposit_mismatch, sin efectos;
//   · varias señas parciales se aplican todas, en orden;
//   · reintento con la misma clave (SEC-43): una sola venta; la venta offline
//     con seña queda para revisar (medio 'sena' no va offline): la seña se
//     aplica una vez;
//   · anular la venta: la seña vuelve a `held`, la reserva queda cancelada y
//     el dueño la puede devolver;
//   · otro negocio no usa la reserva ni la seña.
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

const STAMP = `prd13-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PRICE = 2000;

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  cashier: User;
  ownerB: User;
  userIds: string[];
  store: string;
  storeB: string;
  shift: string;
  shiftB: string;
  product: string;
  productB: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;
type SaleOut = { sale_id: string; number: number; total: number; deposit_applied: number };
type DepositRow = { id: string; status: string; amount: number; applied_amount: number; refunded_amount: number; sale_id: string | null };
type Pay = { method: string; amount: number };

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

async function openShift(u: User, store: string, registerName: string, owner: User = ctx.owner): Promise<string> {
  // La caja la da de alta el dueño (el cajero no puede); el turno lo abre `u`.
  const reg = await owner.client
    .from("cash_registers")
    .insert({ store_id: store, name: registerName } as never)
    .select("id")
    .single();
  if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
  const sh = await rpc(u.client, "open_cash_shift", { p_register_id: (reg.data as { id: string }).id, p_opening_amount: 0 });
  if (sh.error) throw new Error(sh.error.message);
  return sh.data as string;
}

/** Reserva `qty` con una seña en efectivo y deja la identidad validada para cobrar. */
async function reserveVerified(qty: number, amount: number): Promise<{ reservation: string; deposit: string }> {
  const r = await rpc(ctx.cashier.client, "stock_reservation_create_with_deposit", {
    p_store_id: ctx.store,
    p_items: [{ product_id: ctx.product, variant_id: null, qty }],
    p_customer_name: `Cliente ${STAMP}`,
    p_amount: amount,
    p_method: "cash",
    p_client_request_id: randomUUID(),
    p_cash_shift_id: ctx.shift,
  });
  if (r.error) throw new Error(r.error.message);
  const out = r.data as { reservation_id: string; pickup_code: string; deposit: { id: string } };
  const v = await rpc(ctx.cashier.client, "stock_reservation_pickup_verify", { p_id: out.reservation_id, p_code: out.pickup_code });
  if (v.error) throw new Error(v.error.message);
  expect((v.data as { ok: boolean }).ok).toBe(true);
  return { reservation: out.reservation_id, deposit: out.deposit.id };
}

const charge = (reservation: string, qty: number, payments: Pay[], key: string | null = null, u: User = ctx.cashier, shift = ctx.shift) =>
  rpc(u.client, "create_sale", {
    p_items: [{ product_id: ctx.product, quantity: qty, unit_price: PRICE, discount: 0 }],
    p_payments: payments,
    p_extras: [{ kind: "reservation", id: reservation }],
    p_cash_shift_id: shift,
    p_client_request_id: key,
  });

async function depositsOf(reservation: string): Promise<DepositRow[]> {
  const { data, error } = await ctx.admin
    .from("reservation_deposits" as never)
    .select("id, status, amount, applied_amount, refunded_amount, sale_id, created_at")
    .eq("reservation_id", reservation)
    .order("created_at");
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as DepositRow[]).map((d) => ({
    id: d.id,
    status: d.status,
    amount: Number(d.amount),
    applied_amount: Number(d.applied_amount),
    refunded_amount: Number(d.refunded_amount),
    sale_id: d.sale_id,
  }));
}

async function reservation(id: string): Promise<{ status: string; sale_id: string | null }> {
  const { data } = await ctx.admin.from("stock_reservations" as never).select("status, sale_id").eq("id", id).single();
  return data as unknown as { status: string; sale_id: string | null };
}

async function stock(): Promise<number> {
  const { data } = await ctx.admin.from("products").select("stock").eq("id", ctx.product).single();
  return Number((data as { stock: number }).stock);
}

async function cashOf(referenceId: string): Promise<{ type: string; amount: number; payment_method: string }[]> {
  const { data, error } = await ctx.admin
    .from("cash_movements")
    .select("type, amount, payment_method")
    .eq("reference_id", referenceId)
    .order("payment_method");
  if (error) throw new Error(error.message);
  return ((data ?? []) as { type: string; amount: number; payment_method: string }[]).map((m) => ({ ...m, amount: Number(m.amount) }));
}

async function countRows(table: string, col: string, value: string): Promise<number> {
  const { count, error } = await ctx.admin.from(table as never).select("id", { count: "exact", head: true }).eq(col, value);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

describe.skipIf(!enabled)("PRD-13 · create_sale aplica la seña de venta al cobrar el saldo", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const t = await admin
      .from("tenants")
      .insert([
        { name: `PRD13 ${STAMP}`, slug: `p13-${STAMP}`, status: "active" },
        { name: `PRD13 B ${STAMP}`, slug: `p13b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (t.error || !t.data) throw t.error ?? new Error("tenants");
    const rows = t.data as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `p13-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `p13b-${STAMP}`)!.id;

    const { error: addonErr } = await admin.from("subscription_addons").insert(
      [
        { tenant_id: ctx.tenant, addon_key: "reservas_stock" },
        { tenant_id: ctx.tenant, addon_key: "senas_venta" },
        // El dueño abre su propia caja en la misma sucursal (devolución).
        { tenant_id: ctx.tenant, addon_key: "multi_caja" },
        { tenant_id: ctx.tenantB, addon_key: "reservas_stock" },
        { tenant_id: ctx.tenantB, addon_key: "senas_venta" },
      ].map((r) => ({ ...r, status: "active", source: "granted" })) as never,
    );
    if (addonErr) throw addonErr;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.ownerB.id);

    const st = await ctx.owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    ctx.store = (st.data as { id: string }).id;
    const stB = await ctx.ownerB.client.from("stores").insert({ name: "Otra" } as never).select("id").single();
    if (stB.error || !stB.data) throw stB.error ?? new Error("storeB");
    ctx.storeB = (stB.data as { id: string }).id;

    const prod = await admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Heladera ${STAMP}`, price: PRICE, cost: 1000, stock: 50, track_stock: true })
      .select("id")
      .single();
    if (prod.error || !prod.data) throw prod.error ?? new Error("product");
    ctx.product = (prod.data as { id: string }).id;
    const prodB = await admin
      .from("products")
      .insert({ tenant_id: ctx.tenantB, name: `Otra ${STAMP}`, price: PRICE, cost: 1000, stock: 5, track_stock: true })
      .select("id")
      .single();
    if (prodB.error || !prodB.data) throw prodB.error ?? new Error("productB");
    ctx.productB = (prodB.data as { id: string }).id;

    ctx.shift = await openShift(ctx.cashier, ctx.store, "Caja 1");
    ctx.shiftB = await openShift(ctx.ownerB, ctx.storeB, "Caja B", ctx.ownerB);
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("stock_reservations" as never).delete().in("tenant_id", [ctx.tenant, ctx.tenantB]);
    await admin.from("subscription_addons").delete().in("tenant_id", [ctx.tenant, ctx.tenantB]);
    // audit_logs es inmutable (ADR-083): si el negocio no se puede borrar por
    // sus auditorías, queda (datos de prueba con sello único).
    await admin.from("tenants").delete().in("id", [ctx.tenant, ctx.tenantB]);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("seña de menos, de más o sin pago 'sena': deposit_mismatch y nada cambia", async () => {
    const r = await reserveVerified(2, 500);
    const before = await stock();
    const less = await charge(r.reservation, 2, [{ method: "sena", amount: 300 }, { method: "cash", amount: 3700 }]);
    expect(less.error?.message).toMatch(/deposit_mismatch/);
    expect(less.error?.message).toMatch(/"expected": 500(\.00?)?\b/);
    const more = await charge(r.reservation, 2, [{ method: "sena", amount: 700 }, { method: "cash", amount: 3300 }]);
    expect(more.error?.message).toMatch(/deposit_mismatch/);
    // Cobrar el total sin la seña sería cobrarla dos veces.
    const none = await charge(r.reservation, 2, [{ method: "cash", amount: 4000 }]);
    expect(none.error?.message).toMatch(/deposit_mismatch/);

    expect(await depositsOf(r.reservation)).toEqual([expect.objectContaining({ status: "held", applied_amount: 0, sale_id: null })]);
    expect((await reservation(r.reservation)).status).toBe("reservada");
    expect(await stock()).toBe(before);
  });

  it("sin reserva ni turno, el pago 'sena' sigue rechazado", async () => {
    const r = await rpc(ctx.cashier.client, "create_sale", {
      p_items: [{ product_id: ctx.product, quantity: 1, unit_price: PRICE, discount: 0 }],
      p_payments: [{ method: "sena", amount: 500 }, { method: "cash", amount: 1500 }],
      p_cash_shift_id: ctx.shift,
    });
    expect(r.error?.message).toMatch(/deposit_needs_appointment/);
  });

  it("seña exacta: cobra sólo el saldo, la seña queda aplicada, el stock baja una vez y la caja cuadra", async () => {
    const r = await reserveVerified(2, 500);
    const before = await stock();
    const s = await charge(r.reservation, 2, [{ method: "sena", amount: 500 }, { method: "cash", amount: 3500 }]);
    expect(s.error).toBeNull();
    const out = s.data as SaleOut;
    expect(Number(out.total)).toBe(4000);
    expect(Number(out.deposit_applied)).toBe(500);

    expect(await depositsOf(r.reservation)).toEqual([
      expect.objectContaining({ status: "applied", amount: 500, applied_amount: 500, sale_id: out.sale_id }),
    ]);
    expect(await reservation(r.reservation)).toEqual({ status: "entregada", sale_id: out.sale_id });
    // La reserva no movía stock: la venta lo descuenta una sola vez.
    expect(await stock()).toBe(before - 2);

    // Caja: la seña entró como ingreso al cobrarla; la venta suma el saldo en
    // efectivo y la seña como medio 'sena' (no es efectivo del arqueo).
    expect(await cashOf(r.deposit)).toEqual([{ type: "income", amount: 500, payment_method: "cash" }]);
    expect(await cashOf(out.sale_id)).toEqual([
      { type: "sale", amount: 3500, payment_method: "cash" },
      { type: "sale", amount: 500, payment_method: "sena" },
    ]);

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("tenant_id", ctx.tenant)
      .eq("entity_id", r.reservation)
      .in("action", ["reservation_deposit_applied", "stock_reservation_delivered"]);
    expect(((audit ?? []) as { action: string }[]).map((a) => a.action).sort()).toEqual([
      "reservation_deposit_applied",
      "stock_reservation_delivered",
    ]);
  });

  it("varias señas parciales: se aplican todas, en orden", async () => {
    const r = await reserveVerified(2, 300);
    const extra = await rpc(ctx.cashier.client, "reservation_deposit_create", {
      p_reservation_id: r.reservation,
      p_amount: 400,
      p_method: "transfer",
      p_client_request_id: randomUUID(),
      p_cash_shift_id: ctx.shift,
    });
    expect(extra.error).toBeNull();
    const s = await charge(r.reservation, 2, [{ method: "sena", amount: 700 }, { method: "cash", amount: 3300 }]);
    expect(s.error).toBeNull();
    const sale = (s.data as SaleOut).sale_id;
    const deps = await depositsOf(r.reservation);
    expect(deps).toHaveLength(2);
    expect(deps.map((d) => [d.status, d.applied_amount, d.sale_id])).toEqual([
      ["applied", 300, sale],
      ["applied", 400, sale],
    ]);
  });

  it("reintento con la misma clave: una venta; la offline con seña queda para revisar; la seña se aplica una vez", async () => {
    const r = await reserveVerified(2, 500);
    const key = randomUUID();
    const pays = [{ method: "sena", amount: 500 }, { method: "cash", amount: 3500 }];
    const before = await stock();
    const [a, b] = await Promise.all([charge(r.reservation, 2, pays, key), charge(r.reservation, 2, pays, key)]);
    expect(a.error).toBeNull();
    expect(b.error).toBeNull();
    const sale = (a.data as SaleOut).sale_id;
    expect((b.data as SaleOut).sale_id).toBe(sale);

    const off = await rpc(ctx.cashier.client, "sync_offline_sale", {
      p_client_sale_id: randomUUID(),
      p_sale: {
        items: [{ product_id: ctx.product, quantity: 2, unit_price: PRICE, discount: 0 }],
        payments: pays,
        discount_total: 0,
        customer_id: null,
        notes: null,
        extras: [{ kind: "reservation", id: r.reservation }],
        promo_discount: 0,
        promo_id: null,
        promo_name: null,
        cash_shift_id: ctx.shift,
        client_request_id: key,
      },
      p_meta: { sold_at: new Date().toISOString(), user_id: ctx.cashier.id, integrity: "ok" },
    });
    expect(off.error).toBeNull();
    // Offline el medio 'sena' no se acepta (sólo efectivo, transferencia y
    // tarjeta): la venta queda para que la revise el dueño y no se aplica la
    // seña otra vez.
    const offOut = off.data as { status: string; sale_id: string | null; reasons?: string[] };
    expect(offOut.status).toBe("needs_review");
    expect(offOut.sale_id ?? null).toBeNull();

    expect(await countRows("sales", "client_request_id", key)).toBe(1);
    expect(await countRows("payments", "sale_id", sale)).toBe(2);
    expect(await depositsOf(r.reservation)).toEqual([expect.objectContaining({ status: "applied", applied_amount: 500, sale_id: sale })]);
    expect(await stock()).toBe(before - 2);
  });

  it("anular la venta devuelve la seña a held, cancela la reserva y el dueño la puede devolver", async () => {
    const r = await reserveVerified(2, 800);
    const s = await charge(r.reservation, 2, [{ method: "sena", amount: 800 }, { method: "cash", amount: 3200 }]);
    expect(s.error).toBeNull();
    const sale = (s.data as SaleOut).sale_id;

    const v = await rpc(ctx.owner.client, "void_sale", { p_sale_id: sale, p_reason: "cliente se arrepintió" });
    expect(v.error).toBeNull();

    expect(await depositsOf(r.reservation)).toEqual([expect.objectContaining({ status: "held", applied_amount: 0, sale_id: null })]);
    expect((await reservation(r.reservation)).status).toBe("cancelada");
    // La anulación revierte también el medio 'sena' de la venta.
    expect((await cashOf(sale)).filter((m) => m.payment_method === "sena").map((m) => m.type).sort()).toEqual(["sale", "sale_void"]);

    // Con la seña otra vez held, el dueño la devuelve (sale de su caja abierta).
    const ownerShift = await openShift(ctx.owner, ctx.store, "Caja dueño");
    const refund = await rpc(ctx.owner.client, "reservation_deposit_refund", {
      p_deposit_id: r.deposit,
      p_reason: "venta anulada",
      p_cash_shift_id: ownerShift,
    });
    expect(refund.error).toBeNull();
    expect(await depositsOf(r.reservation)).toEqual([expect.objectContaining({ status: "refunded", refunded_amount: 800 })]);
  });

  it("otro negocio no usa la reserva ni la seña", async () => {
    const r = await reserveVerified(1, 500);
    const other = await rpc(ctx.ownerB.client, "create_sale", {
      p_items: [{ product_id: ctx.productB, quantity: 1, unit_price: PRICE, discount: 0 }],
      p_payments: [{ method: "sena", amount: 500 }, { method: "cash", amount: PRICE - 500 }],
      p_extras: [{ kind: "reservation", id: r.reservation }],
      p_cash_shift_id: ctx.shiftB,
    });
    expect(other.error?.message).toMatch(/reservation_not_found/);
    expect(await depositsOf(r.reservation)).toEqual([expect.objectContaining({ status: "held", applied_amount: 0, sale_id: null })]);
    expect((await reservation(r.reservation)).status).toBe("reservada");
  });
});
