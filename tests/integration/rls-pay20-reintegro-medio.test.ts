// @vitest-environment node
// =============================================================================
// PAY-20 · Reintegro por el medio original en el wizard (ADR-067, adenda;
// migración 20270207170000): provider_refund_options, return_sale_v2 con
// p_refund_provider (Talo total o parcial; Ualá Bis sólo el cobro completo),
// gating del servidor (reintegro_mp + feature del medio), PIN 'reintegro_mp',
// RLS de mp_refunds, claim por medio y respaldo en vale.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
//
// Escenario: negocio A con `reintegro_mp`, `talo` y `ualabis` (addons, sin
// dlocalgo), dueño y cajero; venta 1 de $1000 (2 x $500) cobrada con Talo y
// venta 2 de $1000 (2 x $500) cobrada con Ualá Bis. Negocio B, otro dueño.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `p20-${Math.random().toString(36).slice(2, 8)}`;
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
  talo: Sale;
  uala: Sale;
  talo2: Sale;
  taloLeg: string;
  userIds: string[];
};
const ctx = {} as Ctx;

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;
const obj = (r: RpcResult) => r.data as Record<string, unknown>;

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

async function makeSale(number: number, provider: string): Promise<Sale> {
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
      provider_key: provider,
      amount: 1000,
      status: "approved",
      preference_id: `${provider}-${STAMP}-${number}`,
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
  p_refund_provider: "talo",
  ...over,
});

