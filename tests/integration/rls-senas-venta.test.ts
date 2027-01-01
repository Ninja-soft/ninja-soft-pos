// @vitest-environment node
// =============================================================================
// PRD-12 (ADR-299) · Seña de venta: reservar stock con seña, contra la base
// (migración 20270212150000_prd12_sena.sql):
//   · reservar 2 unidades con una seña de $3.000 deja la reserva activa, el
//     movimiento de caja y la auditoría; el stock se reserva (no se descuenta)
//     una sola vez aunque la reserva tenga varias señas;
//   · idempotencia por clave del cliente (también en paralelo);
//   · concurrencia por la última unidad: una sola reserva con seña pasa;
//   · cancelar o vencer la reserva libera el stock y la seña queda `held`;
//     el dueño o el encargado la devuelven (con motivo, sale de la caja) o la
//     dan por perdida;
//   · permisos: el cajero cobra la seña pero no la devuelve; solo lectura no
//     escribe; el otro negocio no ve ni toca nada; sin la feature se rechaza.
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

const STAMP = `prd12-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  manager: User;
  cashier: User;
  viewer: User;
  ownerB: User;
  userIds: string[];
  store: string;
  cashierShift: string;
  ownerShift: string;
  heladera: string;
  ultima: string;
  ana: { reservation: string; deposit: string };
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

type Deposit = { id: string; reservation_id: string; amount: number; method: string; status: string; cash_shift_id: string; expires_at: string; replayed: boolean };
type Reserved = { reservation_id: string; number: number; pickup_code: string | null; expires_at: string; deposit: Deposit; replayed: boolean };
type DepositRow = { id: string; status: string; amount: number; refunded_amount: number; forfeited_amount: number; refund_reason: string | null; forfeit_reason: string | null };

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

async function setAddon(key: string, on: boolean) {
  if (on) {
    const { error } = await ctx.admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: key, status: "active", source: "granted" } as never);
    if (error) throw error;
  } else {
    const { error } = await ctx.admin.from("subscription_addons").delete().eq("tenant_id", ctx.tenant).eq("addon_key", key);
    if (error) throw error;
  }
}

async function openShift(u: User, registerName: string): Promise<string> {
  const reg = await ctx.owner.client
    .from("cash_registers")
    .insert({ store_id: ctx.store, name: registerName } as never)
    .select("id")
    .single();
  if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
  const sh = await rpc(u.client, "open_cash_shift", { p_register_id: (reg.data as { id: string }).id, p_opening_amount: 0 });
  if (sh.error) throw new Error(sh.error.message);
  return sh.data as string;
}

const reserveWithDeposit = (u: User, product: string, qty: number, amount: number, opts: Record<string, unknown> = {}) =>
  rpc(u.client, "stock_reservation_create_with_deposit", {
    p_store_id: ctx.store,
    p_items: [{ product_id: product, variant_id: null, qty }],
    p_customer_name: `Cliente ${STAMP}`,
    p_amount: amount,
    p_method: "cash",
    p_client_request_id: randomUUID(),
    p_cash_shift_id: u.id === ctx.owner.id ? ctx.ownerShift : ctx.cashierShift,
    ...opts,
  });

async function reserveOnly(product: string, qty: number, name: string): Promise<string> {
  const r = await rpc(ctx.cashier.client, "stock_reservation_create", {
    p_store_id: ctx.store,
    p_items: [{ product_id: product, variant_id: null, qty }],
    p_customer_name: `${name} ${STAMP}`,
  });
  if (r.error) throw new Error(r.error.message);
  return (r.data as { id: string }).id;
}

const deposit = (u: User, reservation: string, amount: number, key: string | null = randomUUID(), shift?: string) =>
  rpc(u.client, "reservation_deposit_create", {
    p_reservation_id: reservation,
    p_amount: amount,
    p_method: "cash",
    p_client_request_id: key,
    p_cash_shift_id: shift ?? ctx.cashierShift,
  });

async function availability(product: string): Promise<{ on_hand: number; reserved: number; available: number }> {
  const r = await rpc(ctx.owner.client, "stock_reservation_availability", { p_store_id: ctx.store, p_product_ids: [product] });
  if (r.error) throw new Error(r.error.message);
  const row = (r.data as { on_hand: number; reserved: number; available: number }[])[0]!;
  return { on_hand: Number(row.on_hand), reserved: Number(row.reserved), available: Number(row.available) };
}

async function depositRow(id: string): Promise<DepositRow> {
  const { data, error } = await ctx.admin
    .from("reservation_deposits" as never)
    .select("id, status, amount, refunded_amount, forfeited_amount, refund_reason, forfeit_reason")
    .eq("id", id)
    .single();
  if (error || !data) throw error ?? new Error("deposit");
  return data as unknown as DepositRow;
}

async function cashMovements(referenceId: string): Promise<{ type: string; amount: number; cash_shift_id: string }[]> {
  const { data, error } = await ctx.admin.from("cash_movements").select("type, amount, cash_shift_id").eq("reference_id", referenceId);
  if (error) throw new Error(error.message);
  return ((data ?? []) as { type: string; amount: number; cash_shift_id: string }[]).map((m) => ({ ...m, amount: Number(m.amount) }));
}

async function depositsOf(reservation: string): Promise<DepositRow[]> {
  const { data, error } = await ctx.admin
    .from("reservation_deposits" as never)
    .select("id, status, amount, refunded_amount, forfeited_amount, refund_reason, forfeit_reason")
    .eq("reservation_id", reservation);
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as DepositRow[];
}

async function productStock(product: string): Promise<number> {
  const { data } = await ctx.admin.from("products").select("stock").eq("id", product).single();
  return Number((data as { stock: number }).stock);
}

const isDenied = (e: RpcRes["error"]) => e !== null && (e.code === "42501" || /forbidden/.test(e.message));

describe.skipIf(!enabled)("PRD-12 · seña de venta: reservar stock con seña", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const t = await admin
      .from("tenants")
      .insert([
        { name: `PRD12 ${STAMP}`, slug: `p12-${STAMP}`, status: "active" },
        { name: `PRD12 B ${STAMP}`, slug: `p12b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (t.error || !t.data) throw t.error ?? new Error("tenants");
    const rows = t.data as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `p12-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `p12b-${STAMP}`)!.id;

    // A arranca sin senas_venta; B tiene todo (así el rechazo cruzado es por
    // negocio y no por plan).
    const { error: addonErr } = await admin.from("subscription_addons").insert(
      [
        { tenant_id: ctx.tenant, addon_key: "reservas_stock" },
        // Dos cajas abiertas (cajero y dueño) en la misma sucursal.
        { tenant_id: ctx.tenant, addon_key: "multi_caja" },
        { tenant_id: ctx.tenantB, addon_key: "reservas_stock" },
        { tenant_id: ctx.tenantB, addon_key: "senas_venta" },
      ].map((r) => ({ ...r, status: "active", source: "granted" })) as never,
    );
    if (addonErr) throw addonErr;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.manager = await makeUser(admin, `enc-${STAMP}@test.local`, ctx.tenant, "manager");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.viewer = await makeUser(admin, `ver-${STAMP}@test.local`, ctx.tenant, "viewer");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.manager.id, ctx.cashier.id, ctx.viewer.id, ctx.ownerB.id);

    const st = await ctx.owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    ctx.store = (st.data as { id: string }).id;

    const prods = await admin
      .from("products")
      .insert([
        { tenant_id: ctx.tenant, name: `Heladera ${STAMP}`, price: 2000, cost: 1000, stock: 5, track_stock: true },
        { tenant_id: ctx.tenant, name: `Ultima ${STAMP}`, price: 1000, cost: 500, stock: 1, track_stock: true },
      ])
      .select("id, name");
    if (prods.error || !prods.data) throw prods.error ?? new Error("products");
    const byName = (p: string) => (prods.data as { id: string; name: string }[]).find((x) => x.name.startsWith(p))!.id;
    ctx.heladera = byName("Heladera");
    ctx.ultima = byName("Ultima");

    ctx.cashierShift = await openShift(ctx.cashier, "Caja 1");
    ctx.ownerShift = await openShift(ctx.owner, "Caja 2");
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("stock_reservations" as never).delete().eq("tenant_id", ctx.tenant);
    await admin.from("subscription_addons").delete().in("tenant_id", [ctx.tenant, ctx.tenantB]);
    // audit_logs es inmutable (ADR-083): si el negocio no se puede borrar por
    // sus auditorías, queda (datos de prueba con sello único).
    await admin.from("tenants").delete().in("id", [ctx.tenant, ctx.tenantB]);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("sin la feature: no se cobra la seña ni queda la reserva", async () => {
    const r = await reserveWithDeposit(ctx.cashier, ctx.heladera, 2, 3000);
    expect(r.error?.message).toMatch(/feature_not_in_plan: senas_venta/);
    const res = await reserveOnly(ctx.heladera, 1, "SinSena");
    const d = await deposit(ctx.cashier, res, 500);
    expect(d.error?.message).toMatch(/feature_not_in_plan: senas_venta/);
    expect(await depositsOf(res)).toHaveLength(0);
    const cancel = await rpc(ctx.cashier.client, "stock_reservation_cancel", { p_id: res, p_reason: "prueba" });
    expect(cancel.error).toBeNull();
    expect((await availability(ctx.heladera)).reserved).toBe(0);
  });

  it("reservar 2 unidades con seña de $3.000: reserva activa, movimiento de caja y auditoría; el stock no se descuenta", async () => {
    await setAddon("senas_venta", true);
    const before = Date.now();
    const r = await reserveWithDeposit(ctx.cashier, ctx.heladera, 2, 3000);
    expect(r.error).toBeNull();
    const out = r.data as Reserved;
    expect(out.replayed).toBe(false);
    expect(out.pickup_code).toMatch(/^[0-9]{6}$/);
    expect(out.deposit).toMatchObject({ status: "held", method: "cash", replayed: false });
    expect(Number(out.deposit.amount)).toBe(3000);
    ctx.ana = { reservation: out.reservation_id, deposit: out.deposit.id };

    const { data: res } = await ctx.admin
      .from("stock_reservations" as never)
      .select("status, expires_at, total_value")
      .eq("id", out.reservation_id)
      .single();
    const resRow = res as unknown as { status: string; expires_at: string; total_value: number };
    expect(resRow.status).toBe("reservada");
    // La seña extiende el vencimiento (48 h por defecto → 7 días).
    expect(new Date(resRow.expires_at).getTime()).toBeGreaterThan(before + 6 * 86_400_000);

    const movs = await cashMovements(out.deposit.id);
    expect(movs).toEqual([{ type: "income", amount: 3000, cash_shift_id: ctx.cashierShift }]);

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action, actor_user_id")
      .eq("tenant_id", ctx.tenant)
      .eq("action", "reservation_deposit_created")
      .eq("entity_id", out.deposit.id);
    expect(audit ?? []).toHaveLength(1);
    expect((audit![0] as { actor_user_id: string }).actor_user_id).toBe(ctx.cashier.id);

    // Reservado, no descontado.
    expect(await availability(ctx.heladera)).toEqual({ on_hand: 5, reserved: 2, available: 3 });
    expect(await productStock(ctx.heladera)).toBe(5);
  });

  it("otra seña sobre la misma reserva no vuelve a reservar stock; las señas no superan el total", async () => {
    const d = await deposit(ctx.cashier, ctx.ana.reservation, 1000);
    expect(d.error).toBeNull();
    expect(await availability(ctx.heladera)).toEqual({ on_hand: 5, reserved: 2, available: 3 });
    // Total de la reserva: 2 × $2.000 = $4.000, ya señado entero.
    const over = await deposit(ctx.cashier, ctx.ana.reservation, 1);
    expect(over.error?.message).toMatch(/deposit_exceeds_total/);
    expect(await depositsOf(ctx.ana.reservation)).toHaveLength(2);
    const bad = await deposit(ctx.cashier, ctx.ana.reservation, 0);
    expect(bad.error?.message).toMatch(/invalid_amount/);
  });

  it("idempotencia: la misma clave devuelve la misma seña, también en paralelo; otra carga con la clave se rechaza", async () => {
    const res = await reserveOnly(ctx.heladera, 1, "Beto");
    const key = randomUUID();
    const [a, b] = await Promise.all([deposit(ctx.cashier, res, 500, key), deposit(ctx.cashier, res, 500, key)]);
    expect(a.error).toBeNull();
    expect(b.error).toBeNull();
    expect((a.data as Deposit).id).toBe((b.data as Deposit).id);
    expect([(a.data as Deposit).replayed, (b.data as Deposit).replayed].sort()).toEqual([false, true]);
    expect(await depositsOf(res)).toHaveLength(1);
    expect(await cashMovements((a.data as Deposit).id)).toHaveLength(1);

    const mismatch = await deposit(ctx.cashier, res, 600, key);
    expect(mismatch.error?.message).toMatch(/idempotency_key_mismatch/);

    // El wrapper con la misma clave no crea otra reserva ni muestra otra vez el código.
    const wkey = randomUUID();
    const first = await reserveWithDeposit(ctx.cashier, ctx.heladera, 1, 200, { p_client_request_id: wkey, p_customer_name: `Caro ${STAMP}` });
    expect(first.error).toBeNull();
    const again = await reserveWithDeposit(ctx.cashier, ctx.heladera, 1, 200, { p_client_request_id: wkey, p_customer_name: `Caro ${STAMP}` });
    expect(again.error).toBeNull();
    expect(again.data).toMatchObject({ reservation_id: (first.data as Reserved).reservation_id, pickup_code: null, replayed: true });
    const { data: caro } = await ctx.admin
      .from("stock_reservations" as never)
      .select("id")
      .eq("tenant_id", ctx.tenant)
      .eq("customer_name", `Caro ${STAMP}`);
    expect(caro ?? []).toHaveLength(1);
    // Liberar para no ensuciar el disponible de las pruebas siguientes.
    for (const id of [res, (first.data as Reserved).reservation_id]) {
      const c = await rpc(ctx.cashier.client, "stock_reservation_cancel", { p_id: id, p_reason: "prueba" });
      expect(c.error).toBeNull();
    }
  });

  it("concurrencia por la última unidad: una sola reserva con seña pasa y no queda plata de la otra", async () => {
    const [a, b] = await Promise.all([
      reserveWithDeposit(ctx.cashier, ctx.ultima, 1, 300, { p_customer_name: `Ultima ${STAMP}` }),
      reserveWithDeposit(ctx.owner, ctx.ultima, 1, 300, { p_customer_name: `Ultima ${STAMP}` }),
    ]);
    const oks = [a, b].filter((x) => !x.error);
    const errs = [a, b].filter((x) => x.error);
    expect(oks).toHaveLength(1);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.error!.message).toMatch(/insufficient_available_stock/);
    expect(await availability(ctx.ultima)).toEqual({ on_hand: 1, reserved: 1, available: 0 });
    const { data: resv } = await ctx.admin
      .from("stock_reservations" as never)
      .select("id")
      .eq("tenant_id", ctx.tenant)
      .eq("customer_name", `Ultima ${STAMP}`);
    expect(resv ?? []).toHaveLength(1);
    const { data: deps } = await ctx.admin
      .from("reservation_deposits" as never)
      .select("id")
      .eq("reservation_id", (resv as unknown as { id: string }[])[0]!.id);
    expect(deps ?? []).toHaveLength(1);
  });

  it("el cajero no devuelve la seña; el dueño la devuelve con motivo y sale de su caja", async () => {
    const byCashier = await rpc(ctx.cashier.client, "reservation_deposit_refund", { p_deposit_id: ctx.ana.deposit, p_reason: "cliente se arrepintió" });
    expect(isDenied(byCashier.error)).toBe(true);
    const noReason = await rpc(ctx.owner.client, "reservation_deposit_refund", { p_deposit_id: ctx.ana.deposit, p_reason: " ", p_cash_shift_id: ctx.ownerShift });
    expect(noReason.error?.message).toMatch(/reason_required/);
    expect((await depositRow(ctx.ana.deposit)).status).toBe("held");

    const r = await rpc(ctx.owner.client, "reservation_deposit_refund", {
      p_deposit_id: ctx.ana.deposit,
      p_reason: "cliente se arrepintió",
      p_cash_shift_id: ctx.ownerShift,
    });
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ status: "refunded" });
    const row = await depositRow(ctx.ana.deposit);
    expect(row).toMatchObject({ status: "refunded", refund_reason: "cliente se arrepintió" });
    expect(Number(row.refunded_amount)).toBe(3000);
    const movs = await cashMovements(ctx.ana.deposit);
    expect(movs).toContainEqual({ type: "expense", amount: 3000, cash_shift_id: ctx.ownerShift });

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("reason, actor_user_id")
      .eq("tenant_id", ctx.tenant)
      .eq("action", "reservation_deposit_refunded")
      .eq("entity_id", ctx.ana.deposit);
    expect(audit ?? []).toHaveLength(1);
    expect(audit![0]).toMatchObject({ reason: "cliente se arrepintió", actor_user_id: ctx.owner.id });

    const twice = await rpc(ctx.owner.client, "reservation_deposit_refund", { p_deposit_id: ctx.ana.deposit, p_reason: "otra vez", p_cash_shift_id: ctx.ownerShift });
    expect(twice.error?.message).toMatch(/deposit_not_refundable/);
  });

  it("cancelar libera el stock y la seña queda held; el encargado la da por perdida (sin movimiento de caja)", async () => {
    const remaining = (await depositsOf(ctx.ana.reservation)).find((d) => d.status === "held")!;
    const early = await rpc(ctx.manager.client, "reservation_deposit_forfeit", { p_deposit_id: remaining.id, p_reason: "no vino" });
    expect(early.error?.message).toMatch(/reservation_still_active/);

    const c = await rpc(ctx.cashier.client, "stock_reservation_cancel", { p_id: ctx.ana.reservation, p_reason: "no lo retira" });
    expect(c.error).toBeNull();
    expect(await availability(ctx.heladera)).toEqual({ on_hand: 5, reserved: 0, available: 5 });
    expect((await depositRow(remaining.id)).status).toBe("held");

    const byCashier = await rpc(ctx.cashier.client, "reservation_deposit_forfeit", { p_deposit_id: remaining.id, p_reason: "no vino" });
    expect(isDenied(byCashier.error)).toBe(true);
    const movsBefore = await cashMovements(remaining.id);
    const f = await rpc(ctx.manager.client, "reservation_deposit_forfeit", { p_deposit_id: remaining.id, p_reason: "no vino" });
    expect(f.error).toBeNull();
    const row = await depositRow(remaining.id);
    expect(row).toMatchObject({ status: "forfeited", forfeit_reason: "no vino" });
    expect(Number(row.forfeited_amount)).toBe(1000);
    expect(await cashMovements(remaining.id)).toEqual(movsBefore);
  });

  it("al vencer la reserva se libera el stock, la seña sigue held y no se puede señar más", async () => {
    const r = await reserveWithDeposit(ctx.cashier, ctx.heladera, 3, 1500, { p_customer_name: `Dani ${STAMP}` });
    expect(r.error).toBeNull();
    const out = r.data as Reserved;
    expect((await availability(ctx.heladera)).reserved).toBe(3);

    const { error: upErr } = await ctx.admin
      .from("stock_reservations" as never)
      .update({ expires_at: new Date(Date.now() - 60_000).toISOString() } as never)
      .eq("id", out.reservation_id);
    expect(upErr).toBeNull();
    expect(await availability(ctx.heladera)).toEqual({ on_hand: 5, reserved: 0, available: 5 });

    const more = await deposit(ctx.cashier, out.reservation_id, 100);
    expect(more.error?.message).toMatch(/reservation_expired/);
    expect(await depositsOf(out.reservation_id)).toHaveLength(1);
    // Nunca se pierde sola.
    expect((await depositRow(out.deposit.id)).status).toBe("held");

    const back = await rpc(ctx.owner.client, "reservation_deposit_refund", {
      p_deposit_id: out.deposit.id,
      p_reason: "venció la reserva",
      p_cash_shift_id: ctx.ownerShift,
    });
    expect(back.error).toBeNull();
    expect((await depositRow(out.deposit.id)).status).toBe("refunded");
  });

  it("otro negocio: no ve las señas ni puede señar, devolver o perder las de A", async () => {
    const { data: seen } = await ctx.ownerB.client.from("reservation_deposits" as never).select("id").eq("reservation_id", ctx.ana.reservation);
    expect(seen ?? []).toHaveLength(0);
    const res = await reserveOnly(ctx.heladera, 1, "Eva");
    const d = await rpc(ctx.ownerB.client, "reservation_deposit_create", { p_reservation_id: res, p_amount: 100, p_method: "cash" });
    expect(d.error?.message).toMatch(/reservation_not_found/);
    expect(await depositsOf(res)).toHaveLength(0);
    const ref = await rpc(ctx.ownerB.client, "reservation_deposit_refund", { p_deposit_id: ctx.ana.deposit, p_reason: "ajeno" });
    expect(ref.error?.message).toMatch(/deposit_not_found/);
    const forf = await rpc(ctx.ownerB.client, "reservation_deposit_forfeit", { p_deposit_id: ctx.ana.deposit, p_reason: "ajeno" });
    expect(forf.error?.message).toMatch(/deposit_not_found/);
    await rpc(ctx.cashier.client, "stock_reservation_cancel", { p_id: res, p_reason: "prueba" });
  });

  it("permisos: solo lectura no cobra señas pero las ve; nadie escribe la tabla por el Data API", async () => {
    const res = await reserveOnly(ctx.heladera, 1, "Fede");
    const v = await deposit(ctx.viewer, res, 100);
    expect(isDenied(v.error)).toBe(true);
    const vw = await reserveWithDeposit(ctx.viewer, ctx.heladera, 1, 100);
    expect(isDenied(vw.error)).toBe(true);
    const vr = await rpc(ctx.viewer.client, "reservation_deposit_refund", { p_deposit_id: ctx.ana.deposit, p_reason: "x y z" });
    expect(isDenied(vr.error)).toBe(true);

    const { data: seen } = await ctx.viewer.client.from("reservation_deposits" as never).select("id").eq("reservation_id", ctx.ana.reservation);
    expect((seen ?? []).length).toBe(2);

    const ins = await ctx.owner.client
      .from("reservation_deposits" as never)
      .insert({ tenant_id: ctx.tenant, reservation_id: res, method: "cash", amount: 1 } as never);
    expect(ins.error).not.toBeNull();
    const upd = await ctx.owner.client
      .from("reservation_deposits" as never)
      .update({ status: "held" } as never)
      .eq("id", ctx.ana.deposit)
      .select("id");
    expect(upd.error !== null || (upd.data ?? []).length === 0).toBe(true);
    expect((await depositRow(ctx.ana.deposit)).status).toBe("refunded");
  });

  it("sin la feature (plan bajado): no se cobran señas nuevas", async () => {
    await setAddon("senas_venta", false);
    const res = await reserveOnly(ctx.heladera, 1, "Gabi");
    const d = await deposit(ctx.cashier, res, 100);
    expect(d.error?.message).toMatch(/feature_not_in_plan: senas_venta/);
  });
});
