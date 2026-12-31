// @vitest-environment node
// =============================================================================
// PRD-04 (ADR-286) · Segmentos de cliente en el motor de promociones, contra la
// base (migración 20270210140000_prd04_segmentos_promo.sql):
//   · sin la feature `promociones_segmentos`, guardar una promo con segmento o
//     grupo da feature_not_in_plan (trigger de promotions) y una promo con
//     segmento ya guardada deja de aplicarse (_promo_evaluate la descarta);
//   · create_sale aplica la promo "frecuente" (3 compras en 90 días) al cliente
//     frecuente y no al nuevo; la de grupo VIP sólo al cliente VIP;
//   · promotion_customer_facts da los mismos hechos que usa create_sale (los
//     usa el POS, lib/promotions/engine.ts).
// La paridad TS = SQL de las reglas la corre tests/integration/rls-promociones.test.ts
// con los casos "segmento:" / "grupo:" de tests/fixtures/promoMatrix.ts.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd04-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  owner: User;
  cashier: User;
  userIds: string[];
  store: string;
  shift: string;
  remera: string;
  gorra: string;
  gaseosa: string;
  frecuente: string;
  nuevo: string;
  vip: string;
  vipGroup: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

type SaleRes = { sale_id: string; total: number; promo_discount: number; promotions: { label: string; discount: number }[] };
const res = (r: RpcRes) => r.data as SaleRes;
const expectedOf = (r: RpcRes): number => {
  const m = r.error?.message ?? "";
  const i = m.indexOf("{");
  return i < 0 ? Number.NaN : Number((JSON.parse(m.slice(i)) as { expected: unknown }).expected);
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

const item = (productId: string, quantity: number, unitPrice: number) => ({
  product_id: productId,
  quantity,
  unit_price: unitPrice,
  discount: 0,
});

const sell = (args: Record<string, unknown>) =>
  rpc(ctx.cashier.client, "create_sale", { p_cash_shift_id: ctx.shift, ...args });

const insertPromo = (row: Record<string, unknown>) =>
  ctx.owner.client
    .from("promotions")
    .insert({ tenant_id: ctx.tenant, scope: "product", action_type: "percent", action_value: 10, ...row } as never)
    .select("id")
    .single();

async function addPromo(row: Record<string, unknown>): Promise<string> {
  const { data, error } = await insertPromo(row);
  if (error || !data) throw error ?? new Error("promo");
  return (data as { id: string }).id;
}

async function setSegmentsAddon(on: boolean) {
  if (on) {
    const { error } = await ctx.admin.from("subscription_addons").insert({
      tenant_id: ctx.tenant,
      addon_key: "promociones_segmentos",
      status: "active",
      source: "granted",
    } as never);
    if (error) throw error;
  } else {
    const { error } = await ctx.admin
      .from("subscription_addons")
      .delete()
      .eq("tenant_id", ctx.tenant)
      .eq("addon_key", "promociones_segmentos");
    if (error) throw error;
  }
}

async function addCustomer(name: string, groupId: string | null = null): Promise<string> {
  const { data, error } = await ctx.admin
    .from("customers")
    .insert({ tenant_id: ctx.tenant, name: `${name} ${STAMP}`, group_id: groupId } as never)
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("customer");
  return (data as { id: string }).id;
}

describe.skipIf(!enabled)("PRD-04 · segmentos de cliente en promociones", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const t = await admin
      .from("tenants")
      .insert({ name: `PRD04 ${STAMP}`, slug: `p-${STAMP}`, status: "active" })
      .select("id")
      .single();
    if (t.error || !t.data) throw t.error ?? new Error("tenant");
    ctx.tenant = (t.data as { id: string }).id;

    // `promociones` y `grupos_clientes` (para crear el grupo VIP):
    // `promociones_segmentos` se suma en el test que la necesita.
    const { error: aErr } = await admin.from("subscription_addons").insert(
      ["promociones", "grupos_clientes"].map((key) => ({
        tenant_id: ctx.tenant,
        addon_key: key,
        status: "active",
        source: "granted",
      })) as never,
    );
    if (aErr) throw aErr;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id);

    const st = await ctx.owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    ctx.store = (st.data as { id: string }).id;

    const prods = await admin
      .from("products")
      .insert(
        ["Remera", "Gorra", "Gaseosa"].map((n) => ({
          tenant_id: ctx.tenant,
          name: `${n} ${STAMP}`,
          price: 1000,
          stock: 0,
          track_stock: false,
        })) as never,
      )
      .select("id, name");
    if (prods.error || !prods.data) throw prods.error ?? new Error("products");
    const byName = (p: string) => (prods.data as { id: string; name: string }[]).find((x) => x.name.startsWith(p))!.id;
    ctx.remera = byName("Remera");
    ctx.gorra = byName("Gorra");
    ctx.gaseosa = byName("Gaseosa");

    const g = await admin
      .from("customer_groups")
      .insert({ tenant_id: ctx.tenant, name: `VIP ${STAMP}` } as never)
      .select("id")
      .single();
    if (g.error || !g.data) throw g.error ?? new Error("group");
    ctx.vipGroup = (g.data as { id: string }).id;

    ctx.frecuente = await addCustomer("Frecuente");
    ctx.nuevo = await addCustomer("Nuevo");
    ctx.vip = await addCustomer("Vip", ctx.vipGroup);

    const reg = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: ctx.store, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
    const sh = await rpc(ctx.cashier.client, "open_cash_shift", {
      p_register_id: (reg.data as { id: string }).id,
      p_opening_amount: 0,
    });
    if (sh.error) throw new Error(sh.error.message);
    ctx.shift = sh.data as string;

    // Tres compras previas del cliente frecuente (sin promo).
    for (let k = 0; k < 3; k++) {
      const r = await sell({
        p_items: [item(ctx.gaseosa, 1, 1000)],
        p_payments: [{ method: "cash", amount: 1000 }],
        p_customer_id: ctx.frecuente,
      });
      if (r.error) throw new Error(r.error.message);
    }
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("subscription_addons").delete().eq("tenant_id", ctx.tenant);
    await admin.from("tenants").delete().eq("id", ctx.tenant);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("sin la feature: guardar una promo con segmento o grupo da feature_not_in_plan", async () => {
    const seg = await insertPromo({ name: `Frecuentes ${STAMP}`, scope_ids: [ctx.remera], customer_segments: ["frequent"] });
    expect(seg.error?.message).toMatch(/feature_not_in_plan: promociones_segmentos/);
    const grp = await insertPromo({ name: `VIP ${STAMP}`, scope_ids: [ctx.gorra], customer_group_ids: [ctx.vipGroup] });
    expect(grp.error?.message).toMatch(/feature_not_in_plan: promociones_segmentos/);
    // Sin segmentos (null o vacío) se guarda como siempre.
    const plain = await insertPromo({ name: `General ${STAMP}`, scope_ids: [ctx.gaseosa], customer_segments: [], is_active: false });
    expect(plain.error).toBeNull();
    // Y sin la feature el POS no recibe hechos del cliente.
    const f = await rpc(ctx.cashier.client, "promotion_customer_facts", { p_customer: ctx.frecuente });
    expect(f.error).toBeNull();
    expect(f.data).toBeNull();
  });

  it("CHECK: segmento desconocido o ventana inválida se rechazan", async () => {
    await setSegmentsAddon(true);
    const bad = await insertPromo({ name: `Mal ${STAMP}`, scope_ids: [ctx.remera], customer_segments: ["vip"] });
    expect(bad.error?.message).toMatch(/promotions_segments_check/);
    const win = await insertPromo({ name: `Mal2 ${STAMP}`, scope_ids: [ctx.remera], customer_segments: ["frequent"], frequent_days: 0 });
    expect(win.error?.message).toMatch(/promotions_segments_check/);
    const grp = await insertPromo({ name: `Mal3 ${STAMP}`, scope_ids: [ctx.remera], customer_group_ids: [crypto.randomUUID()] });
    expect(grp.error?.message).toMatch(/invalid_customer_group/);
  });

  it("create_sale: la promo 'frecuente' aplica al cliente frecuente y no al nuevo", async () => {
    await addPromo({ name: `Frecuentes ${STAMP}`, scope_ids: [ctx.remera], customer_segments: ["frequent"] });

    const facts = await rpc(ctx.cashier.client, "promotion_customer_facts", { p_customer: ctx.frecuente });
    expect(facts.error).toBeNull();
    expect(facts.data).toMatchObject({ group_id: null, purchases: 3, recent: { "90": 3 } });

    const ok = await sell({
      p_items: [item(ctx.remera, 1, 1000)],
      p_payments: [{ method: "cash", amount: 900 }],
      p_customer_id: ctx.frecuente,
      p_promo_discount: 100,
    });
    expect(ok.error).toBeNull();
    expect(Number(res(ok).promo_discount)).toBe(100);
    expect(res(ok).promotions.map((p) => Number(p.discount))).toEqual([100]);

    // Cliente nuevo: el servidor no la aplica.
    const nuevo = await sell({
      p_items: [item(ctx.remera, 1, 1000)],
      p_payments: [{ method: "cash", amount: 900 }],
      p_customer_id: ctx.nuevo,
      p_promo_discount: 100,
    });
    expect(nuevo.error?.message).toMatch(/promo_mismatch/);
    expect(expectedOf(nuevo)).toBe(0);
    const nuevoFacts = await rpc(ctx.cashier.client, "promotion_customer_facts", { p_customer: ctx.nuevo });
    expect(nuevoFacts.data).toMatchObject({ purchases: 0, recent: { "90": 0 } });

    // Sin cliente tampoco.
    const sin = await sell({
      p_items: [item(ctx.remera, 1, 1000)],
      p_payments: [{ method: "cash", amount: 1000 }],
      p_promo_discount: 0,
    });
    expect(sin.error).toBeNull();
    expect(Number(res(sin).promo_discount)).toBe(0);
  });

  it("create_sale: la promo de grupo VIP aplica al cliente VIP y no a otro", async () => {
    await addPromo({ name: `VIP ${STAMP}`, scope_ids: [ctx.gorra], customer_group_ids: [ctx.vipGroup] });
    const vip = await sell({
      p_items: [item(ctx.gorra, 2, 1000)],
      p_payments: [{ method: "cash", amount: 1800 }],
      p_customer_id: ctx.vip,
      p_promo_discount: 200,
    });
    expect(vip.error).toBeNull();
    expect(Number(res(vip).promo_discount)).toBe(200);

    const otro = await sell({
      p_items: [item(ctx.gorra, 2, 1000)],
      p_payments: [{ method: "cash", amount: 1800 }],
      p_customer_id: ctx.frecuente,
      p_promo_discount: 200,
    });
    expect(otro.error?.message).toMatch(/promo_mismatch/);
    expect(expectedOf(otro)).toBe(0);
  });

  it("al perder la feature, la promo con segmento deja de aplicarse (no pasa a ser para todos)", async () => {
    await setSegmentsAddon(false);
    const r = await sell({
      p_items: [item(ctx.remera, 1, 1000)],
      p_payments: [{ method: "cash", amount: 900 }],
      p_customer_id: ctx.frecuente,
      p_promo_discount: 100,
    });
    expect(r.error?.message).toMatch(/promo_mismatch/);
    expect(expectedOf(r)).toBe(0);

    // Pausar la promo (sin tocar los segmentos) sigue permitido.
    const { data } = await ctx.owner.client
      .from("promotions")
      .select("id")
      .eq("tenant_id", ctx.tenant)
      .eq("name", `Frecuentes ${STAMP}`)
      .single();
    const upd = await ctx.owner.client
      .from("promotions")
      .update({ is_active: false } as never)
      .eq("id", (data as { id: string }).id);
    expect(upd.error).toBeNull();
    // Cambiar los segmentos, no.
    const seg = await ctx.owner.client
      .from("promotions")
      .update({ customer_segments: ["new"] } as never)
      .eq("id", (data as { id: string }).id);
    expect(seg.error?.message).toMatch(/feature_not_in_plan: promociones_segmentos/);
  });
});
