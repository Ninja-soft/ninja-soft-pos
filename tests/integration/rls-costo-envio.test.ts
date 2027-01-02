// @vitest-environment node
// =============================================================================
// LOG-06 (ADR-326, migración 20270217120000): reporte de costo de envío
// `shipping_cost_report(p_from, p_to, p_store)`, SECURITY INVOKER.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos.
//
// Escenario: negocio A con `envios` y dos sucursales (Centro y Norte): dueño,
// encargado con base en Norte, cajero y viewer. Negocio B sin la feature.
// Ventas con renglón "Envío" y envíos guardados (sin API de carrier).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `ce-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const FROM = "2027-01-01T03:00:00.000Z";
const TO = "2027-02-01T03:00:00.000Z";
const IN = "2027-01-15T15:00:00.000Z";

type RpcRes = { data: unknown; error: { message: string } | null };
type Row = {
  provider_key: string | null;
  store_id: string;
  shipments: number;
  charged: number | string;
  carrier_cost: number | string;
  difference: number | string;
  without_charge: number;
  without_cost: number;
};
const ctx = {} as {
  admin: SupabaseClient;
  tA: string;
  tB: string;
  owner: SupabaseClient;
  manager: SupabaseClient;
  cashier: SupabaseClient;
  viewer: SupabaseClient;
  ownerB: SupabaseClient;
  userIds: string[];
  centro: string;
  norte: string;
  storeB: string;
};

const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const from = (c: SupabaseClient, t: string) => (c as any).from(t);

