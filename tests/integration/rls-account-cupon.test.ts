// @vitest-environment node
// =============================================================================
// PAY-24 (ADR-303) · Cupón Rapipago / Pago Fácil por la deuda de cuenta
// corriente. Migración 20270212190000_pay24_cupon_cuenta_corriente.
//
//   · El intent de cuenta corriente con provider 'mp_cupon' exige además la
//     feature cupones_efectivo (trigger, server-side).
//   · Al pasar a 'approved' (lo que hacen mp_orders_webhook / mp_cupon status
//     tras re-leer la order) el MISMO trigger de PAY-23 registra UN recibo por
//     pago de MP aunque lleguen 5 aprobaciones en paralelo (FIFO, sin caja).
//   · Vencido + aprobación tardía → imputa una vez. Nunca paga una venta.
//   · Plan sin cupones al aprobarse → queda el error; con el plan de vuelta,
//     el dueño reintenta (el cajero no).
//
// Pagos de Mercado Pago SINTÉTICOS (ids inventados): no llama a MP.
// Corre contra un Supabase LOCAL con las migraciones aplicadas. Sin las
// variables la suite se salta. NUNCA apuntar estas variables a producción.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `pay24-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  noCupon: string;
  userIds: string[];
  ownerId: string;
  owner: SupabaseClient;
  cashier: SupabaseClient;
  ana: string;
  noCuponCustomer: string;
};

