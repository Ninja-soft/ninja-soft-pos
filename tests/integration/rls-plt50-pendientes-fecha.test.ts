// @vitest-environment node
// =============================================================================
// PLT-50 (F24 · H161): account_pending_at — comprobantes de cuenta corriente
// con saldo a una fecha de corte (migración 20270207230000).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
//
// Escenario (negocio A, con cuenta corriente):
//   · Cliente X: factura (cargo) de $1000 el 1/10 que vence el 31/10; cobro
//     parcial de $400 el 15/10, imputado recién el 1/12 (la fila de
//     imputación es posterior: cuenta la fecha del cobro). Un cargo anulado
//     el 2/10 que no cuenta nunca.
//   · Cliente Y: anticipo de $300 el 5/10 y cargo de $200 el 25/10 imputado
//     contra el anticipo.
//   · Cliente Z: cargo de $70 a las 23:30 del 20/10 en Argentina (02:30 UTC
//     del 21/10): entra en el corte del 20/10 y no en el del 19/10.
// Negocio B (otro dueño, con cuenta corriente) no ve nada de A. Negocio C sin
// cuenta corriente en el plan → feature_not_in_plan.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `plt50-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; email: string; client: SupabaseClient };
type Pending = {
  as_of: string;
  truncated: boolean;
  totals: { pending: number; debit: number; credit: number; overdue: number; customers: number; documents: number };
  by_customer: { customer_id: string; pending: number; debit: number; credit: number; overdue: number; max_days_overdue: number; documents: number }[];
  rows: { id: string; customer_id: string; kind: string; date: string; due_date: string | null; amount: number; pending: number; days_overdue: number }[];
};
type RpcOut = { data: unknown; error: { message: string; code?: string } | null };

const ctx = {} as {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  tenantC: string;
  storeA: string;
  ownerA: User;
  viewerA: User;
  ownerB: User;
  ownerC: User;
  custX: string;
  custY: string;
  custZ: string;
  chargeZ: string;
  chargeX: string;
  paymentX: string;
  paymentY: string;
  chargeY: string;
  userIds: string[];
};

const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcOut>;

async function pendingAt(c: SupabaseClient, asOf: string, extra: Record<string, unknown> = {}): Promise<Pending> {
  const r = await rpc(c, "account_pending_at", { p_as_of: asOf, ...extra });
  if (r.error) throw new Error(`account_pending_at: ${r.error.message}`);
  return r.data as Pending;
}

function arToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
}

async function makeUser(email: string, tenantId: string, role: string): Promise<User> {
  const { admin } = ctx;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  ctx.userIds.push(id);
  await admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, email, client };
}