async function makeUser(admin: SupabaseClient, email: string, tenantId: string, role: string) {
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

let seq = 0;
const ship = (tenant: string, store: string, over: Record<string, unknown> = {}) => ({
  tenant_id: tenant,
  store_id: store,
  provider_key: "andreani",
  source: "pos_sale",
  sale_id: null,
  idempotency_key: `${STAMP}-${++seq}-key`,
  service_type: "door",
  recipient: { name: "Ana" },
  destination: { street: "Thames", number: "1", city: "CABA", province: "CABA", postal_code: "1414" },
  packages: [{ weight_kg: 1 }],
  quote: null,
  quoted_cost: null,
  status: "created",
  created_at: IN,
  deleted_at: null,
  ...over,
});

const num = (v: unknown) => Number(v);
const find = (rows: Row[], store: string, provider: string) => rows.find((r) => r.store_id === store && r.provider_key === provider);

describe.skipIf(!enabled)("LOG-06 · reporte de costo de envío (ADR-326)", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const tenants = await admin
      .from("tenants")
      .insert([
        { name: `CE ${STAMP}`, slug: `ce-${STAMP}`, status: "active" },
        { name: `CEB ${STAMP}`, slug: `ceb-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (tenants.error || !tenants.data) throw tenants.error ?? new Error("tenants");
    ctx.tA = tenants.data.find((t) => t.slug === `ce-${STAMP}`)!.id;
    ctx.tB = tenants.data.find((t) => t.slug === `ceb-${STAMP}`)!.id;

    const { error: addErr } = await admin.from("subscription_addons").insert(
      ["envios", "andreani", "oca", "multi_sucursal"].map((key) => ({
        tenant_id: ctx.tA,
        addon_key: key,
        status: "active",
        source: "granted",
      })),
    );
    if (addErr) throw addErr;

    const owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tA, "owner");
    const manager = await makeUser(admin, `enc-${STAMP}@test.local`, ctx.tA, "manager");
    const cashier = await makeUser(admin, `caja-${STAMP}@test.local`, ctx.tA, "cashier");
    const viewer = await makeUser(admin, `view-${STAMP}@test.local`, ctx.tA, "viewer");
    const ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tB, "owner");
    Object.assign(ctx, {
      owner: owner.client,
      manager: manager.client,
      cashier: cashier.client,
      viewer: viewer.client,
      ownerB: ownerB.client,
    });
    ctx.userIds.push(owner.id, manager.id, cashier.id, viewer.id, ownerB.id);

    const st = await admin
      .from("stores")
      .insert([
        { tenant_id: ctx.tA, name: `Centro ${STAMP}` },
        { tenant_id: ctx.tA, name: `Norte ${STAMP}` },
        { tenant_id: ctx.tB, name: `B ${STAMP}` },
      ] as never)
      .select("id, name");
    if (st.error || !st.data) throw st.error ?? new Error("stores");
    const stores = st.data as unknown as { id: string; name: string }[];
    ctx.centro = stores.find((s) => s.name === `Centro ${STAMP}`)!.id;
    ctx.norte = stores.find((s) => s.name === `Norte ${STAMP}`)!.id;
    ctx.storeB = stores.find((s) => s.name === `B ${STAMP}`)!.id;

    // El encargado trabaja sólo en Norte.
    const home = await rpc(owner.client, "staff_branch_schedule", {
      p_store_id: ctx.norte,
      p_kind: "home",
      p_user_id: manager.id,
      p_reason: "Base Norte",
    });
    if (home.error) throw new Error(home.error.message);

    const sales = await admin
      .from("sales")
      .insert([
        { tenant_id: ctx.tA, store_id: ctx.centro, number: 997001, subtotal: 11500, total: 11500, status: "completed", created_at: IN },
        { tenant_id: ctx.tA, store_id: ctx.norte, number: 997002, subtotal: 5800, total: 5800, status: "completed", created_at: IN },
        { tenant_id: ctx.tA, store_id: ctx.centro, number: 997003, subtotal: 2000, total: 2000, status: "voided", created_at: IN },
        { tenant_id: ctx.tB, store_id: ctx.storeB, number: 997004, subtotal: 900, total: 900, status: "completed", created_at: IN },
      ])
      .select("id, number");
    if (sales.error || !sales.data) throw sales.error ?? new Error("sales");
    const sale = (n: number) => sales.data!.find((s) => Number(s.number) === n)!.id as string;
    const [s1, s2, s3, s4] = [sale(997001), sale(997002), sale(997003), sale(997004)];

    const items = await admin.from("sale_items").insert([
      { tenant_id: ctx.tA, sale_id: s1, product_name: "Silla", quantity: 1, unit_price: 10000, subtotal: 10000 },
      { tenant_id: ctx.tA, sale_id: s1, product_name: "Envío", quantity: 1, unit_price: 1500, subtotal: 1500 },
      { tenant_id: ctx.tA, sale_id: s2, product_name: "Mesa", quantity: 1, unit_price: 5000, subtotal: 5000 },
      { tenant_id: ctx.tA, sale_id: s2, product_name: "Envío", quantity: 1, unit_price: 800, subtotal: 800 },
      { tenant_id: ctx.tA, sale_id: s3, product_name: "Envío", quantity: 1, unit_price: 2000, subtotal: 2000 },
      { tenant_id: ctx.tB, sale_id: s4, product_name: "Envío", quantity: 1, unit_price: 900, subtotal: 900 },
    ]);
    if (items.error) throw items.error;

    const ships = await from(admin, "shipments").insert([
      // Centro · Andreani: venta 1 con dos envíos (el cobro va una vez, al primero).
      ship(ctx.tA, ctx.centro, { sale_id: s1, quoted_cost: 1200, created_at: "2027-01-10T15:00:00.000Z" }),
      ship(ctx.tA, ctx.centro, { sale_id: s1, quoted_cost: 1100, created_at: "2027-01-10T16:00:00.000Z" }),
      // Centro · Andreani: costo sólo en la cotización; venta anulada (sin cobro).
      ship(ctx.tA, ctx.centro, { sale_id: s3, quote: { cost: 700 } }),
      // Centro · Andreani: excluidos (cancelado, borrador, con error, baja lógica, fuera del período).
      ship(ctx.tA, ctx.centro, { sale_id: s1, quoted_cost: 99999, status: "cancelled", created_at: "2027-01-09T15:00:00.000Z" }),
      ship(ctx.tA, ctx.centro, { quoted_cost: 99999, status: "draft" }),
      ship(ctx.tA, ctx.centro, { quoted_cost: 99999, status: "error" }),
      ship(ctx.tA, ctx.centro, { quoted_cost: 99999, deleted_at: IN }),
      ship(ctx.tA, ctx.centro, { quoted_cost: 99999, created_at: "2027-02-01T03:00:00.000Z" }),
      // Norte · OCA: venta 2, costo mayor que lo cobrado; y un envío manual sin costo.
      ship(ctx.tA, ctx.norte, { provider_key: "oca", sale_id: s2, quoted_cost: 1000, status: "delivered" }),
      ship(ctx.tA, ctx.norte, { provider_key: "oca", source: "manual", status: "in_transit" }),
      // Negocio B.
      ship(ctx.tB, ctx.storeB, { sale_id: s4, quoted_cost: 500 }),
    ]);
    if (ships.error) throw ships.error;
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tA) return;
    for (const t of [ctx.tA, ctx.tB]) {
      await from(admin, "shipping_jobs").delete().eq("tenant_id", t);
      await from(admin, "shipments").delete().eq("tenant_id", t);
      await admin.from("sale_items").delete().eq("tenant_id", t);
      await admin.from("sales").delete().eq("tenant_id", t);
      await admin.from("staff_branch_assignments").delete().eq("tenant_id", t);
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      // audit_logs es inmutable: si el negocio no se puede borrar, queda (sello único).
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) await admin.auth.admin.deleteUser(id).catch(() => undefined);
  });

  it("dueño: cobrado vs. costo por logística y sucursal, con los envíos que corresponden", async () => {
    const r = await rpc(ctx.owner, "shipping_cost_report", { p_from: FROM, p_to: TO, p_store: null });
    expect(r.error).toBeNull();
    const rows = r.data as Row[];
    expect(rows).toHaveLength(2);

    const centro = find(rows, ctx.centro, "andreani")!;
    expect(centro.shipments).toBe(3);
    expect(num(centro.charged)).toBe(1500); // una vez por venta; la anulada no cobra
    expect(num(centro.carrier_cost)).toBe(3000); // 1200 + 1100 + 700 (de la cotización)
    expect(num(centro.difference)).toBe(-1500);
    expect(centro.without_charge).toBe(1);
    expect(centro.without_cost).toBe(0);

    const norte = find(rows, ctx.norte, "oca")!;
    expect(norte.shipments).toBe(2);
    expect(num(norte.charged)).toBe(800);
    expect(num(norte.carrier_cost)).toBe(1000);
    expect(num(norte.difference)).toBe(-200);
    expect(norte.without_charge).toBe(1);
    expect(norte.without_cost).toBe(1);
  });

  it("filtro por sucursal", async () => {
    const r = await rpc(ctx.owner, "shipping_cost_report", { p_from: FROM, p_to: TO, p_store: ctx.norte });
    expect(r.error).toBeNull();
    const rows = r.data as Row[];
    expect(rows.map((x) => x.store_id)).toEqual([ctx.norte]);
  });

  it("encargado de Norte: la RLS le deja ver sólo su sucursal; otra sucursal es forbidden", async () => {
    const all = await rpc(ctx.manager, "shipping_cost_report", { p_from: FROM, p_to: TO, p_store: null });
    expect(all.error).toBeNull();
    const rows = all.data as Row[];
    expect(rows.map((x) => x.store_id)).toEqual([ctx.norte]);
    expect(num(rows[0]!.charged)).toBe(800);

    const other = await rpc(ctx.manager, "shipping_cost_report", { p_from: FROM, p_to: TO, p_store: ctx.centro });
    expect(other.error?.message).toMatch(/forbidden/);
  });

  it("cajero y viewer: forbidden (montos del negocio, dueño o encargado)", async () => {
    for (const c of [ctx.cashier, ctx.viewer]) {
      const r = await rpc(c, "shipping_cost_report", { p_from: FROM, p_to: TO, p_store: null });
      expect(r.error?.message).toMatch(/forbidden/);
    }
  });

  it("aislamiento: otro negocio no ve nada ajeno y una sucursal ajena es forbidden", async () => {
    const r = await rpc(ctx.owner, "shipping_cost_report", { p_from: FROM, p_to: TO, p_store: ctx.storeB });
    expect(r.error?.message).toMatch(/forbidden/);
  });

  it("gating: sin la feature envios → feature_not_in_plan", async () => {
    const r = await rpc(ctx.ownerB, "shipping_cost_report", { p_from: FROM, p_to: TO, p_store: null });
    expect(r.error?.message).toMatch(/feature_not_in_plan: envios/);
  });

  it("rango inválido y anónimo sin acceso", async () => {
    const bad = await rpc(ctx.owner, "shipping_cost_report", { p_from: TO, p_to: FROM, p_store: null });
    expect(bad.error?.message).toMatch(/invalid_range/);
    const long = await rpc(ctx.owner, "shipping_cost_report", {
      p_from: "2025-01-01T03:00:00.000Z",
      p_to: TO,
      p_store: null,
    });
    expect(long.error?.message).toMatch(/range_too_long/);
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const a = await rpc(anon, "shipping_cost_report", { p_from: FROM, p_to: TO, p_store: null });
    expect(a.error).not.toBeNull();
  });
});
