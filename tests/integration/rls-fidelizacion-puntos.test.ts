// @vitest-environment node
// =============================================================================
// PRD-06 (ADR-294) · Fidelización: acumulación de puntos por venta, contra la
// base (migración 20270212100000_prd06_puntos.sql):
//   · una venta de $10.000 con 1 punto cada $100 acredita 100 puntos; anularla
//     los revierte; una devolución parcial revierte la parte proporcional;
//   · idempotencia: el reintento de create_sale con la misma clave (SEC-43) y
//     el de sync_offline_sale no acreditan dos veces;
//   · gating: sin `fidelizacion` no se acredita ni se configura;
//   · permisos: el cajero lee el saldo pero no configura, no ajusta y no
//     escribe el libro; el otro negocio no ve nada (RLS);
//   · vencimiento FIFO idempotente (loyalty_expire_points).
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

const STAMP = `prd06-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PRICE = 1000;

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  cashier: User;
  ownerB: User;
  userIds: string[];
  shift: string;
  product: string;
  ana: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

type LedgerRow = { kind: string; points: number; sale_id: string | null; return_id: string | null; amount: number | null };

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

async function setAddon(on: boolean) {
  if (on) {
    const { error } = await ctx.admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: "fidelizacion", status: "active", source: "granted" } as never);
    if (error) throw error;
  } else {
    const { error } = await ctx.admin
      .from("subscription_addons")
      .delete()
      .eq("tenant_id", ctx.tenant)
      .eq("addon_key", "fidelizacion");
    if (error) throw error;
  }
}

async function addCustomer(name: string, tenant = ctx.tenant): Promise<string> {
  const { data, error } = await ctx.admin
    .from("customers")
    .insert({ tenant_id: tenant, name: `${name} ${STAMP}` } as never)
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("customer");
  return (data as { id: string }).id;
}

const line = (qty: number) => ({ product_id: ctx.product, quantity: qty, unit_price: PRICE, discount: 0 });

async function sell(customer: string | null, qty = 10, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await rpc(ctx.owner.client, "create_sale", {
    p_cash_shift_id: ctx.shift,
    p_items: [line(qty)],
    p_payments: [{ method: "cash", amount: qty * PRICE }],
    p_customer_id: customer,
    ...extra,
  });
  if (r.error) throw new Error(r.error.message);
  return (r.data as { sale_id: string }).sale_id;
}

async function ledgerOf(col: "sale_id" | "customer_id", id: string): Promise<LedgerRow[]> {
  const { data, error } = await ctx.admin
    .from("customer_points_ledger")
    .select("kind, points, sale_id, return_id, amount")
    .eq(col, id)
    .order("created_at");
  if (error) throw new Error(error.message);
  return (data ?? []) as LedgerRow[];
}

const sum = (rows: LedgerRow[]) => rows.reduce((s, r) => s + r.points, 0);

async function balanceOf(c: SupabaseClient, customer: string): Promise<number> {
  const r = await rpc(c, "customer_points_balance", { p_customer: customer });
  if (r.error) throw new Error(r.error.message);
  return (r.data as { balance: number }).balance;
}

async function saleItemOf(sale: string): Promise<string> {
  const { data, error } = await ctx.admin.from("sale_items").select("id").eq("sale_id", sale).single();
  if (error || !data) throw error ?? new Error("sale_item");
  return (data as { id: string }).id;
}

describe.skipIf(!enabled)("PRD-06 · fidelización: puntos por venta", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const t = await admin
      .from("tenants")
      .insert([
        { name: `PRD06 ${STAMP}`, slug: `p-${STAMP}`, status: "active" },
        { name: `PRD06 B ${STAMP}`, slug: `pb-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (t.error || !t.data) throw t.error ?? new Error("tenants");
    const rows = t.data as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `p-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `pb-${STAMP}`)!.id;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.ownerB.id);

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

  it("sin la feature: no se configura el programa", async () => {
    const r = await rpc(ctx.owner.client, "loyalty_program_save", { p_program: { amount_per_point: 100 } });
    expect(r.error?.message).toMatch(/feature_not_in_plan: fidelizacion/);
  });

  it("con la feature: el dueño configura (auditado); valores inválidos se rechazan", async () => {
    await setAddon(true);
    const bad = await rpc(ctx.owner.client, "loyalty_program_save", { p_program: { rounding: "mitad" } });
    expect(bad.error?.message).toMatch(/invalid_program/);
    const badTier = await rpc(ctx.owner.client, "loyalty_program_save", { p_program: { tiers: [{ name: "", min_points: 1 }] } });
    expect(badTier.error?.message).toMatch(/invalid_program/);

    const r = await rpc(ctx.owner.client, "loyalty_program_save", {
      p_program: {
        amount_per_point: 100,
        points_per_step: 1,
        rounding: "floor",
        tiers: [
          { name: "Bronce", min_points: 0 },
          { name: "Plata", min_points: 150 },
        ],
      },
    });
    expect(r.error).toBeNull();
    const prog = r.data as { id: string; amount_per_point: number };
    expect(Number(prog.amount_per_point)).toBe(100);

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("tenant_id", ctx.tenant)
      .eq("entity_type", "loyalty_programs")
      .eq("entity_id", prog.id);
    expect((audit ?? []).map((a) => (a as { action: string }).action)).toContain("loyalty_program_created");
  });

  it("una venta de $10.000 con cliente acredita 100 puntos; sin cliente, nada", async () => {
    const sale = await sell(ctx.ana);
    const rows = await ledgerOf("sale_id", sale);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "earn", points: 100 });
    expect(Number(rows[0]!.amount)).toBe(10_000);
    expect(await balanceOf(ctx.owner.client, ctx.ana)).toBe(100);

    const anon = await sell(null);
    expect(await ledgerOf("sale_id", anon)).toHaveLength(0);
  });

  it("anular la venta revierte los puntos (una sola vez)", async () => {
    const before = await balanceOf(ctx.owner.client, ctx.ana);
    const sale = await sell(ctx.ana);
    expect(await balanceOf(ctx.owner.client, ctx.ana)).toBe(before + 100);

    const v = await rpc(ctx.owner.client, "void_sale", { p_sale_id: sale, p_reason: "Prueba de puntos PRD-06" });
    expect(v.error).toBeNull();
    const rows = await ledgerOf("sale_id", sale);
    expect(rows.map((r) => [r.kind, r.points])).toEqual([
      ["earn", 100],
      ["reverse", -100],
    ]);
    expect(await balanceOf(ctx.owner.client, ctx.ana)).toBe(before);

    const again = await rpc(ctx.owner.client, "void_sale", { p_sale_id: sale, p_reason: "Prueba de puntos PRD-06" });
    expect(again.error).not.toBeNull();
    expect(await ledgerOf("sale_id", sale)).toHaveLength(2);
  });

  it("una devolución parcial revierte la parte proporcional; anular después revierte el resto", async () => {
    const sale = await sell(ctx.ana);
    const item = await saleItemOf(sale);

    const r1 = await rpc(ctx.owner.client, "return_sale_v2", {
      p_sale_id: sale,
      p_items: [{ sale_item_id: item, quantity: 3 }],
      p_refund: "cash",
    });
    expect(r1.error).toBeNull();
    let rows = await ledgerOf("sale_id", sale);
    expect(rows.filter((r) => r.kind === "reverse").map((r) => r.points)).toEqual([-30]);
    expect(rows.find((r) => r.kind === "reverse")!.return_id).not.toBeNull();

    const r2 = await rpc(ctx.owner.client, "return_sale_v2", {
      p_sale_id: sale,
      p_items: [{ sale_item_id: item, quantity: 2 }],
      p_refund: "cash",
    });
    expect(r2.error).toBeNull();
    rows = await ledgerOf("sale_id", sale);
    expect(rows.filter((r) => r.kind === "reverse").map((r) => r.points)).toEqual([-30, -20]);
    expect(sum(rows)).toBe(50);

    const v = await rpc(ctx.owner.client, "void_sale", { p_sale_id: sale, p_reason: "Prueba de puntos PRD-06" });
    if (!v.error) {
      rows = await ledgerOf("sale_id", sale);
      expect(sum(rows)).toBe(0);
      expect(rows.filter((r) => r.kind === "reverse" && r.return_id === null).map((r) => r.points)).toEqual([-50]);
    }
  });

  it("idempotencia: el reintento de create_sale con la misma clave no acredita dos veces", async () => {
    const key = randomUUID();
    const a = await sell(ctx.ana, 10, { p_client_request_id: key });
    const b = await sell(ctx.ana, 10, { p_client_request_id: key });
    expect(b).toBe(a);
    const rows = await ledgerOf("sale_id", a);
    expect(rows.filter((r) => r.kind === "earn")).toHaveLength(1);
  });

  it("idempotencia: la venta offline acredita al sincronizar y el reintento no duplica", async () => {
    const id = randomUUID();
    const sale = {
      items: [line(5)],
      payments: [{ method: "cash", amount: 5 * PRICE }],
      discount_total: 0,
      customer_id: ctx.ana,
      notes: null,
      extras: [],
      promo_discount: 0,
      promo_id: null,
      promo_name: null,
      cash_shift_id: ctx.shift,
    };
    const meta = { sold_at: new Date(Date.now() - 60_000).toISOString(), user_id: ctx.owner.id, integrity: "ok" };
    const first = await rpc(ctx.owner.client, "sync_offline_sale", { p_client_sale_id: id, p_sale: sale, p_meta: meta });
    expect(first.error).toBeNull();
    const res = first.data as { status: string; sale_id: string | null; duplicate: boolean };
    expect(res.status).toBe("synced");
    const again = await rpc(ctx.owner.client, "sync_offline_sale", { p_client_sale_id: id, p_sale: sale, p_meta: meta });
    expect(again.error).toBeNull();
    expect(again.data as { duplicate: boolean; sale_id: string }).toMatchObject({ duplicate: true, sale_id: res.sale_id });

    const rows = await ledgerOf("sale_id", res.sale_id!);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "earn", points: 50 });
  });

  it("cajero: lee el saldo, pero no configura, no ajusta ni escribe el libro", async () => {
    expect(await balanceOf(ctx.cashier.client, ctx.ana)).toBe(await balanceOf(ctx.owner.client, ctx.ana));
    const { data: seen } = await ctx.cashier.client.from("customer_points_ledger").select("id").eq("customer_id", ctx.ana);
    expect((seen ?? []).length).toBeGreaterThan(0);

    const save = await rpc(ctx.cashier.client, "loyalty_program_save", { p_program: { amount_per_point: 1 } });
    expect(save.error?.message).toMatch(/forbidden/);
    const adj = await rpc(ctx.cashier.client, "loyalty_points_adjust", { p_customer: ctx.ana, p_points: 1000, p_reason: "regalo" });
    expect(adj.error?.message).toMatch(/forbidden/);
    const ins = await ctx.cashier.client
      .from("customer_points_ledger")
      .insert({ tenant_id: ctx.tenant, customer_id: ctx.ana, kind: "adjust", points: 1000 } as never);
    expect(ins.error).not.toBeNull();
    const upd = await ctx.cashier.client
      .from("loyalty_programs")
      .update({ amount_per_point: 1 } as never)
      .eq("tenant_id", ctx.tenant)
      .select("id");
    expect(upd.error !== null || (upd.data ?? []).length === 0).toBe(true);
    const exp = await rpc(ctx.cashier.client, "loyalty_expire_points", { p_limit: 10 });
    expect(exp.error).not.toBeNull();
  });

  it("ajuste manual del dueño: exige motivo, queda auditado y el libro es append-only", async () => {
    const before = await balanceOf(ctx.owner.client, ctx.ana);
    const noReason = await rpc(ctx.owner.client, "loyalty_points_adjust", { p_customer: ctx.ana, p_points: 10, p_reason: "" });
    expect(noReason.error?.message).toMatch(/reason_required/);
    const r = await rpc(ctx.owner.client, "loyalty_points_adjust", { p_customer: ctx.ana, p_points: 10, p_reason: "Compensación por demora" });
    expect(r.error).toBeNull();
    expect((r.data as { balance: number }).balance).toBe(before + 10);

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action, reason")
      .eq("tenant_id", ctx.tenant)
      .eq("action", "loyalty_points_adjusted")
      .eq("entity_id", ctx.ana);
    expect(audit ?? []).toHaveLength(1);

    const upd = await ctx.admin
      .from("customer_points_ledger")
      .update({ points: 99999 } as never)
      .eq("id", (r.data as { id: string }).id);
    expect(upd.error?.message).toMatch(/ledger_append_only/);
  });

  it("otro negocio: no ve el libro, el programa ni el saldo", async () => {
    const { data: led } = await ctx.ownerB.client.from("customer_points_ledger").select("id").eq("customer_id", ctx.ana);
    expect(led ?? []).toHaveLength(0);
    const { data: prog } = await ctx.ownerB.client.from("loyalty_programs").select("id").eq("tenant_id", ctx.tenant);
    expect(prog ?? []).toHaveLength(0);
    const bal = await rpc(ctx.ownerB.client, "customer_points_balance", { p_customer: ctx.ana });
    expect(bal.error?.message).toMatch(/customer_not_found/);
    const adj = await rpc(ctx.ownerB.client, "loyalty_points_adjust", { p_customer: ctx.ana, p_points: 5, p_reason: "intento ajeno" });
    expect(adj.error).not.toBeNull();
  });

  it("nivel informativo en el saldo", async () => {
    const r = await rpc(ctx.owner.client, "customer_points_balance", { p_customer: ctx.ana });
    expect(r.error).toBeNull();
    const b = r.data as { tier: { name: string } | null; enabled: boolean; earned: number; reversed: number };
    expect(b.enabled).toBe(true);
    expect(b.tier?.name).toBe(b.earned - b.reversed >= 150 ? "Plata" : "Bronce");
  });

  it("vencimiento FIFO: vence lo vencido no consumido, una sola vez", async () => {
    const beto = await addCustomer("Beto");
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const { error } = await ctx.admin.from("customer_points_ledger").insert([
      { tenant_id: ctx.tenant, customer_id: beto, kind: "adjust", points: 80, reason: "carga vieja", expires_at: past },
      { tenant_id: ctx.tenant, customer_id: beto, kind: "adjust", points: -30, reason: "consumo" },
    ] as never);
    expect(error).toBeNull();

    const r = await rpc(ctx.admin, "loyalty_expire_points", { p_limit: 50000 });
    expect(r.error).toBeNull();
    let rows = await ledgerOf("customer_id", beto);
    expect(rows.filter((x) => x.kind === "expire").map((x) => x.points)).toEqual([-50]);
    expect(sum(rows)).toBe(0);

    await rpc(ctx.admin, "loyalty_expire_points", { p_limit: 50000 });
    rows = await ledgerOf("customer_id", beto);
    expect(rows.filter((x) => x.kind === "expire")).toHaveLength(1);
  });

  it("al perder la feature, las ventas no suman puntos (los ganados se conservan)", async () => {
    const before = await balanceOf(ctx.owner.client, ctx.ana);
    await setAddon(false);
    const sale = await sell(ctx.ana);
    expect(await ledgerOf("sale_id", sale)).toHaveLength(0);
    expect(await balanceOf(ctx.owner.client, ctx.ana)).toBe(before);
    const adj = await rpc(ctx.owner.client, "loyalty_points_adjust", { p_customer: ctx.ana, p_points: 5, p_reason: "sin plan" });
    expect(adj.error?.message).toMatch(/feature_not_in_plan: fidelizacion/);
  });
});