async function newTenant(name: string, withAccount: boolean) {
  const { data, error } = await ctx.admin
    .from("tenants")
    .insert({ name, slug: `${name.toLowerCase().replace(/\s+/g, "-")}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("tenant");
  const id = data.id as string;
  if (withAccount) {
    const { error: aErr } = await ctx.admin
      .from("subscription_addons")
      .insert({ tenant_id: id, addon_key: "cuenta_corriente", status: "active", source: "granted" } as never);
    if (aErr) throw aErr;
  }
  return id;
}

async function storeOf(tenantId: string) {
  const { data: existing } = await ctx.admin.from("stores").select("id").eq("tenant_id", tenantId).limit(1);
  if (existing?.[0]) return existing[0].id as string;
  const { data, error } = await ctx.admin
    .from("stores")
    .insert({ tenant_id: tenantId, name: `Local ${STAMP}`, is_default: true })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("store");
  return data.id as string;
}

async function customer(tenantId: string, name: string) {
  const { data, error } = await ctx.admin.from("customers").insert({ tenant_id: tenantId, name } as never).select("id").single();
  if (error || !data) throw error ?? new Error("customer");
  return (data as { id: string }).id;
}

async function movement(row: Record<string, unknown>) {
  const { data, error } = await ctx.admin
    .from("customer_account_movements")
    .insert({ tenant_id: ctx.tenantA, ...row } as never)
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("movement");
  return (data as { id: string }).id;
}

async function allocate(paymentId: string, chargeId: string, amount: number, createdAt: string) {
  const { error } = await ctx.admin
    .from("customer_account_allocations")
    .insert({ tenant_id: ctx.tenantA, payment_id: paymentId, charge_id: chargeId, amount, created_at: createdAt } as never);
  if (error) throw error;
}

const of = (p: Pending, customerId: string) => p.by_customer.find((c) => c.customer_id === customerId);
const rowOf = (p: Pending, id: string) => p.rows.find((r) => r.id === id);

describe.skipIf(!enabled)("PLT-50 · pendientes de cuenta corriente a una fecha de corte", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.tenantA = await newTenant(`P50 A ${STAMP}`, true);
    ctx.tenantB = await newTenant(`P50 B ${STAMP}`, true);
    ctx.tenantC = await newTenant(`P50 C ${STAMP}`, false);
    ctx.storeA = await storeOf(ctx.tenantA);
    ctx.ownerA = await makeUser(`owner-a-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.viewerA = await makeUser(`viewer-a-${STAMP}@test.local`, ctx.tenantA, "viewer");
    ctx.ownerB = await makeUser(`owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.ownerC = await makeUser(`owner-c-${STAMP}@test.local`, ctx.tenantC, "owner");

    ctx.custX = await customer(ctx.tenantA, `X ${STAMP}`);
    ctx.custY = await customer(ctx.tenantA, `Y ${STAMP}`);
    ctx.custZ = await customer(ctx.tenantA, `Z ${STAMP}`);

    // Mediodía en Argentina (15:00 UTC) para no depender de la zona.
    ctx.chargeX = await movement({
      customer_id: ctx.custX, kind: "charge", delta: 1000, due_date: "2026-10-31", created_at: "2026-10-01T15:00:00Z",
    });
    await movement({
      customer_id: ctx.custX, kind: "charge", delta: 50, due_date: "2026-11-01", created_at: "2026-10-02T15:00:00Z",
      voided_at: "2026-10-03T15:00:00Z",
    });
    ctx.paymentX = await movement({
      customer_id: ctx.custX, kind: "payment", delta: -400, method: "cash", created_at: "2026-10-15T15:00:00Z",
    });
    // La fila de imputación es del 1/12: no es la fecha que cuenta.
    await allocate(ctx.paymentX, ctx.chargeX, 400, "2026-12-01T15:00:00Z");

    ctx.paymentY = await movement({
      customer_id: ctx.custY, kind: "payment", delta: -300, method: "cash", created_at: "2026-10-05T15:00:00Z",
    });
    ctx.chargeY = await movement({
      customer_id: ctx.custY, kind: "charge", delta: 200, due_date: "2026-11-24", created_at: "2026-10-25T15:00:00Z",
    });
    await allocate(ctx.paymentY, ctx.chargeY, 200, "2026-10-25T15:00:00Z");

    ctx.chargeZ = await movement({
      customer_id: ctx.custZ, kind: "charge", delta: 70, due_date: "2026-11-19", created_at: "2026-10-21T02:30:00Z",
    });
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB, ctx.tenantC].filter(Boolean)) {
      await admin.from("customer_account_allocations").delete().eq("tenant_id", t);
      await admin.from("customer_account_movements").delete().eq("tenant_id", t);
      await admin.from("customers").delete().eq("tenant_id", t);
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      await admin.from("audit_logs").delete().eq("tenant_id", t);
      await admin.from("tenant_users").delete().eq("tenant_id", t);
      await admin.from("stores").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("al 10/10 la factura del 1/10 debe el saldo completo (el cobro del 15/10 todavía no existe)", async () => {
    const p = await pendingAt(ctx.ownerA.client, "2026-10-10");
    expect(p.as_of).toBe("2026-10-10");
    const x = rowOf(p, ctx.chargeX)!;
    expect(x).toBeTruthy();
    expect(Number(x.pending)).toBe(1000);
    expect(x.date).toBe("2026-10-01");
    expect(x.days_overdue).toBe(0);
    expect(rowOf(p, ctx.paymentX)).toBeUndefined();
    expect(Number(of(p, ctx.custX)!.pending)).toBe(1000);
    // Y: anticipo sin imputar todavía (el cargo es del 25/10).
    expect(Number(of(p, ctx.custY)!.pending)).toBe(-300);
    expect(Number(p.totals.pending)).toBe(700);
  });

  it("al 20/10 da el saldo restante, aunque la imputación se haya cargado el 1/12", async () => {
    const p = await pendingAt(ctx.ownerA.client, "2026-10-20");
    expect(Number(rowOf(p, ctx.chargeX)!.pending)).toBe(600);
    // El cobro quedó entero imputado: no aparece.
    expect(rowOf(p, ctx.paymentX)).toBeUndefined();
    expect(Number(of(p, ctx.custX)!.pending)).toBe(600);
  });

  it("el corte es el fin del día en hora argentina, no en UTC", async () => {
    const d20 = await pendingAt(ctx.ownerA.client, "2026-10-20");
    const z = rowOf(d20, ctx.chargeZ)!;
    expect(Number(z.pending)).toBe(70);
    expect(z.date).toBe("2026-10-20");
    const d19 = await pendingAt(ctx.ownerA.client, "2026-10-19");
    expect(rowOf(d19, ctx.chargeZ)).toBeUndefined();
  });

  it("días de mora a la fecha de corte y anticipo con remanente", async () => {
    const p = await pendingAt(ctx.ownerA.client, "2026-11-10");
    const x = rowOf(p, ctx.chargeX)!;
    expect(Number(x.pending)).toBe(600);
    expect(x.days_overdue).toBe(10);
    expect(Number(of(p, ctx.custX)!.overdue)).toBe(600);
    expect(of(p, ctx.custX)!.max_days_overdue).toBe(10);
    // Y: cargo cancelado por el anticipo (no aparece) y $100 a favor.
    expect(rowOf(p, ctx.chargeY)).toBeUndefined();
    expect(Number(rowOf(p, ctx.paymentY)!.pending)).toBe(-100);
    expect(Number(of(p, ctx.custY)!.credit)).toBe(-100);
  });

  it("a hoy el total coincide con la suma de los saldos de los clientes (sin anulados)", async () => {
    const p = await pendingAt(ctx.ownerA.client, arToday());
    const { data, error } = await ctx.admin
      .from("customer_account_movements")
      .select("customer_id, delta")
      .eq("tenant_id", ctx.tenantA)
      .is("voided_at", null);
    if (error) throw error;
    const byCustomer = new Map<string, number>();
    for (const m of (data ?? []) as { customer_id: string; delta: number }[]) {
      byCustomer.set(m.customer_id, (byCustomer.get(m.customer_id) ?? 0) + Number(m.delta));
    }
    const sum = [...byCustomer.values()].reduce((a, b) => a + b, 0);
    expect(Number(p.totals.pending)).toBeCloseTo(sum, 2);
    expect(Number(p.totals.pending)).toBe(570);
    for (const c of p.by_customer) expect(Number(c.pending)).toBeCloseTo(byCustomer.get(c.customer_id)!, 2);
  });

  it("filtro por cliente", async () => {
    const p = await pendingAt(ctx.ownerA.client, "2026-10-20", { p_customer: ctx.custX });
    expect(p.by_customer.map((c) => c.customer_id)).toEqual([ctx.custX]);
    expect(p.rows.every((r) => r.customer_id === ctx.custX)).toBe(true);
  });

  it("sólo lectura con reports.view: el viewer lo ve", async () => {
    const p = await pendingAt(ctx.viewerA.client, "2026-10-20");
    expect(Number(of(p, ctx.custX)!.pending)).toBe(600);
  });

  it("fecha futura → invalid_date", async () => {
    const r = await rpc(ctx.ownerA.client, "account_pending_at", { p_as_of: "2100-01-01" });
    expect(r.error?.message).toMatch(/invalid_date/);
  });

  it("aislamiento: B no ve nada de A, ni pidiendo un cliente de A", async () => {
    const p = await pendingAt(ctx.ownerB.client, "2026-11-10");
    expect(p.rows).toEqual([]);
    expect(p.by_customer).toEqual([]);
    expect(Number(p.totals.pending)).toBe(0);
    const q = await pendingAt(ctx.ownerB.client, "2026-11-10", { p_customer: ctx.custX });
    expect(q.rows).toEqual([]);
  });

  it("aislamiento: B con un local de A → forbidden", async () => {
    const r = await rpc(ctx.ownerB.client, "account_pending_at", { p_as_of: "2026-11-10", p_store: ctx.storeA });
    expect(r.error?.message).toMatch(/forbidden/);
    expect(r.data ?? null).toBeNull();
  });

  it("con el local propio: forma normal (lo que no tiene sucursal queda afuera)", async () => {
    const p = await pendingAt(ctx.ownerA.client, "2026-11-10", { p_store: ctx.storeA });
    expect(Array.isArray(p.rows)).toBe(true);
    expect(p.rows.some((r) => r.id === ctx.chargeX)).toBe(false);
  });

  it("sin cuenta corriente en el plan → feature_not_in_plan", async () => {
    const r = await rpc(ctx.ownerC.client, "account_pending_at", { p_as_of: "2026-11-10" });
    expect(r.error?.message).toMatch(/feature_not_in_plan/);
  });

  it("anon no puede ejecutarla", async () => {
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const r = await rpc(anon, "account_pending_at", { p_as_of: "2026-11-10" });
    expect(r.error).not.toBeNull();
    expect(r.data ?? null).toBeNull();
  });
});
