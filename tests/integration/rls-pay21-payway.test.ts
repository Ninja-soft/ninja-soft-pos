// @vitest-environment node
// =============================================================================
// PAY-21 · Devolución por API en Payway (ADR-067, adenda 2; migración
// 20270207210000): payway_refunds (RLS por tenant, sólo lectura del negocio),
// provider_refund_options / return_sale_v2 con Payway (total o parcial,
// gating reintegro_mp + payway), lo reintegrable resta las devoluciones de
// Payway sin contar dos veces la pata, el claim por medio y el respaldo en
// efectivo o vale bloqueado cuando la plata pudo haber salido.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
//
// Escenario: negocio A con `reintegro_mp` y `payway` (addons), dueño y cajero;
// venta 1 y venta 2 de $1000 (2 x $500) cobradas con Payway. Negocio B, otro dueño.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `p21-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Sale = { id: string; items: string[]; intent: string; payment: string };
type Ctx = {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  owner: User;
  cashier: User;
  ownerB: User;
  store: string;
  customer: string;
  reason: string;
  s1: Sale;
  s2: Sale;
  leg1: string;
  userIds: string[];
};
const ctx = {} as Ctx;

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;
const obj = (r: RpcResult) => r.data as Record<string, unknown>;
const refundable = async (s: Sale) => {
  const r = await rpc(ctx.cashier.client, "provider_refund_options", { p_sale_id: s.id });
  expect(r.error).toBeNull();
  return Number((obj(r).payments as { refundable: number }[])[0]!.refundable);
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

async function makeSale(number: number): Promise<Sale> {
  const { admin } = ctx;
  const { data: sale, error: saErr } = await admin
    .from("sales")
    .insert({
      tenant_id: ctx.tenantA,
      store_id: ctx.store,
      customer_id: ctx.customer,
      number,
      subtotal: 1000,
      total: 1000,
      status: "completed",
    })
    .select("id")
    .single();
  if (saErr || !sale) throw saErr ?? new Error("sale");
  const saleId = sale.id as string;
  const { data: items, error: itErr } = await admin
    .from("sale_items")
    .insert([
      { tenant_id: ctx.tenantA, sale_id: saleId, product_name: "A", quantity: 1, unit_price: 500, subtotal: 500 },
      { tenant_id: ctx.tenantA, sale_id: saleId, product_name: "B", quantity: 1, unit_price: 500, subtotal: 500 },
    ])
    .select("id, product_name");
  if (itErr || !items) throw itErr ?? new Error("items");
  const ids = ["A", "B"].map((n) => (items as { id: string; product_name: string }[]).find((i) => i.product_name === n)!.id);
  const { data: intent, error: inErr } = await admin
    .from("mp_payment_intents")
    .insert({
      tenant_id: ctx.tenantA,
      provider_key: "payway",
      amount: 1000,
      status: "approved",
      mp_payment_id: String(90000000 + number),
      sale_id: saleId,
    } as never)
    .select("id")
    .single();
  if (inErr || !intent) throw inErr ?? new Error("intent");
  const intentId = (intent as { id: string }).id;
  const { data: payment, error: pErr } = await admin
    .from("payments")
    .insert({ tenant_id: ctx.tenantA, sale_id: saleId, method: "qr", amount: 1000, reference: intentId } as never)
    .select("id")
    .single();
  if (pErr || !payment) throw pErr ?? new Error("payment");
  return { id: saleId, items: ids, intent: intentId, payment: (payment as { id: string }).id };
}

const args = (s: Sale, over: Record<string, unknown> = {}) => ({
  p_sale_id: s.id,
  p_items: [{ sale_item_id: s.items[0], quantity: 1 }],
  p_reason_id: ctx.reason,
  p_refund: "store_credit",
  p_mp_payment_id: s.payment,
  p_mp_amount: 300,
  p_refund_provider: "payway",
  ...over,
});

const ledgerRow = (s: Sale, over: Record<string, unknown> = {}) => ({
  tenant_id: ctx.tenantA,
  intent_id: s.intent,
  payment_id: "90000001",
  amount: 100,
  status: "refunded",
  ...over,
});

describe.skipIf(!enabled)("PAY-21 · devolución por API en Payway · RLS y RPC", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: tenants, error } = await admin
      .from("tenants")
      .insert([
        { name: `P21 A ${STAMP}`, slug: `p21a-${STAMP}`, status: "active" },
        { name: `P21 B ${STAMP}`, slug: `p21b-${STAMP}`, status: "active" },
      ])
      .select("id");
    if (error || !tenants) throw error ?? new Error("tenants");
    ctx.tenantA = tenants[0]!.id;
    ctx.tenantB = tenants[1]!.id;

    const { error: addErr } = await admin.from("subscription_addons").insert(
      ["reintegro_mp", "payway"].map((addon_key) => ({
        tenant_id: ctx.tenantA,
        addon_key,
        status: "active",
        source: "granted",
      })),
    );
    if (addErr) throw addErr;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenantA, "cashier");
    ctx.ownerB = await makeUser(admin, `owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.ownerB.id);

    const { data: st, error: stErr } = await admin
      .from("stores")
      .insert({ tenant_id: ctx.tenantA, name: `Local ${STAMP}` })
      .select("id")
      .single();
    if (stErr || !st) throw stErr ?? new Error("store");
    ctx.store = st.id as string;

    const { data: cu, error: cuErr } = await admin
      .from("customers")
      .insert({ tenant_id: ctx.tenantA, name: `Cliente ${STAMP}` })
      .select("id")
      .single();
    if (cuErr || !cu) throw cuErr ?? new Error("customer");
    ctx.customer = cu.id as string;

    const { data: rr, error: rrErr } = await admin
      .from("return_reasons")
      .insert({ tenant_id: ctx.tenantA, label: "Falla" })
      .select("id")
      .single();
    if (rrErr || !rr) throw rrErr ?? new Error("reason");
    ctx.reason = rr.id as string;

    ctx.s1 = await makeSale(997001);
    ctx.s2 = await makeSale(997002);
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      await admin.from("payway_refunds" as never).delete().eq("tenant_id", t);
      await admin.from("mp_refunds" as never).delete().eq("tenant_id", t);
      await admin.from("store_credit_movements").delete().eq("tenant_id", t);
      await admin.from("store_credit_vouchers" as never).delete().eq("tenant_id", t);
      await admin.from("sale_returns").delete().eq("tenant_id", t);
      await admin.from("payments").delete().eq("tenant_id", t);
      await admin.from("sale_items").delete().eq("tenant_id", t);
      await admin.from("mp_payment_intents").delete().eq("tenant_id", t);
      await admin.from("sales").delete().eq("tenant_id", t);
      await admin.from("notifications").delete().eq("target_tenant_id", t);
      await admin.from("audit_logs").delete().eq("tenant_id", t);
      await admin.from("supervisor_auth_tokens").delete().eq("tenant_id", t);
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      await admin.from("tenant_users").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("opciones del wizard: cobro de Payway, feature y aislamiento", async () => {
    const r = await rpc(ctx.cashier.client, "provider_refund_options", { p_sale_id: ctx.s1.id });
    expect(r.error).toBeNull();
    const o = obj(r) as { providers: Record<string, boolean>; payments: { provider_key: string; refundable: number }[] };
    expect(o.providers).toMatchObject({ payway: true });
    expect(o.payments).toHaveLength(1);
    expect(o.payments[0]).toMatchObject({ provider_key: "payway" });
    expect(Number(o.payments[0]!.refundable)).toBe(1000);
    const other = await rpc(ctx.ownerB.client, "provider_refund_options", { p_sale_id: ctx.s1.id });
    expect(other.error?.message).toMatch(/sale_not_found/);
  });

  it("sin Payway en el plan: el servidor corta", async () => {
    await ctx.admin.from("subscription_addons").update({ status: "cancelled" } as never).eq("tenant_id", ctx.tenantA).eq("addon_key", "payway");
    try {
      const r = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.s1));
      expect(r.error?.message).toMatch(/feature_not_in_plan: payway/);
    } finally {
      await ctx.admin.from("subscription_addons").update({ status: "active" } as never).eq("tenant_id", ctx.tenantA).eq("addon_key", "payway");
    }
  });

  it("tope y PIN sin dejar nada registrado", async () => {
    const over = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.s1, { p_mp_amount: 1500 }));
    expect(over.error?.message).toMatch(/provider_amount_exceeds_refundable/);
    const cashier = await rpc(ctx.cashier.client, "return_sale_v2", args(ctx.s1));
    expect(cashier.error?.message).toMatch(/supervisor_required:reintegro_mp/);
    const { data: rets } = await ctx.admin.from("sale_returns").select("id").eq("sale_id", ctx.s1.id);
    expect(rets ?? []).toHaveLength(0);
  });

  it("Payway parcial: pata 'pending' por Payway y el resto en vale", async () => {
    const r = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.s1));
    expect(r.error).toBeNull();
    const res = obj(r);
    expect(Number(res.mp_amount)).toBe(300);
    expect(Number(res.rest_amount)).toBe(200);
    expect(res.refund_provider).toBe("payway");
    ctx.leg1 = String(res.mp_refund_id);
    const { data: leg } = await ctx.admin
      .from("mp_refunds" as never)
      .select("provider_key, status, intent_id")
      .eq("id", ctx.leg1)
      .single();
    expect(leg).toMatchObject({ provider_key: "payway", status: "pending", intent_id: ctx.s1.intent });
    expect(await refundable(ctx.s1)).toBe(700);
  });

  it("payway_refunds: cada negocio lee sólo lo suyo y nadie escribe desde el cliente", async () => {
    const ins = await ctx.admin
      .from("payway_refunds" as never)
      .insert(ledgerRow(ctx.s2, { status: "failed", error_code: "payway_rejected" }) as never)
      .select("id")
      .single();
    expect(ins.error).toBeNull();
    const id = (ins.data as unknown as { id: string }).id;
    const mine = await ctx.cashier.client.from("payway_refunds" as never).select("id").eq("id", id);
    expect(mine.data ?? []).toHaveLength(1);
    const other = await ctx.ownerB.client.from("payway_refunds" as never).select("id").eq("id", id);
    expect(other.data ?? []).toHaveLength(0);
    const write = await ctx.owner.client.from("payway_refunds" as never).insert(ledgerRow(ctx.s2) as never);
    expect(write.error).not.toBeNull();
    const upd = await ctx.owner.client.from("payway_refunds" as never).update({ status: "refunded" } as never).eq("id", id).select("id");
    expect(upd.data ?? []).toHaveLength(0);
    const del = await ctx.owner.client.from("payway_refunds" as never).delete().eq("id", id).select("id");
    expect(del.data ?? []).toHaveLength(0);
    const { data: still } = await ctx.admin.from("payway_refunds" as never).select("status").eq("id", id).single();
    expect(still).toMatchObject({ status: "failed" });
  });

  it("una devolución en curso por cobro (índice único)", async () => {
    const a = await ctx.admin.from("payway_refunds" as never).insert(ledgerRow(ctx.s2, { status: "requested" }) as never).select("id").single();
    expect(a.error).toBeNull();
    const b = await ctx.admin.from("payway_refunds" as never).insert(ledgerRow(ctx.s2, { status: "initiated" }) as never);
    expect(b.error?.code).toBe("23505");
    await ctx.admin.from("payway_refunds" as never).delete().eq("id", (a.data as unknown as { id: string }).id);
  });

  it("lo devuelto por Payway fuera del wizard resta; la fila de una pata viva no cuenta dos veces", async () => {
    expect(await refundable(ctx.s2)).toBe(1000);
    const ext = await ctx.admin.from("payway_refunds" as never).insert(ledgerRow(ctx.s2, { amount: 200 }) as never);
    expect(ext.error).toBeNull();
    expect(await refundable(ctx.s2)).toBe(800);

    const r = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.s2, { p_mp_amount: 500, p_items: ctx.s2.items.map((id) => ({ sale_item_id: id, quantity: 1 })) }));
    expect(r.error).toBeNull();
    const legId = String(obj(r).mp_refund_id);
    expect(await refundable(ctx.s2)).toBe(300);
    const over = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.s2, { p_mp_amount: 400 }));
    expect(over.error?.message).toMatch(/provider_amount_exceeds_refundable|qty_exceeds/);

    const linked = await ctx.admin
      .from("payway_refunds" as never)
      .insert(ledgerRow(ctx.s2, { amount: 500, return_refund_id: legId }) as never);
    expect(linked.error).toBeNull();
    expect(await refundable(ctx.s2)).toBe(300);
    // Otra fila viva o hecha de la misma pata: el índice la frena.
    const dup = await ctx.admin
      .from("payway_refunds" as never)
      .insert(ledgerRow(ctx.s2, { amount: 1, status: "refunded", return_refund_id: legId }) as never);
    expect(dup.error?.code).toBe("23505");

    // La pata falla pero su fila de Payway dice que la plata salió: sin respaldo,
    // y lo devuelto sigue restando aunque la pata ya no esté viva.
    const c = await rpc(ctx.admin, "_mp_refund_claim", {
      p_id: legId, p_tenant: ctx.tenantA, p_user: ctx.owner.id, p_provider: "payway", p_intent: ctx.s2.intent,
    });
    expect(obj(c)).toMatchObject({ provider_key: "payway" });
    await rpc(ctx.admin, "_mp_refund_finish", {
      p_id: legId, p_tenant: ctx.tenantA, p_user: ctx.owner.id, p_status: "failed", p_error_code: "payway_rejected",
    });
    const fb = await rpc(ctx.owner.client, "mp_refund_fallback", { p_refund_id: legId, p_method: "store_credit" });
    expect(fb.error?.message).toMatch(/refund_needs_review/);
    expect(await refundable(ctx.s2)).toBe(300);
  });

  it("claim: otro medio u otro intent no toman la pata de Payway", async () => {
    const asMp = await rpc(ctx.admin, "_mp_refund_claim", { p_id: ctx.leg1, p_tenant: ctx.tenantA, p_user: ctx.owner.id });
    expect(obj(asMp)).toMatchObject({ error: "provider_mismatch" });
    const asTalo = await rpc(ctx.admin, "_mp_refund_claim", {
      p_id: ctx.leg1, p_tenant: ctx.tenantA, p_user: ctx.owner.id, p_provider: "talo",
    });
    expect(obj(asTalo)).toMatchObject({ error: "provider_mismatch" });
    const wrongIntent = await rpc(ctx.admin, "_mp_refund_claim", {
      p_id: ctx.leg1, p_tenant: ctx.tenantA, p_user: ctx.owner.id, p_provider: "payway", p_intent: ctx.s2.intent,
    });
    expect(obj(wrongIntent)).toMatchObject({ error: "intent_mismatch" });
    const otherTenant = await rpc(ctx.admin, "_mp_refund_claim", {
      p_id: ctx.leg1, p_tenant: ctx.tenantB, p_user: ctx.ownerB.id, p_provider: "payway", p_intent: ctx.s1.intent,
    });
    expect(obj(otherTenant)).toMatchObject({ error: "refund_not_found" });
    const { data: row } = await ctx.admin.from("mp_refunds" as never).select("status").eq("id", ctx.leg1).single();
    expect(row).toMatchObject({ status: "pending" });
  });

  it("pata de Payway en processing: un segundo claim no la vuelve a mandar ni se paga en vale", async () => {
    // (La de más de 2 minutos pasa a 'error' stale_processing: lo cubre el
    // claim de PAY-20 para todo medio que no es Mercado Pago; acá updated_at lo
    // fija el trigger, así que se prueba la ventana corta.)
    const c = await rpc(ctx.admin, "_mp_refund_claim", {
      p_id: ctx.leg1, p_tenant: ctx.tenantA, p_user: ctx.owner.id, p_provider: "payway", p_intent: ctx.s1.intent,
    });
    expect(obj(c)).toMatchObject({ provider_key: "payway" });
    const again = await rpc(ctx.admin, "_mp_refund_claim", {
      p_id: ctx.leg1, p_tenant: ctx.tenantA, p_user: ctx.owner.id, p_provider: "payway", p_intent: ctx.s1.intent,
    });
    expect(obj(again)).toMatchObject({ error: "in_progress" });
    const fb = await rpc(ctx.owner.client, "mp_refund_fallback", { p_refund_id: ctx.leg1, p_method: "store_credit" });
    expect(fb.error?.message).toMatch(/refund_not_fallbackable/);
  });

  it("Payway rechazó sin fila que haya salido: vale con el nombre del medio", async () => {
    const { data: ret } = await ctx.admin.from("sale_returns").select("id").eq("sale_id", ctx.s1.id).limit(1).single();
    const { data: leg, error } = await ctx.admin
      .from("mp_refunds" as never)
      .insert({
        tenant_id: ctx.tenantA,
        sale_id: ctx.s1.id,
        sale_return_id: (ret as unknown as { id: string }).id,
        payment_id: ctx.s1.payment,
        intent_id: ctx.s1.intent,
        provider_key: "payway",
        amount: 50,
        status: "failed",
        error_code: "payway_rejected",
        requested_by: ctx.owner.id,
      } as never)
      .select("id")
      .single();
    expect(error).toBeNull();
    const fb = await rpc(ctx.owner.client, "mp_refund_fallback", {
      p_refund_id: (leg as unknown as { id: string }).id,
      p_method: "store_credit",
    });
    expect(fb.error).toBeNull();
    const { data: mov } = await ctx.admin
      .from("store_credit_movements")
      .select("reason")
      .eq("tenant_id", ctx.tenantA)
      .like("reason", "%Payway no pudo%");
    expect((mov ?? []).length).toBe(1);

    // Rechazo por "ya devuelto" o "monto superado": sin respaldo.
    for (const code of ["already_refunded", "exceed_amount"]) {
      const { data: l2 } = await ctx.admin
        .from("mp_refunds" as never)
        .insert({
          tenant_id: ctx.tenantA,
          sale_id: ctx.s1.id,
          sale_return_id: (ret as unknown as { id: string }).id,
          payment_id: ctx.s1.payment,
          intent_id: ctx.s1.intent,
          provider_key: "payway",
          amount: 10,
          status: "failed",
          error_code: code,
          requested_by: ctx.owner.id,
        } as never)
        .select("id")
        .single();
      const f2 = await rpc(ctx.owner.client, "mp_refund_fallback", {
        p_refund_id: (l2 as unknown as { id: string }).id,
        p_method: "store_credit",
      });
      expect(f2.error?.message, code).toMatch(/refund_needs_review/);
    }
  });
});