async function makeTenant(name: string, addons: string[]): Promise<string> {
  const { data, error } = await ctx.admin
    .from("tenants")
    .insert({ name: `${name} ${STAMP}`, slug: `${name.toLowerCase()}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("tenant");
  const id = (data as { id: string }).id;
  if (addons.length) {
    const { error: aErr } = await ctx.admin
      .from("subscription_addons")
      .insert(addons.map((key) => ({ tenant_id: id, addon_key: key, status: "active", source: "granted" })));
    if (aErr) throw aErr;
  }
  return id;
}

async function makeUser(email: string, tenantId: string, role: string) {
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  ctx.userIds.push(id);
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await ctx.admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

async function customer(tenantId: string, name: string): Promise<string> {
  const { data, error } = await ctx.admin
    .from("customers")
    .insert({ tenant_id: tenantId, name: `${name} ${STAMP}` })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("customer");
  return (data as { id: string }).id;
}

async function cuponIntent(amount: number, opts: { customerId?: string; tenantId?: string; provider?: string } = {}) {
  return ctx.admin
    .from("mp_payment_intents")
    .insert({
      tenant_id: opts.tenantId ?? ctx.tenant,
      amount,
      provider_key: opts.provider ?? "mp_cupon",
      mp_order_id: `ORD-SYNTH-${STAMP}-${Math.random().toString(36).slice(2, 10)}`,
      purpose: "account_collection",
      customer_id: opts.customerId ?? ctx.ana,
      created_by: ctx.ownerId,
    } as never)
    .select("id")
    .single();
}

async function newCupon(amount: number): Promise<string> {
  const { data, error } = await cuponIntent(amount);
  if (error || !data) throw error ?? new Error("intent");
  return (data as { id: string }).id;
}

// Lo que hace applyOrderToIntent después de re-leer la order verificada.
const orderApprove = (intentId: string, paymentId: string) =>
  ctx.admin
    .from("mp_payment_intents")
    .update({ status: "approved", mp_payment_id: paymentId })
    .eq("id", intentId)
    .neq("status", "approved");

type IntentRow = { status: string; account_movement_id: string | null; account_error: string | null };
async function readIntent(id: string): Promise<IntentRow> {
  const { data } = await ctx.admin
    .from("mp_payment_intents")
    .select("status, account_movement_id, account_error")
    .eq("id", id)
    .single();
  return data as unknown as IntentRow;
}

async function balance(customerId: string): Promise<number> {
  const { data } = await rpc(ctx.admin, "account_balance", { p_customer: customerId });
  return Number(data);
}

async function receiptsFor(paymentId: string) {
  const { data } = await ctx.admin
    .from("customer_account_movements")
    .select("id, delta, method, cash_shift_id")
    .eq("tenant_id", ctx.tenant)
    .eq("idempotency_key", `mp_link:${paymentId}`);
  return (data ?? []) as { id: string; delta: number; method: string; cash_shift_id: string | null }[];
}

const synthPayment = (n: number) => `PAY01SYNTH${Date.now()}${n}`;

describe.skipIf(!enabled)("PAY-24 · cupón Rapipago / Pago Fácil por la deuda de cuenta corriente", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.tenant = await makeTenant("Cupon", ["cuenta_corriente", "mercado_pago", "cupones_efectivo"]);
    ctx.noCupon = await makeTenant("Sincupon", ["cuenta_corriente", "mercado_pago"]);

    const owner = await makeUser(`owner-${STAMP}@test.local`, ctx.tenant, "owner");
    const cashier = await makeUser(`cajero-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.ownerId = owner.id;
    ctx.owner = owner.client;
    ctx.cashier = cashier.client;

    ctx.ana = await customer(ctx.tenant, "Ana");
    ctx.noCuponCustomer = await customer(ctx.noCupon, "Beto");

    // Ana debe $1.000.
    const d = await rpc(ctx.owner, "account_adjust", {
      p_customer_id: ctx.ana, p_kind: "adjust_debit", p_amount: 1000, p_reason: "Deuda", p_due_date: "2026-01-10",
    });
    if (d.error) throw new Error(d.error.message);
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    const tenants = [ctx.tenant, ctx.noCupon].filter(Boolean);
    await admin.from("mp_payment_intents").delete().in("tenant_id", tenants);
    await admin.from("subscription_addons").delete().in("tenant_id", tenants);
    await admin.from("tenants").delete().in("id", tenants);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  });

  it("gating server-side: sin cupones_efectivo no hay cupón de cuenta corriente", async () => {
    const noCupon = await cuponIntent(100, { tenantId: ctx.noCupon, customerId: ctx.noCuponCustomer });
    expect(noCupon.error?.message).toMatch(/feature_not_in_plan: cupones_efectivo/);
    // Otro proveedor sigue sin poder ser cuenta corriente.
    const other = await cuponIntent(100, { provider: "modo" });
    expect(other.error?.message).toMatch(/account_link_provider_not_supported/);
    // Un link de Checkout Pro del negocio sin cupones sigue andando (PAY-23).
    const link = await cuponIntent(100, { tenantId: ctx.noCupon, customerId: ctx.noCuponCustomer, provider: "mercadopago" });
    expect(link.error).toBeNull();
  });

  it("5 aprobaciones del mismo pago dejan 1 recibo sin caja, auditado", async () => {
    const id = await newCupon(400);
    const pay = synthPayment(1);
    const before = await balance(ctx.ana);
    await Promise.all([
      ...Array.from({ length: 5 }, () => orderApprove(id, pay)),
      ...Array.from({ length: 3 }, () => rpc(ctx.admin, "_account_link_collect", { p_intent: id })),
    ]);
    const rows = await receiptsFor(pay);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.delta)).toBe(-400);
    expect(rows[0]!.method).toBe("qr");
    expect(rows[0]!.cash_shift_id).toBeNull();
    expect(await balance(ctx.ana)).toBe(before - 400);

    const it = await readIntent(id);
    expect(it.status).toBe("approved");
    expect(it.account_movement_id).toBe(rows[0]!.id);

    const { data: audits } = await ctx.admin
      .from("audit_logs")
      .select("after_data")
      .eq("entity_id", id)
      .eq("action", "account_link_collected");
    expect(audits ?? []).toHaveLength(1);
    expect((audits![0] as { after_data: { provider_key?: string } }).after_data.provider_key).toBe("mp_cupon");
  });

  it("un cupón de cuenta corriente nunca paga una venta", async () => {
    const id = await newCupon(10);
    const sale = await ctx.admin.from("mp_payment_intents").update({ sale_id: crypto.randomUUID() }).eq("id", id);
    expect(sale.error?.message).toMatch(/qr_already_charged/);
  });

  it("vencido + aprobación tardía verificada → imputa una vez", async () => {
    const id = await newCupon(50);
    await ctx.admin.from("mp_payment_intents").update({ status: "expired" }).eq("id", id);
    const before = await balance(ctx.ana);
    const pay = synthPayment(2);
    await Promise.all([orderApprove(id, pay), orderApprove(id, pay)]);
    expect(await receiptsFor(pay)).toHaveLength(1);
    expect(await balance(ctx.ana)).toBe(before - 50);
  });

  it("plan sin cupones al aprobarse: queda el error; con el plan de vuelta el dueño reintenta", async () => {
    const id = await newCupon(30);
    await ctx.admin.from("subscription_addons").delete().eq("tenant_id", ctx.tenant).eq("addon_key", "cupones_efectivo");
    const pay = synthPayment(3);
    await orderApprove(id, pay);
    const failed = await readIntent(id);
    expect(failed.status).toBe("approved");
    expect(failed.account_movement_id).toBeNull();
    expect(failed.account_error).toBe("feature_not_in_plan: cupones_efectivo");
    expect(await receiptsFor(pay)).toHaveLength(0);

    const { error: aErr } = await ctx.admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: "cupones_efectivo", status: "active", source: "granted" });
    expect(aErr).toBeNull();
    const byCashier = await rpc(ctx.cashier, "account_link_retry", { p_intent: id });
    expect(byCashier.error?.message).toMatch(/forbidden/);
    const retry = await rpc(ctx.owner, "account_link_retry", { p_intent: id });
    expect(retry.error).toBeNull();
    expect((retry.data as { ok: boolean }).ok).toBe(true);
    expect(await receiptsFor(pay)).toHaveLength(1);
    const again = await rpc(ctx.owner, "account_link_retry", { p_intent: id });
    expect((again.data as { duplicate?: boolean }).duplicate).toBe(true);
    expect(await receiptsFor(pay)).toHaveLength(1);
  });
});
