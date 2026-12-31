// @vitest-environment node
// =============================================================================
// PRD-03 (ADR-284): margen por promoción en promotion_performance.
// Migración 20270210120000_prd03_margen_promocion.sql.
//
//   · Un 2x1 con costo conocido da el margen esperado (espejo: promoMargin).
//   · El cajero (sin reports.costs) recibe cost / margin en null.
//   · Un negocio sin la feature `promociones` recibe feature_not_in_plan.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { promoMargin } from "@/lib/promotions/margin";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd03-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  cashier: User;
  ownerB: User;
  userIds: string[];
  gaseosa: string;
  promo: string;
  saleId: string;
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
  return { id, client };
}

type PerfRow = {
  promo_id: string;
  kind: string;
  count: number;
  total_discount: number;
  cost: number | null;
  margin: number | null;
  margin_pct: number | null;
  cost_coverage: number | null;
};
type Perf = { costs_visible: boolean; rows: PerfRow[]; total_cost: number | null; total_margin: number | null };

const range = () => ({
  p_from: new Date(Date.now() - 86_400_000).toISOString(),
  p_to: new Date(Date.now() + 86_400_000).toISOString(),
});

describe.skipIf(!enabled)("PRD-03 · margen por promoción", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: t, error } = await admin
      .from("tenants")
      .insert([
        { name: `PRD03 A ${STAMP}`, slug: `p3a-${STAMP}`, status: "active" },
        { name: `PRD03 B ${STAMP}`, slug: `p3b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (error || !t) throw error ?? new Error("tenants");
    const rows = t as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `p3a-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `p3b-${STAMP}`)!.id;

    const { error: aErr } = await admin.from("subscription_addons").insert(
      ["promociones", "descuentos"].map((key) => ({
        tenant_id: ctx.tenant,
        addon_key: key,
        status: "active",
        source: "granted",
      })),
    );
    if (aErr) throw aErr;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.ownerB.id);

    const { data: prod, error: pErr } = await ctx.owner.client
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Gaseosa ${STAMP}`, price: 1000, cost: 400, track_stock: false } as never)
      .select("id")
      .single();
    if (pErr || !prod) throw pErr ?? new Error("product");
    ctx.gaseosa = (prod as { id: string }).id;

    const { data: promo, error: prErr } = await ctx.owner.client
      .from("promotions")
      .insert({
        tenant_id: ctx.tenant,
        name: `2x1 ${STAMP}`,
        scope: "product",
        scope_ids: [ctx.gaseosa],
        action_type: "nxm",
        action_value: 0,
        buy_qty: 2,
        pay_qty: 1,
      } as never)
      .select("id")
      .single();
    if (prErr || !promo) throw prErr ?? new Error("promo");
    ctx.promo = (promo as { id: string }).id;

    const { data: store, error: sErr } = await ctx.owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (sErr || !store) throw sErr ?? new Error("store");
    const { data: reg, error: rErr } = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: (store as { id: string }).id, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (rErr || !reg) throw rErr ?? new Error("register");
    const sh = await rpc(ctx.cashier.client, "open_cash_shift", { p_register_id: (reg as { id: string }).id, p_opening_amount: 0 });
    if (sh.error) throw new Error(sh.error.message);

    const sale = await rpc(ctx.cashier.client, "create_sale", {
      p_items: [{ product_id: ctx.gaseosa, quantity: 2, unit_price: 1000, discount: 0 }],
      p_payments: [{ method: "cash", amount: 1000 }],
      p_promo_discount: 1000,
    });
    if (sale.error) throw new Error(sale.error.message);
    ctx.saleId = (sale.data as { sale_id: string }).sale_id;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    for (const tenant of [ctx.tenant, ctx.tenantB]) {
      await admin.from("subscription_addons").delete().eq("tenant_id", tenant);
      await admin.from("audit_logs").delete().eq("tenant_id", tenant);
      await admin.from("tenants").delete().eq("id", tenant);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("2x1 con costo conocido: el dueño ve el margen esperado", async () => {
    const { data: lines, error: lErr } = await ctx.admin
      .from("sale_items")
      .select("quantity, unit_cost, cost_source, net_amount, subtotal, promo_discount")
      .eq("sale_id", ctx.saleId);
    expect(lErr).toBeNull();
    const ls = (lines ?? []) as {
      quantity: number;
      unit_cost: number | null;
      cost_source: "sale" | "backfill" | null;
      net_amount: number | null;
      subtotal: number;
      promo_discount: number;
    }[];
    expect(ls).toHaveLength(1);
    expect(Number(ls[0]!.unit_cost)).toBe(400);
    expect(Number(ls[0]!.promo_discount)).toBe(1000);
    const expected = promoMargin(
      ls.map((l) => ({
        net: l.net_amount != null ? Number(l.net_amount) : Number(l.subtotal) - Number(l.promo_discount),
        quantity: Number(l.quantity),
        unitCost: l.unit_cost != null ? Number(l.unit_cost) : null,
        costSource: l.cost_source,
      })),
    );

    const r = await rpc(ctx.owner.client, "promotion_performance", range());
    expect(r.error).toBeNull();
    const perf = r.data as Perf;
    expect(perf.costs_visible).toBe(true);
    const row = perf.rows.find((x) => x.promo_id === ctx.promo)!;
    expect(row).toBeTruthy();
    expect(row.count).toBe(1);
    expect(Number(row.total_discount)).toBe(1000);
    expect(Number(row.cost)).toBe(800);
    expect(Number(row.margin)).toBe(expected.margin);
    expect(row.margin_pct == null ? null : Number(row.margin_pct)).toBe(expected.marginPct);
    expect(Number(row.cost_coverage)).toBe(100);
    expect(Number(perf.total_cost)).toBe(800);
  });

  it("el cajero sin reports.costs recibe el costo y el margen en null", async () => {
    const r = await rpc(ctx.cashier.client, "promotion_performance", range());
    expect(r.error).toBeNull();
    const perf = r.data as Perf;
    expect(perf.costs_visible).toBe(false);
    const row = perf.rows.find((x) => x.promo_id === ctx.promo)!;
    expect(Number(row.total_discount)).toBe(1000);
    expect(row.cost).toBeNull();
    expect(row.margin).toBeNull();
    expect(row.margin_pct).toBeNull();
    expect(perf.total_cost).toBeNull();
    expect(perf.total_margin).toBeNull();
  });

  it("un negocio sin la feature promociones recibe feature_not_in_plan", async () => {
    const r = await rpc(ctx.ownerB.client, "promotion_performance", range());
    expect(r.error?.message).toMatch(/feature_not_in_plan/);
  });
});
