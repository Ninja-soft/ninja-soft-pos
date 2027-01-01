// @vitest-environment node
// =============================================================================
// PAY-23 (ADR-297) · Cobro de cuenta corriente por link de Mercado Pago.
// Migración 20270212130000_pay23_link_cuenta_corriente.
//
//   · El alta del intent de cuenta corriente exige cuenta_corriente +
//     mercado_pago y un cliente del negocio (trigger, server-side).
//   · Al pasar a 'approved' (lo que hace mp_webhook tras re-consultar el pago)
//     se registra UN recibo por pago de MP aunque lleguen 5 aprobaciones en
//     paralelo, con imputación FIFO y auditoría.
//   · Anulado o vencido (PAY-26) + aprobación verificada tardía → igual imputa.
//   · Sin usuario que lo generó → queda el error y el dueño reintenta.
//   · Nunca paga una venta (sale_id) y el propósito / cliente no cambian.
//   · RLS: otro negocio no lo ve ni lo reintenta; el cajero no anula.
//
// Pagos de Mercado Pago SINTÉTICOS (ids inventados): no llama a MP.
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `pay23-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  other: string;
  noPlan: string;
  userIds: string[];
  ownerId: string;
  owner: SupabaseClient;
  cashier: SupabaseClient;
  stranger: SupabaseClient;
  ana: string;
  otherCustomer: string;
  noPlanCustomer: string;
  debitOld: string;
  debitNew: string;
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

async function accountIntent(amount: number, opts: { createdBy?: string | null; customerId?: string; tenantId?: string } = {}) {
  return ctx.admin
    .from("mp_payment_intents")
    .insert({
      tenant_id: opts.tenantId ?? ctx.tenant,
      amount,
      provider_key: "mercadopago",
      purpose: "account_collection",
      customer_id: opts.customerId ?? ctx.ana,
      created_by: opts.createdBy === undefined ? ctx.ownerId : opts.createdBy,
    } as never)
    .select("id")
    .single();
}

async function newIntent(amount: number, createdBy?: string | null): Promise<string> {
  const { data, error } = await accountIntent(amount, { createdBy });
  if (error || !data) throw error ?? new Error("intent");
  return (data as { id: string }).id;
}

// Lo que hace mp_webhook después de verificar el pago con el token del negocio.
const webhookApprove = (intentId: string, paymentId: string) =>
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

describe.skipIf(!enabled)("PAY-23 · cobro de cuenta corriente por link de Mercado Pago", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.tenant = await makeTenant("Link", ["cuenta_corriente", "mercado_pago"]);
    ctx.other = await makeTenant("Otro", ["cuenta_corriente", "mercado_pago"]);
    ctx.noPlan = await makeTenant("Sinplan", []);

    const owner = await makeUser(`owner-${STAMP}@test.local`, ctx.tenant, "owner");
    const cashier = await makeUser(`cajero-${STAMP}@test.local`, ctx.tenant, "cashier");
    const stranger = await makeUser(`otro-${STAMP}@test.local`, ctx.other, "owner");
    ctx.ownerId = owner.id;
    ctx.owner = owner.client;
    ctx.cashier = cashier.client;
    ctx.stranger = stranger.client;

    ctx.ana = await customer(ctx.tenant, "Ana");
    ctx.otherCustomer = await customer(ctx.other, "Beto");
    ctx.noPlanCustomer = await customer(ctx.noPlan, "Ceci");

    // Ana debe $1.000: $600 vencidos en enero y $400 en marzo.
    const d1 = await rpc(ctx.owner, "account_adjust", {
      p_customer_id: ctx.ana, p_kind: "adjust_debit", p_amount: 600, p_reason: "Deuda vieja", p_due_date: "2026-01-10",
    });
    if (d1.error) throw new Error(d1.error.message);
    const d2 = await rpc(ctx.owner, "account_adjust", {
      p_customer_id: ctx.ana, p_kind: "adjust_debit", p_amount: 400, p_reason: "Deuda nueva", p_due_date: "2026-03-10",
    });
    if (d2.error) throw new Error(d2.error.message);
    const { data: debits } = await rpc(ctx.admin, "account_open_debits", { p_tenant: ctx.tenant, p_customer: ctx.ana });
    const list = (debits ?? []) as { id: string; due_date: string }[];
    ctx.debitOld = list.find((d) => d.due_date === "2026-01-10")!.id;
    ctx.debitNew = list.find((d) => d.due_date === "2026-03-10")!.id;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    const tenants = [ctx.tenant, ctx.other, ctx.noPlan].filter(Boolean);
    await admin.from("mp_payment_intents").delete().in("tenant_id", tenants);
    await admin.from("subscription_addons").delete().in("tenant_id", tenants);
    await admin.from("tenants").delete().in("id", tenants);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  });

  it("el dueño no escribe intents por el Data API", async () => {
    const { error } = await ctx.owner
      .from("mp_payment_intents")
      .insert({ tenant_id: ctx.tenant, amount: 10, purpose: "account_collection", customer_id: ctx.ana } as never);
    expect(error).not.toBeNull();
  });

  it("gating server-side: sin cuenta_corriente / con cliente ajeno no hay link", async () => {
    const noPlan = await accountIntent(100, { tenantId: ctx.noPlan, customerId: ctx.noPlanCustomer, createdBy: null });
    expect(noPlan.error?.message).toMatch(/feature_not_in_plan: (cuenta_corriente|mercado_pago)/);
    const foreign = await accountIntent(100, { customerId: ctx.otherCustomer });
    expect(foreign.error?.message).toMatch(/customer_not_found/);
    const noCustomer = await ctx.admin
      .from("mp_payment_intents")
      .insert({ tenant_id: ctx.tenant, amount: 10, provider_key: "mercadopago", purpose: "account_collection" } as never);
    expect(noCustomer.error?.message).toMatch(/customer_not_found/);
    const otherProvider = await ctx.admin
      .from("mp_payment_intents")
      .insert({ tenant_id: ctx.tenant, amount: 10, provider_key: "modo", purpose: "account_collection", customer_id: ctx.ana } as never);
    expect(otherProvider.error?.message).toMatch(/account_link_provider_not_supported/);
  });

  it("5 aprobaciones del mismo pago dejan 1 recibo, imputado FIFO y auditado", async () => {
    const id = await newIntent(700);
    const pay = `9${Date.now()}1`;
    await Promise.all([
      ...Array.from({ length: 5 }, () => webhookApprove(id, pay)),
      ...Array.from({ length: 5 }, () => rpc(ctx.admin, "_account_link_collect", { p_intent: id })),
    ]);
    await Promise.all(Array.from({ length: 5 }, () => webhookApprove(id, pay)));

    const rows = await receiptsFor(pay);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.delta)).toBe(-700);
    expect(rows[0]!.method).toBe("qr");
    expect(rows[0]!.cash_shift_id).toBeNull(); // el dinero está en MP, no en el cajón

    const it = await readIntent(id);
    expect(it.status).toBe("approved");
    expect(it.account_movement_id).toBe(rows[0]!.id);
    expect(it.account_error).toBeNull();

    // FIFO: la deuda de enero queda saldada y la de marzo baja a $300.
    expect(await balance(ctx.ana)).toBe(300);
    const { data: open } = await rpc(ctx.admin, "account_open_debits", { p_tenant: ctx.tenant, p_customer: ctx.ana });
    const byId = new Map(((open ?? []) as { id: string; open_amount: number }[]).map((d) => [d.id, Number(d.open_amount)]));
    expect(byId.has(ctx.debitOld)).toBe(false);
    expect(byId.get(ctx.debitNew)).toBe(300);

    const { data: audits } = await ctx.admin
      .from("audit_logs")
      .select("id")
      .eq("entity_id", id)
      .eq("action", "account_link_collected");
    expect(audits ?? []).toHaveLength(1);

    // Volver a pedir el registro es idempotente.
    const again = await rpc(ctx.admin, "_account_link_collect", { p_intent: id });
    expect((again.data as { duplicate?: boolean }).duplicate).toBe(true);
  });

  it("un link de cuenta corriente nunca paga una venta y no cambia de cliente", async () => {
    const id = await newIntent(10);
    const sale = await ctx.admin.from("mp_payment_intents").update({ sale_id: crypto.randomUUID() }).eq("id", id);
    expect(sale.error?.message).toMatch(/qr_already_charged/);
    const move = await ctx.admin.from("mp_payment_intents").update({ customer_id: ctx.otherCustomer } as never).eq("id", id);
    expect(move.error?.message).toMatch(/account_link_immutable/);
    const purpose = await ctx.admin.from("mp_payment_intents").update({ purpose: "sale" } as never).eq("id", id);
    expect(purpose.error?.message).toMatch(/account_link_immutable/);
  });

  it("anular: sólo dueño o encargado; un pago verificado después igual imputa", async () => {
    const id = await newIntent(100);
    const byCashier = await rpc(ctx.cashier, "account_link_cancel", { p_intent: id });
    expect(byCashier.error?.message).toMatch(/forbidden/);
    const byStranger = await rpc(ctx.stranger, "account_link_cancel", { p_intent: id });
    expect(byStranger.error?.message).toMatch(/intent_not_cancellable/);

    const ok = await rpc(ctx.owner, "account_link_cancel", { p_intent: id });
    expect(ok.error).toBeNull();
    expect((await readIntent(id)).status).toBe("cancelled");
    const twice = await rpc(ctx.owner, "account_link_cancel", { p_intent: id });
    expect(twice.error?.message).toMatch(/intent_not_cancellable/);

    const before = await balance(ctx.ana);
    const pay = `8${Date.now()}2`;
    await webhookApprove(id, pay);
    expect(await receiptsFor(pay)).toHaveLength(1);
    expect(await balance(ctx.ana)).toBe(before - 100);
  });

  it("vencido por el barrido (PAY-26) + aprobación tardía → imputa una vez", async () => {
    const id = await newIntent(50);
    await ctx.admin.from("mp_payment_intents").update({ status: "expired" }).eq("id", id);
    const before = await balance(ctx.ana);
    const pay = `7${Date.now()}3`;
    await Promise.all([webhookApprove(id, pay), webhookApprove(id, pay)]);
    expect(await receiptsFor(pay)).toHaveLength(1);
    expect(await balance(ctx.ana)).toBe(before - 50);
  });

  it("sin usuario que lo generó: el pago queda aprobado con error y el dueño reintenta", async () => {
    const id = await newIntent(20, null);
    const pay = `6${Date.now()}4`;
    await webhookApprove(id, pay);
    const failed = await readIntent(id);
    expect(failed.status).toBe("approved");
    expect(failed.account_movement_id).toBeNull();
    expect(failed.account_error).toBe("no_actor");
    expect(await receiptsFor(pay)).toHaveLength(0);

    const byCashier = await rpc(ctx.cashier, "account_link_retry", { p_intent: id });
    expect(byCashier.error?.message).toMatch(/forbidden/);
    const byStranger = await rpc(ctx.stranger, "account_link_retry", { p_intent: id });
    expect(byStranger.error?.message).toMatch(/intent_not_found/);

    const retry = await rpc(ctx.owner, "account_link_retry", { p_intent: id });
    expect(retry.error).toBeNull();
    expect((retry.data as { ok: boolean }).ok).toBe(true);
    expect(await receiptsFor(pay)).toHaveLength(1);
    expect((await readIntent(id)).account_error).toBeNull();
  });

  it("RLS: el negocio ve sus links; otro negocio no", async () => {
    const mine = await ctx.owner.from("mp_payment_intents").select("id").eq("purpose" as never, "account_collection" as never);
    expect((mine.data ?? []).length).toBeGreaterThan(0);
    const theirs = await ctx.stranger.from("mp_payment_intents").select("id").eq("tenant_id", ctx.tenant);
    expect(theirs.data ?? []).toHaveLength(0);
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const collect = await rpc(anon, "_account_link_collect", { p_intent: crypto.randomUUID() });
    expect(collect.error).not.toBeNull();
    const asOwner = await rpc(ctx.owner, "_account_link_collect", { p_intent: crypto.randomUUID() });
    expect(asOwner.error).not.toBeNull();
  });

  it("los guardarraíles de RLS siguen en cero", async () => {
    for (const fn of ["rls_internal_scope_leaks", "rls_bare_current_tenant_policies", "rls_policies_without_initplan"]) {
      const { data, error } = await ctx.admin.rpc(fn as never);
      expect(error, fn).toBeNull();
      expect(data, fn).toEqual([]);
    }
  });
});