describe.skipIf(!enabled)("PAY-20 · reintegro por el medio original · RLS y RPC", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: tenants, error } = await admin
      .from("tenants")
      .insert([
        { name: `P20 A ${STAMP}`, slug: `p20a-${STAMP}`, status: "active" },
        { name: `P20 B ${STAMP}`, slug: `p20b-${STAMP}`, status: "active" },
      ])
      .select("id");
    if (error || !tenants) throw error ?? new Error("tenants");
    ctx.tenantA = tenants[0]!.id;
    ctx.tenantB = tenants[1]!.id;

    const { error: addErr } = await admin.from("subscription_addons").insert(
      ["reintegro_mp", "talo", "ualabis"].map((addon_key) => ({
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

    ctx.talo = await makeSale(996001, "talo");
    ctx.uala = await makeSale(996002, "ualabis");
    ctx.talo2 = await makeSale(996003, "talo");
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      await admin.from("talo_refunds" as never).delete().eq("tenant_id", t);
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

  it("opciones del wizard: cobros de Talo y Ualá Bis, features y aislamiento", async () => {
    const r = await rpc(ctx.cashier.client, "provider_refund_options", { p_sale_id: ctx.talo.id });
    expect(r.error).toBeNull();
    const o = obj(r) as {
      feature: boolean;
      is_supervisor: boolean;
      providers: Record<string, boolean>;
      payments: { provider_key: string; refundable: number }[];
    };
    expect(o.feature).toBe(true);
    expect(o.is_supervisor).toBe(false);
    expect(o.providers).toMatchObject({ talo: true, ualabis: true, dlocalgo: false });
    expect(o.payments).toHaveLength(1);
    expect(o.payments[0]).toMatchObject({ provider_key: "talo" });
    expect(Number(o.payments[0]!.refundable)).toBe(1000);

    // Mercado Pago no ve estos cobros (el front de main sigue igual).
    const mp = await rpc(ctx.cashier.client, "mp_refund_options", { p_sale_id: ctx.talo.id });
    expect((obj(mp).payments as unknown[]).length).toBe(0);

    const other = await rpc(ctx.ownerB.client, "provider_refund_options", { p_sale_id: ctx.talo.id });
    expect(other.error?.message).toMatch(/sale_not_found/);
  });

  it("valida medio, feature, motivo, tope y PIN sin dejar nada registrado", async () => {
    const bad = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.talo, { p_refund_provider: "getnet" }));
    expect(bad.error?.message).toMatch(/invalid_refund_provider/);

    // dLocal Go no está en el plan: el servidor corta aunque la UI no lo ofrezca.
    const noFeature = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.talo, { p_refund_provider: "dlocalgo" }));
    expect(noFeature.error?.message).toMatch(/feature_not_in_plan: dlocalgo/);

    // El cobro es de Talo, no de Ualá Bis.
    const wrong = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.talo, { p_refund_provider: "ualabis" }));
    expect(wrong.error?.message).toMatch(/provider_payment_not_refundable/);

    const noReason = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.talo, { p_reason_id: null }));
    expect(noReason.error?.message).toMatch(/provider_refund_reason_required/);

    const over = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.talo, { p_mp_amount: 1500 }));
    expect(over.error?.message).toMatch(/provider_amount_exceeds_refundable/);

    const overReturn = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.talo, { p_mp_amount: 800 }));
    expect(overReturn.error?.message).toMatch(/mp_amount_exceeds_return/);

    const cashier = await rpc(ctx.cashier.client, "return_sale_v2", args(ctx.talo));
    expect(cashier.error?.message).toMatch(/supervisor_required:reintegro_mp/);

    const { data: rets } = await ctx.admin.from("sale_returns").select("id").in("sale_id", [ctx.talo.id, ctx.uala.id]);
    expect(rets ?? []).toHaveLength(0);
  });

  it("Talo parcial: pata 'pending' por Talo y el resto en vale", async () => {
    const r = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.talo));
    expect(r.error).toBeNull();
    const res = obj(r);
    expect(Number(res.mp_amount)).toBe(300);
    expect(Number(res.rest_amount)).toBe(200);
    expect(res.refund_provider).toBe("talo");
    expect(res.voucher_code).toBeTruthy();
    ctx.taloLeg = String(res.mp_refund_id);

    const { data: leg } = await ctx.admin
      .from("mp_refunds" as never)
      .select("provider_key, status, amount, intent_id")
      .eq("id", ctx.taloLeg)
      .single();
    expect(leg).toMatchObject({ provider_key: "talo", status: "pending", intent_id: ctx.talo.intent });

    const { data: ret } = await ctx.admin
      .from("sale_returns")
      .select("refund_method, mp_refund_amount")
      .eq("id", String(res.return_id))
      .single();
    expect(ret).toMatchObject({ refund_method: "store_credit" });
    expect(Number((ret as { mp_refund_amount: number }).mp_refund_amount)).toBe(300);

    const left = await rpc(ctx.cashier.client, "provider_refund_options", { p_sale_id: ctx.talo.id });
    expect(Number((obj(left).payments as { refundable: number }[])[0]!.refundable)).toBe(700);

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("after_data")
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "mp_refund_requested")
      .eq("entity_id", ctx.taloLeg);
    expect((audit ?? []).length).toBe(1);
    expect((audit![0] as { after_data: { provider: string } }).after_data.provider).toBe("talo");
  });

  it("mp_refunds: visible en el negocio, invisible afuera", async () => {
    const mine = await ctx.cashier.client.from("mp_refunds" as never).select("id").eq("id", ctx.taloLeg);
    expect(mine.data ?? []).toHaveLength(1);
    const other = await ctx.ownerB.client.from("mp_refunds" as never).select("id").eq("id", ctx.taloLeg);
    expect(other.data ?? []).toHaveLength(0);
  });

  it("claim con otro intent: se rechaza sin tocar la pata", async () => {
    const r = await rpc(ctx.admin, "_mp_refund_claim", {
      p_id: ctx.taloLeg,
      p_tenant: ctx.tenantA,
      p_user: ctx.owner.id,
      p_provider: "talo",
      p_intent: ctx.uala.intent,
    });
    expect(obj(r)).toMatchObject({ error: "intent_mismatch" });
    const { data: row } = await ctx.admin.from("mp_refunds" as never).select("status").eq("id", ctx.taloLeg).single();
    expect(row).toMatchObject({ status: "pending" });
  });

  it("claim por medio: la Edge de MP no toma una pata de Talo; la de Talo sí", async () => {
    const asMp = await rpc(ctx.admin, "_mp_refund_claim", { p_id: ctx.taloLeg, p_tenant: ctx.tenantA, p_user: ctx.owner.id });
    expect(obj(asMp)).toMatchObject({ error: "provider_mismatch" });
    const asUala = await rpc(ctx.admin, "_mp_refund_claim", {
      p_id: ctx.taloLeg,
      p_tenant: ctx.tenantA,
      p_user: ctx.owner.id,
      p_provider: "ualabis",
    });
    expect(obj(asUala)).toMatchObject({ error: "provider_mismatch" });

    const byUser = await rpc(ctx.owner.client, "_mp_refund_claim", {
      p_id: ctx.taloLeg,
      p_tenant: ctx.tenantA,
      p_user: ctx.owner.id,
      p_provider: "talo",
    });
    expect(byUser.error).not.toBeNull();

    const c = await rpc(ctx.admin, "_mp_refund_claim", {
      p_id: ctx.taloLeg,
      p_tenant: ctx.tenantA,
      p_user: ctx.owner.id,
      p_provider: "talo",
      p_intent: ctx.talo.intent,
    });
    expect(obj(c)).toMatchObject({ provider_key: "talo", intent_id: ctx.talo.intent });
    expect(Number(obj(c).amount)).toBe(300);

    const fin = await rpc(ctx.admin, "_mp_refund_finish", {
      p_id: ctx.taloLeg,
      p_tenant: ctx.tenantA,
      p_user: ctx.owner.id,
      p_status: "failed",
      p_error_code: "talo_refund_failed",
    });
    expect(fin.error).toBeNull();
  });

  it("respaldo: Talo no pudo → vale, con el nombre del medio", async () => {
    const fb = await rpc(ctx.owner.client, "mp_refund_fallback", { p_refund_id: ctx.taloLeg, p_method: "store_credit" });
    expect(fb.error).toBeNull();
    expect(obj(fb).voucher_code).toBeTruthy();
    const { data: mov } = await ctx.admin
      .from("store_credit_movements")
      .select("reason")
      .eq("tenant_id", ctx.tenantA)
      .like("reason", "%Talo no pudo%");
    expect((mov ?? []).length).toBe(1);
    const { data: row } = await ctx.admin.from("mp_refunds" as never).select("status").eq("id", ctx.taloLeg).single();
    expect(row).toMatchObject({ status: "fallback" });
  });

  it("Ualá Bis: una devolución parcial no se puede reintegrar por ahí; la total sí", async () => {
    const partial = await rpc(
      ctx.owner.client,
      "return_sale_v2",
      args(ctx.uala, { p_refund_provider: "ualabis", p_mp_amount: 500 }),
    );
    expect(partial.error?.message).toMatch(/provider_refund_full_only/);

    const full = await rpc(
      ctx.owner.client,
      "return_sale_v2",
      args(ctx.uala, {
        p_refund_provider: "ualabis",
        p_mp_amount: 1000,
        p_items: ctx.uala.items.map((id) => ({ sale_item_id: id, quantity: 1 })),
      }),
    );
    expect(full.error).toBeNull();
    const res = obj(full);
    expect(Number(res.rest_amount)).toBe(0);
    const { data: ret } = await ctx.admin.from("sale_returns").select("refund_method").eq("id", String(res.return_id)).single();
    expect(ret).toMatchObject({ refund_method: "ualabis" });

    const left = await rpc(ctx.cashier.client, "provider_refund_options", { p_sale_id: ctx.uala.id });
    expect(Number((obj(left).payments as { refundable: number }[])[0]!.refundable)).toBe(0);
  });

  it("Talo: lo devuelto desde Cobros QR resta de lo reintegrable", async () => {
    // Devolución por diferencia (excess) en curso, sin pata.
    const { error } = await ctx.admin.from("talo_refunds" as never).insert({
      tenant_id: ctx.tenantA,
      intent_id: ctx.talo2.intent,
      payment_id: `talo-${STAMP}-996003`,
      kind: "excess",
      refund_type: "PARTIAL",
      amount: 400,
      status: "initiated",
    } as never);
    expect(error).toBeNull();
    const o = await rpc(ctx.cashier.client, "provider_refund_options", { p_sale_id: ctx.talo2.id });
    expect(Number((obj(o).payments as { refundable: number }[])[0]!.refundable)).toBe(600);
    const over = await rpc(ctx.owner.client, "return_sale_v2", args(ctx.talo2, { p_mp_amount: 500, p_items: ctx.talo2.items.map((id) => ({ sale_item_id: id, quantity: 1 })) }));
    expect(over.error).toBeNull();
    const o2 = await rpc(ctx.cashier.client, "provider_refund_options", { p_sale_id: ctx.talo2.id });
    expect(Number((obj(o2).payments as { refundable: number }[])[0]!.refundable)).toBe(100);
    const legId = String(obj(over).mp_refund_id);

    // La fila de Talo de ESTA pata no se cuenta dos veces mientras la pata vive.
    const ins = await ctx.admin.from("talo_refunds" as never).insert({
      tenant_id: ctx.tenantA,
      intent_id: ctx.talo2.intent,
      payment_id: `talo-${STAMP}-996003`,
      kind: "return",
      refund_type: "PARTIAL",
      amount: 500,
      status: "refunded",
      return_refund_id: legId,
    } as never);
    expect(ins.error).toBeNull();
    const o3 = await rpc(ctx.cashier.client, "provider_refund_options", { p_sale_id: ctx.talo2.id });
    expect(Number((obj(o3).payments as { refundable: number }[])[0]!.refundable)).toBe(100);

    // La pata falló pero su fila de Talo dice que la plata salió: sin respaldo.
    await rpc(ctx.admin, "_mp_refund_claim", { p_id: legId, p_tenant: ctx.tenantA, p_user: ctx.owner.id, p_provider: "talo" });
    await rpc(ctx.admin, "_mp_refund_finish", {
      p_id: legId, p_tenant: ctx.tenantA, p_user: ctx.owner.id, p_status: "failed", p_error_code: "talo_refund_failed",
    });
    const fb = await rpc(ctx.owner.client, "mp_refund_fallback", { p_refund_id: legId, p_method: "store_credit" });
    expect(fb.error?.message).toMatch(/refund_needs_review/);
    // Y lo devuelto sigue restando aunque la pata ya no esté viva.
    const o4 = await rpc(ctx.cashier.client, "provider_refund_options", { p_sale_id: ctx.talo2.id });
    expect(Number((obj(o4).payments as { refundable: number }[])[0]!.refundable)).toBe(100);
  });

  it("Talo rechazó por tope superado: sin respaldo en efectivo o vale", async () => {
    const { data: ret } = await ctx.admin.from("sale_returns").select("id").eq("sale_id", ctx.talo2.id).limit(1).single();
    const retId = (ret as unknown as { id: string }).id;
    // Pata que Talo rechazó porque ya se había devuelto (tope superado).
    const { data: leg, error } = await ctx.admin
      .from("mp_refunds" as never)
      .insert({
        tenant_id: ctx.tenantA,
        sale_id: ctx.talo2.id,
        sale_return_id: retId,
        payment_id: ctx.talo2.payment,
        intent_id: ctx.talo2.intent,
        provider_key: "talo",
        amount: 50,
        status: "failed",
        error_code: "amount_exceeds_refundable",
        requested_by: ctx.owner.id,
      } as never)
      .select("id")
      .single();
    expect(error).toBeNull();
    const fb = await rpc(ctx.owner.client, "mp_refund_fallback", { p_refund_id: (leg as unknown as { id: string }).id, p_method: "store_credit" });
    expect(fb.error?.message).toMatch(/refund_needs_review/);
  });

  it("Mercado Pago sin p_refund_provider: la firma de siempre sigue andando", async () => {
    // Sin pata: devolución en vale con 7 argumentos, como el front de main.
    const r = await rpc(ctx.owner.client, "return_sale_v2", {
      p_sale_id: ctx.talo.id,
      p_items: [{ sale_item_id: ctx.talo.items[1], quantity: 1 }],
      p_reason_id: ctx.reason,
      p_refund: "store_credit",
    });
    expect(r.error).toBeNull();
    expect(obj(r).refund_provider).toBeNull();
  });
});
