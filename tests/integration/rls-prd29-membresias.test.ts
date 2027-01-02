// @vitest-environment node
// =============================================================================
// PRD-29 (ADR-339) · Membresías prepagas sobre los packs de sesiones, contra la
// base (migración 20270220110000_prd29_membresias.sql), por create_sale:
//   · sin la feature no se crea el pack con período ni se vende; el pack
//     clásico sigue igual (compatibilidad);
//   · vender la mensual da saldo hasta el fin del período (medianoche de
//     Argentina, un mes después del día local de la venta);
//   · renovar extiende un período desde el fin del pagado; la sesión del
//     período siguiente no se consume antes de tiempo;
//   · límite por período exacto; la ilimitada no se agota;
//   · dos ventas simultáneas de la misma membresía dejan UNA con 2 períodos;
//   · pausar bloquea el consumo, reanudar corre el fin los días pausada;
//   · el vencimiento diario vence, audita, avisa una vez y es idempotente;
//   · cajero sí, solo lectura no; otro negocio no la ve; el cliente no toca
//     el vencimiento de un crédito de membresía por el Data API.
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

const STAMP = `prd29-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const TZ = "America/Argentina/Buenos_Aires";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  cashier: User;
  viewer: User;
  ownerB: User;
  userIds: string[];
  shift: string;
  ana: string;
  beto: string;
  caro: string;
  monthly: string;
  weekly: string;
  classic: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

type Membership = {
  id: string;
  status: string;
  periods_count: number;
  pause_days: number;
  current_period_end: string;
  paused_at: string | null;
  anchor_date: string;
};
type Credit = {
  id: string;
  membership_id: string | null;
  sessions_total: number;
  sessions_used: number;
  unlimited: boolean;
  valid_from: string | null;
  expires_at: string | null;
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

async function addCustomer(name: string): Promise<string> {
  const { data, error } = await ctx.admin
    .from("customers")
    .insert({ tenant_id: ctx.tenant, name: `${name} ${STAMP}` } as never)
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("customer");
  return (data as { id: string }).id;
}

async function grantFeature(tenant: string) {
  const { error } = await ctx.admin
    .from("subscription_addons")
    .insert({ tenant_id: tenant, addon_key: "membresias", status: "active", source: "granted" } as never);
  if (error) throw error;
}

/** Vende el pack (ítem libre por su precio + extra kind='pack'). */
const sellPack = (customer: string, packId: string, price: number, c: SupabaseClient = ctx.cashier.client) =>
  rpc(c, "create_sale", {
    p_items: [{ name: "Membresía", quantity: 1, unit_price: price, discount: 0 }],
    p_payments: [{ method: "cash", amount: price }],
    p_customer_id: customer,
    p_extras: [{ kind: "pack", id: packId }],
    p_cash_shift_id: ctx.shift,
  });

/** Consume una sesión del crédito (línea cubierta en 0 + extra kind='pack_session'). */
const useSession = (customer: string, creditId: string) =>
  rpc(ctx.cashier.client, "create_sale", {
    p_items: [{ name: "Sesión", quantity: 1, unit_price: 0, discount: 0 }],
    p_payments: [],
    p_customer_id: customer,
    p_extras: [{ kind: "pack_session", id: creditId }],
    p_cash_shift_id: ctx.shift,
  });

async function memberships(customer: string): Promise<Membership[]> {
  const { data, error } = await ctx.admin
    .from("customer_memberships")
    .select("id, status, periods_count, pause_days, current_period_end, paused_at, anchor_date")
    .eq("customer_id", customer)
    .order("created_at");
  if (error) throw new Error(error.message);
  return (data ?? []) as Membership[];
}

async function credits(customer: string): Promise<Credit[]> {
  const { data, error } = await ctx.admin
    .from("customer_pack_credits")
    .select("id, membership_id, sessions_total, sessions_used, unlimited, valid_from, expires_at")
    .eq("customer_id", customer)
    .order("created_at");
  if (error) throw new Error(error.message);
  return (data ?? []) as Credit[];
}

/** Día local de Argentina (YYYY-MM-DD). */
const localDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);

/** Medianoche de Argentina (UTC-3, sin horario de verano) de day + n meses (como Postgres: 31/1 + 1 mes = 28/2). */
function monthEnd(day: string, months: number): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(d, last), 3, 0, 0);
}

describe.skipIf(!enabled)("PRD-29 · membresías prepagas", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const t = await admin
      .from("tenants")
      .insert([
        { name: `PRD29 ${STAMP}`, slug: `m-${STAMP}`, status: "active" },
        { name: `PRD29 B ${STAMP}`, slug: `mb-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (t.error || !t.data) throw t.error ?? new Error("tenants");
    const rows = t.data as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `m-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `mb-${STAMP}`)!.id;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.viewer = await makeUser(admin, `ver-${STAMP}@test.local`, ctx.tenant, "viewer");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.viewer.id, ctx.ownerB.id);

    const st = await ctx.owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    const reg = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: (st.data as unknown as { id: string }).id, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
    const sh = await rpc(ctx.cashier.client, "open_cash_shift", {
      p_register_id: (reg.data as unknown as { id: string }).id,
      p_opening_amount: 0,
    });
    if (sh.error) throw new Error(sh.error.message);
    ctx.shift = sh.data as string;

    const classic = await admin
      .from("service_packs")
      .insert({ tenant_id: ctx.tenant, name: `Clásico ${STAMP}`, sessions: 4, price: 400, validity_days: 30 } as never)
      .select("id")
      .single();
    if (classic.error || !classic.data) throw classic.error ?? new Error("pack");
    ctx.classic = (classic.data as { id: string }).id;

    ctx.ana = await addCustomer("Ana");
    ctx.beto = await addCustomer("Beto");
    ctx.caro = await addCustomer("Caro");
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("subscription_addons").delete().in("tenant_id", [ctx.tenant, ctx.tenantB]);
    await admin.from("notifications").delete().in("target_tenant_id", [ctx.tenant, ctx.tenantB]);
    await admin.from("tenants").delete().in("id", [ctx.tenant, ctx.tenantB]);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("feature OPTIONAL del grupo ventas; Pro sí, Start no", async () => {
    const { data } = await ctx.admin.from("features").select("grupo, is_basic").eq("key", "membresias").single();
    expect(data).toMatchObject({ grupo: "ventas", is_basic: false });
    const { data: plans } = await ctx.admin.from("plans").select("key, limits").is("tenant_id", null).in("key", ["start", "pro"]);
    const mod = (k: string) =>
      ((plans ?? []) as { key: string; limits: { modules?: Record<string, boolean> } }[]).find((p) => p.key === k)?.limits
        .modules?.membresias;
    if (plans?.length) {
      expect(mod("start")).toBe(false);
      expect(mod("pro")).toBe(true);
    }
  });

  it("sin la feature: no se crea el pack con período; el pack clásico se vende como siempre", async () => {
    const bad = await ctx.owner.client
      .from("service_packs")
      .insert({ name: `Mensual ${STAMP}`, sessions: 1, price: 1000, period: "month", sessions_per_period: 2 } as never);
    expect(bad.error?.message).toMatch(/feature_not_in_plan: membresias/);

    const ok = await sellPack(ctx.caro, ctx.classic, 400);
    expect(ok.error).toBeNull();
    const [c] = await credits(ctx.caro);
    expect(c).toMatchObject({ membership_id: null, sessions_total: 4, sessions_used: 0, unlimited: false, valid_from: null });
    expect(await memberships(ctx.caro)).toEqual([]);
  });

  it("con la feature: la mensual da saldo hasta el fin del período (medianoche de Argentina)", async () => {
    await grantFeature(ctx.tenant);
    const bad = await ctx.owner.client
      .from("service_packs")
      .insert({ name: `X ${STAMP}`, sessions: 1, price: 1, period: "month", validity_days: 30 } as never);
    expect(bad.error?.message).toMatch(/service_packs_membership_shape_check/);

    const packs = await ctx.owner.client
      .from("service_packs")
      .insert([
        { name: `Mensual ${STAMP}`, sessions: 1, price: 1000, period: "month", sessions_per_period: 2, renewable: true },
        { name: `Libre ${STAMP}`, sessions: 1, price: 300, period: "week", sessions_per_period: null, renewable: true },
      ] as never)
      .select("id, name");
    if (packs.error || !packs.data) throw packs.error ?? new Error("packs");
    const list = packs.data as unknown as { id: string; name: string }[];
    ctx.monthly = list.find((p) => p.name.startsWith("Mensual"))!.id;
    ctx.weekly = list.find((p) => p.name.startsWith("Libre"))!.id;

    const before = new Date();
    const r = await sellPack(ctx.ana, ctx.monthly, 1000);
    expect(r.error).toBeNull();
    const [m] = await memberships(ctx.ana);
    expect(m).toMatchObject({ status: "active", periods_count: 1, pause_days: 0 });
    const end = monthEnd(localDay(before), 1);
    expect(new Date(m!.current_period_end).getTime()).toBe(end);

    const [c] = await credits(ctx.ana);
    expect(c).toMatchObject({ membership_id: m!.id, sessions_total: 2, sessions_used: 0, unlimited: false });
    expect(new Date(c!.expires_at!).getTime()).toBe(end);
    expect(new Date(c!.valid_from!).getTime()).toBeLessThanOrEqual(Date.now() + 5_000);

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("entity_id", m!.id)
      .eq("action", "membership_started");
    expect(audit).toHaveLength(1);
  });

  it("renovar extiende un período desde el fin del pagado; el período siguiente no se consume antes", async () => {
    const [m0] = await memberships(ctx.ana);
    const r = await sellPack(ctx.ana, ctx.monthly, 1000);
    expect(r.error).toBeNull();
    const [m] = await memberships(ctx.ana);
    expect(m).toMatchObject({ id: m0!.id, periods_count: 2 });
    // Fin = ancla (día local de la primera venta) + 2 meses, sin deriva.
    expect(new Date(m!.current_period_end).getTime()).toBe(monthEnd(m!.anchor_date, 2));

    const cs = await credits(ctx.ana);
    expect(cs).toHaveLength(2);
    expect(new Date(cs[1]!.valid_from!).getTime()).toBe(new Date(m0!.current_period_end).getTime());
    expect(new Date(cs[1]!.expires_at!).getTime()).toBe(new Date(m!.current_period_end).getTime());

    const early = await useSession(ctx.ana, cs[1]!.id);
    expect(early.error?.message).toMatch(/membership_period_not_started/);

    // customer_pack_credits(p_only_available) no la ofrece todavía.
    const avail = await rpc(ctx.cashier.client, "customer_pack_credits", { p_customer_id: ctx.ana, p_only_available: true });
    expect(avail.error).toBeNull();
    expect((avail.data as { id: string }[]).map((x) => x.id)).toEqual([cs[0]!.id]);
  });

  it("límite por período exacto: 2 sesiones y la tercera no", async () => {
    const [c] = await credits(ctx.ana);
    expect((await useSession(ctx.ana, c!.id)).error).toBeNull();
    expect((await useSession(ctx.ana, c!.id)).error).toBeNull();
    const third = await useSession(ctx.ana, c!.id);
    expect(third.error?.message).toMatch(/pack_no_sessions_left/);
    const [after] = await credits(ctx.ana);
    expect(after).toMatchObject({ sessions_used: 2, sessions_total: 2 });
  });

  it("no renovable: no se vende de nuevo mientras está vigente", async () => {
    const upd = await ctx.owner.client.from("service_packs").update({ renewable: false } as never).eq("id", ctx.monthly);
    expect(upd.error).toBeNull();
    const r = await sellPack(ctx.ana, ctx.monthly, 1000);
    expect(r.error?.message).toMatch(/membership_not_renewable/);
    expect(await credits(ctx.ana)).toHaveLength(2);
    await ctx.owner.client.from("service_packs").update({ renewable: true } as never).eq("id", ctx.monthly);
  });

  it("dos ventas simultáneas de la misma membresía: una sola membresía con 2 períodos", async () => {
    const [a, b] = await Promise.all([sellPack(ctx.beto, ctx.monthly, 1000), sellPack(ctx.beto, ctx.monthly, 1000)]);
    expect(a.error).toBeNull();
    expect(b.error).toBeNull();
    const ms = await memberships(ctx.beto);
    expect(ms).toHaveLength(1);
    expect(ms[0]!.periods_count).toBe(2);
    const cs = await credits(ctx.beto);
    expect(cs).toHaveLength(2);
    expect(new Set(cs.map((c) => c.expires_at)).size).toBe(2);
  });

  it("ilimitada: se consume sin agotarse", async () => {
    expect((await sellPack(ctx.caro, ctx.weekly, 300)).error).toBeNull();
    const c = (await credits(ctx.caro)).find((x) => x.unlimited)!;
    expect(c).toBeTruthy();
    for (let i = 0; i < 4; i++) expect((await useSession(ctx.caro, c.id)).error).toBeNull();
    const after = (await credits(ctx.caro)).find((x) => x.id === c.id)!;
    expect(after.sessions_used).toBe(4);
    expect(after.sessions_total).toBe(5);
  });

  it("el cliente no toca el vencimiento de un crédito de membresía por el Data API", async () => {
    const c = (await credits(ctx.caro)).find((x) => x.unlimited)!;
    const r = await ctx.owner.client
      .from("customer_pack_credits")
      .update({ expires_at: new Date(Date.now() + 365 * 86_400_000).toISOString() } as never)
      .eq("id", c.id);
    expect(r.error?.message).toMatch(/membership_credit_locked/);
  });

  it("pausar: solo lectura no puede; cajero sí; bloquea el consumo; reanudar corre el fin los días pausada", async () => {
    const [m] = (await memberships(ctx.caro)).filter((x) => x.status === "active");
    const c = (await credits(ctx.caro)).find((x) => x.unlimited)!;

    const ro = await rpc(ctx.viewer.client, "membership_set_status", { p_membership_id: m!.id, p_action: "pause" });
    expect(ro.error?.message).toMatch(/forbidden/);

    const p = await rpc(ctx.cashier.client, "membership_set_status", { p_membership_id: m!.id, p_action: "pause", p_reason: "viaje" });
    expect(p.error).toBeNull();
    expect(p.data).toMatchObject({ changed: true });
    const again = await rpc(ctx.cashier.client, "membership_set_status", { p_membership_id: m!.id, p_action: "pause" });
    expect(again.data).toMatchObject({ changed: false });

    const blocked = await useSession(ctx.caro, c.id);
    expect(blocked.error?.message).toMatch(/membership_not_active/);

    // Simula 3 días pausada.
    const pausedAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const sim = await ctx.admin.from("customer_memberships").update({ paused_at: pausedAt } as never).eq("id", m!.id);
    expect(sim.error).toBeNull();
    // El período en curso empezó antes de la pausa (service_role puede; el cliente no).
    const vf = await ctx.admin
      .from("customer_pack_credits")
      .update({ valid_from: new Date(Date.now() - 4 * 86_400_000).toISOString() } as never)
      .eq("id", c.id);
    expect(vf.error).toBeNull();
    const before = (await memberships(ctx.caro)).find((x) => x.id === m!.id)!;

    const res = await rpc(ctx.cashier.client, "membership_set_status", { p_membership_id: m!.id, p_action: "resume" });
    expect(res.error).toBeNull();
    expect(res.data).toMatchObject({ changed: true, shifted_days: 3 });
    const after = (await memberships(ctx.caro)).find((x) => x.id === m!.id)!;
    expect(after).toMatchObject({ status: "active", pause_days: 3, paused_at: null });
    expect(new Date(after.current_period_end).getTime() - new Date(before.current_period_end).getTime()).toBe(3 * 86_400_000);
    const cAfter = (await credits(ctx.caro)).find((x) => x.id === c.id)!;
    expect(new Date(cAfter.expires_at!).getTime()).toBe(new Date(after.current_period_end).getTime());
    expect((await useSession(ctx.caro, c.id)).error).toBeNull();

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("entity_id", m!.id)
      .in("action", ["membership_paused", "membership_resumed"]);
    expect(audit).toHaveLength(2);
  });

  it("vencimiento diario: vence, audita y avisa una vez; correrlo de nuevo no hace nada", async () => {
    const [m] = await memberships(ctx.beto);
    const past = new Date(Date.now() - 60_000).toISOString();
    await ctx.admin.from("customer_memberships").update({ current_period_end: past } as never).eq("id", m!.id);

    const t1 = await rpc(ctx.admin, "memberships_expire_tick", { p_limit: 5000 });
    expect(t1.error).toBeNull();
    expect((t1.data as { expired: number }).expired).toBeGreaterThanOrEqual(1);
    const t2 = await rpc(ctx.admin, "memberships_expire_tick", { p_limit: 5000 });
    expect(t2.error).toBeNull();

    const [after] = await memberships(ctx.beto);
    expect(after!.status).toBe("expired");
    const { data: notif } = await ctx.admin
      .from("notifications")
      .select("target_role, title")
      .eq("target_tenant_id", ctx.tenant)
      .eq("type", "alertas");
    expect((notif ?? []).map((n: { target_role: string }) => n.target_role).sort()).toEqual(["manager", "owner"]);
    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("entity_id", m!.id)
      .eq("action", "membership_expired");
    expect(audit).toHaveLength(1);

    // Vencida: no se consume y una venta nueva abre otra membresía.
    const r = await sellPack(ctx.beto, ctx.monthly, 1000);
    expect(r.error).toBeNull();
    const ms = await memberships(ctx.beto);
    expect(ms.map((x) => x.status)).toEqual(["expired", "active"]);
  });

  it("RLS: otro negocio no ve las membresías; el cajero sí; el cliente no escribe la tabla", async () => {
    const other = await ctx.ownerB.client.from("customer_memberships").select("id").eq("customer_id", ctx.ana);
    expect(other.data ?? []).toEqual([]);
    const mine = await ctx.cashier.client.from("customer_memberships").select("id").eq("customer_id", ctx.ana);
    expect(mine.error).toBeNull();
    expect(mine.data).toHaveLength(1);
    const w = await ctx.owner.client
      .from("customer_memberships")
      .update({ status: "active" } as never)
      .eq("customer_id", ctx.beto);
    expect(w.error).not.toBeNull();
  });
});
