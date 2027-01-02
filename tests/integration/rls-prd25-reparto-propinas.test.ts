// @vitest-environment node
// =============================================================================
// PRD-25 (ADR-335): reparto de la propina entre varios profesionales.
//
//   * El dueño reparte $1.000 en 3 (333,34 · 333,33 · 333,33); se audita.
//   * Idempotente: el mismo reparto no escribe ni vuelve a auditar.
//   * Σ partes ≠ propina, importes inválidos, profesional ajeno → error.
//   * Switch pos_settings.tip_split_enabled apagado → el servidor rechaza.
//   * Cajero y viewer no reparten; el encargado sólo el día de la venta; el
//     dueño cualquier día. Otro negocio no ve ni toca el reparto.
//   * Sin INSERT directo por el Data API.
//   * staff_productivity usa el reparto y el total de propinas cuadra.
//   * [] quita el reparto: la propina vuelve al profesional de la venta.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd25${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  ownerA: User;
  managerA: User;
  cashierA: User;
  viewerA: User;
  ownerB: User;
  userIds: string[];
  profs: string[];
  profB: string;
  saleToday: string;
  saleOther: string;
  saleOld: string;
  saleNoTip: string;
};
const ctx = {} as Ctx;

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

const split = (c: SupabaseClient, saleId: string, splits: unknown) =>
  c.rpc("set_sale_tip_split" as never, { p_sale_id: saleId, p_splits: splits } as never);

async function activeSplits(saleId: string) {
  const { data } = await ctx.admin
    .from("sale_tip_splits" as never)
    .select("professional_id, amount")
    .eq("sale_id", saleId)
    .is("deleted_at", null);
  return ((data ?? []) as { professional_id: string; amount: number | string }[])
    .map((r) => ({ professional_id: r.professional_id, amount: Number(r.amount) }))
    .sort((a, b) => b.amount - a.amount || a.professional_id.localeCompare(b.professional_id));
}

async function auditCount(saleId: string) {
  const { count } = await ctx.admin
    .from("audit_logs")
    .select("id", { count: "exact", head: true })
    .eq("entity_id", saleId)
    .eq("action", "sale_tip_split_set");
  return count ?? 0;
}

async function setFlag(on: boolean) {
  const r = await ctx.admin.from("pos_settings").upsert({ tenant_id: ctx.tenantA, tip_split_enabled: on } as never);
  if (r.error) throw r.error;
}

describe.skipIf(!enabled)("PRD-25 · reparto de propinas entre profesionales", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    const tenants = await admin
      .from("tenants")
      .insert([
        { name: `PRD25 ${STAMP}`, slug: `a-${STAMP}`, status: "active" },
        { name: `PRD25B ${STAMP}`, slug: `b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (tenants.error || !tenants.data) throw tenants.error ?? new Error("tenants");
    ctx.tenantA = tenants.data.find((t) => t.slug === `a-${STAMP}`)!.id;
    ctx.tenantB = tenants.data.find((t) => t.slug === `b-${STAMP}`)!.id;

    ctx.ownerA = await makeUser(admin, `ownera-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.managerA = await makeUser(admin, `enca-${STAMP}@test.local`, ctx.tenantA, "manager");
    ctx.cashierA = await makeUser(admin, `caja-${STAMP}@test.local`, ctx.tenantA, "cashier");
    ctx.viewerA = await makeUser(admin, `view-${STAMP}@test.local`, ctx.tenantA, "viewer");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds = [ctx.ownerA.id, ctx.managerA.id, ctx.cashierA.id, ctx.viewerA.id, ctx.ownerB.id];

    const stores = await admin
      .from("stores")
      .insert([
        { tenant_id: ctx.tenantA, name: "Centro" },
        { tenant_id: ctx.tenantB, name: "Centro B" },
      ])
      .select("id, tenant_id");
    if (stores.error || !stores.data) throw stores.error ?? new Error("stores");
    const storeA = stores.data.find((s) => s.tenant_id === ctx.tenantA)!.id;

    const profs = await admin
      .from("professionals" as never)
      .insert([
        { tenant_id: ctx.tenantA, name: `Ana ${STAMP}`, color: "#ff5a2c" },
        { tenant_id: ctx.tenantA, name: `Beto ${STAMP}`, color: "#2c8cff" },
        { tenant_id: ctx.tenantA, name: `Caro ${STAMP}`, color: "#2cff8c" },
        { tenant_id: ctx.tenantB, name: `Otro ${STAMP}`, color: "#999999" },
      ] as never)
      .select("id, tenant_id, name");
    if (profs.error || !profs.data) throw profs.error ?? new Error("professionals");
    const rows = profs.data as unknown as { id: string; tenant_id: string; name: string }[];
    ctx.profs = ["Ana", "Beto", "Caro"].map((n) => rows.find((r) => r.name.startsWith(n))!.id);
    ctx.profB = rows.find((r) => r.tenant_id === ctx.tenantB)!.id;

    ctx.saleToday = randomUUID();
    ctx.saleOther = randomUUID();
    ctx.saleOld = randomUUID();
    ctx.saleNoTip = randomUUID();
    const base = { tenant_id: ctx.tenantA, store_id: storeA, subtotal: 5000, total: 5000, status: "completed", created_by: ctx.ownerA.id };
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const now = new Date().toISOString();
    const sales = await admin.from("sales").insert([
      { ...base, id: ctx.saleToday, number: 925001, tip_amount: 1000, tip_method: "cash", professional_id: ctx.profs[0], created_at: now },
      { ...base, id: ctx.saleOther, number: 925002, tip_amount: 200, tip_method: "cash", professional_id: ctx.profs[1], created_at: now },
      { ...base, id: ctx.saleOld, number: 925003, tip_amount: 90, tip_method: "cash", professional_id: ctx.profs[2], created_at: old },
      { ...base, id: ctx.saleNoTip, number: 925004, tip_amount: 0, tip_method: null, professional_id: ctx.profs[0], created_at: now },
    ] as never);
    if (sales.error) throw sales.error;
    await setFlag(true);
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenantA) return;
    for (const t of [ctx.tenantA, ctx.tenantB]) {
      await admin.from("sale_tip_splits" as never).delete().eq("tenant_id", t);
      await admin.from("audit_logs").delete().eq("tenant_id", t);
      await admin.from("sales").delete().eq("tenant_id", t);
      await admin.from("professionals" as never).delete().eq("tenant_id", t);
      await admin.from("stores").delete().eq("tenant_id", t);
      await admin.from("pos_settings").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds ?? []) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("el dueño reparte $1.000 en 3: 333,34 · 333,33 · 333,33, auditado", async () => {
    const [a, b, c] = ctx.profs;
    const parts = [
      { professional_id: a, amount: 333.34 },
      { professional_id: b, amount: 333.33 },
      { professional_id: c, amount: 333.33 },
    ];
    const { data, error } = await split(ctx.ownerA.client, ctx.saleToday, parts);
    expect(error).toBeNull();
    expect((data as { changed: boolean }).changed).toBe(true);
    const saved = await activeSplits(ctx.saleToday);
    expect(saved[0]).toEqual({ professional_id: a, amount: 333.34 });
    expect(saved.reduce((s, p) => s + Math.round(p.amount * 100), 0)).toBe(100000);
    expect(await auditCount(ctx.saleToday)).toBe(1);
  });

  it("idempotente: el mismo reparto (en otro orden) no escribe ni audita", async () => {
    const [a, b, c] = ctx.profs;
    const { data, error } = await split(ctx.ownerA.client, ctx.saleToday, [
      { professional_id: c, amount: 333.33 },
      { professional_id: a, amount: "333.340" },
      { professional_id: b, amount: 333.33 },
    ]);
    expect(error).toBeNull();
    expect((data as { changed: boolean }).changed).toBe(false);
    expect(await auditCount(ctx.saleToday)).toBe(1);
    const { count } = await ctx.admin
      .from("sale_tip_splits" as never)
      .select("id", { count: "exact", head: true })
      .eq("sale_id", ctx.saleToday);
    expect(count).toBe(3);
  });

  it("rechaza Σ distinta, importes inválidos, repetidos y profesionales de otro negocio", async () => {
    const [a, b] = ctx.profs;
    const mismatch = await split(ctx.ownerA.client, ctx.saleOther, [
      { professional_id: a, amount: 100 },
      { professional_id: b, amount: 99.99 },
    ]);
    expect(mismatch.error?.message).toMatch(/tip_split_sum_mismatch/);
    const decimals = await split(ctx.ownerA.client, ctx.saleOther, [
      { professional_id: a, amount: 100.005 },
      { professional_id: b, amount: 99.995 },
    ]);
    expect(decimals.error?.message).toMatch(/invalid_tip_split/);
    const zero = await split(ctx.ownerA.client, ctx.saleOther, [
      { professional_id: a, amount: 200 },
      { professional_id: b, amount: 0 },
    ]);
    expect(zero.error?.message).toMatch(/invalid_tip_split/);
    const dup = await split(ctx.ownerA.client, ctx.saleOther, [
      { professional_id: a, amount: 100 },
      { professional_id: a, amount: 100 },
    ]);
    expect(dup.error?.message).toMatch(/invalid_tip_split/);
    const foreign = await split(ctx.ownerA.client, ctx.saleOther, [
      { professional_id: a, amount: 100 },
      { professional_id: ctx.profB, amount: 100 },
    ]);
    expect(foreign.error?.message).toMatch(/professional_not_found/);
    const garbage = await split(ctx.ownerA.client, ctx.saleOther, [{ professional_id: "x", amount: "y" }]);
    expect(garbage.error?.message).toMatch(/invalid_tip_split/);
    const noTip = await split(ctx.ownerA.client, ctx.saleNoTip, [{ professional_id: a, amount: 1 }]);
    expect(noTip.error?.message).toMatch(/sale_without_tip/);
    expect(await activeSplits(ctx.saleOther)).toEqual([]);
  });

  it("cajero y viewer no reparten; otro negocio no ve ni toca el reparto", async () => {
    const [a, b] = ctx.profs;
    const parts = [
      { professional_id: a, amount: 100 },
      { professional_id: b, amount: 100 },
    ];
    const cashier = await split(ctx.cashierA.client, ctx.saleOther, parts);
    expect(cashier.error?.message).toMatch(/forbidden/);
    const viewer = await split(ctx.viewerA.client, ctx.saleOther, parts);
    expect(viewer.error?.message).toMatch(/forbidden/);
    const other = await split(ctx.ownerB.client, ctx.saleOther, parts);
    expect(other.error).not.toBeNull();
    const read = await ctx.ownerB.client.from("sale_tip_splits" as never).select("id").eq("sale_id", ctx.saleToday);
    expect(read.data ?? []).toEqual([]);
    const mine = await ctx.cashierA.client.from("sale_tip_splits" as never).select("id").eq("sale_id", ctx.saleToday);
    expect((mine.data ?? []).length).toBe(3);
  });

  it("sin INSERT, UPDATE ni DELETE directo por el Data API", async () => {
    const ins = await ctx.ownerA.client
      .from("sale_tip_splits" as never)
      .insert({ tenant_id: ctx.tenantA, sale_id: ctx.saleOther, professional_id: ctx.profs[0], amount: 200 } as never);
    expect(ins.error).not.toBeNull();
    await ctx.ownerA.client.from("sale_tip_splits" as never).update({ amount: 1 } as never).eq("sale_id", ctx.saleToday);
    await ctx.ownerA.client.from("sale_tip_splits" as never).delete().eq("sale_id", ctx.saleToday);
    expect((await activeSplits(ctx.saleToday)).length).toBe(3);
  });

  it("el encargado sólo el día de la venta; el dueño cualquier día", async () => {
    const [a, b, c] = ctx.profs;
    const today = await split(ctx.managerA.client, ctx.saleOther, [
      { professional_id: b, amount: 150 },
      { professional_id: c, amount: 50 },
    ]);
    expect(today.error).toBeNull();
    const old = await split(ctx.managerA.client, ctx.saleOld, [
      { professional_id: a, amount: 45 },
      { professional_id: c, amount: 45 },
    ]);
    expect(old.error?.message).toMatch(/tip_split_day_closed/);
    const owner = await split(ctx.ownerA.client, ctx.saleOld, [
      { professional_id: a, amount: 45 },
      { professional_id: c, amount: 45 },
    ]);
    expect(owner.error).toBeNull();
  });

  it("con el switch apagado el servidor rechaza", async () => {
    await setFlag(false);
    const r = await split(ctx.ownerA.client, ctx.saleOld, []);
    expect(r.error?.message).toMatch(/tip_split_disabled/);
    await setFlag(true);
  });

  it("staff_productivity usa el reparto y el total de propinas cuadra", async () => {
    const [a, b, c] = ctx.profs as [string, string, string];
    const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const to = new Date(Date.now() + 86_400_000).toISOString();
    const { data, error } = await ctx.ownerA.client.rpc("staff_productivity" as never, { p_from: from, p_to: to } as never);
    expect(error).toBeNull();
    const rows = (data ?? []) as { professional_id: string; tips: number }[];
    const tips = Object.fromEntries(rows.map((r) => [r.professional_id, Number(r.tips)]));
    // saleToday 1000 → 333,34 / 333,33 / 333,33 · saleOther 200 → b 150 / c 50 · saleOld 90 → a 45 / c 45.
    expect(tips[a]).toBe(378.34);
    expect(tips[b]).toBe(483.33);
    expect(tips[c]).toBe(428.33);
    const total = rows.reduce((s, r) => s + Math.round(Number(r.tips) * 100), 0);
    expect(total).toBe((1000 + 200 + 90) * 100);
  });

  it("[] quita el reparto y la propina vuelve al profesional de la venta", async () => {
    const [a, b, c] = ctx.profs as [string, string, string];
    const r = await split(ctx.managerA.client, ctx.saleOther, []);
    expect(r.error).toBeNull();
    expect((r.data as { changed: boolean }).changed).toBe(true);
    expect(await activeSplits(ctx.saleOther)).toEqual([]);
    const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const to = new Date(Date.now() + 86_400_000).toISOString();
    const { data } = await ctx.ownerA.client.rpc("staff_productivity" as never, { p_from: from, p_to: to } as never);
    const tips = Object.fromEntries(((data ?? []) as { professional_id: string; tips: number }[]).map((x) => [x.professional_id, Number(x.tips)]));
    expect(tips[b]).toBe(533.33);
    expect(tips[c]).toBe(378.33);
    expect(tips[a]).toBe(378.34);
  });

  it("cambiar la propina de una venta con reparto sin ajustar las partes falla", async () => {
    const r = await ctx.admin.from("sales").update({ tip_amount: 999 } as never).eq("id", ctx.saleToday);
    expect(r.error?.message).toMatch(/tip_split_sum_mismatch/);
  });

  it("ninguna policy nueva filtra con is_internal() (ADR-052)", async () => {
    const { data, error } = await ctx.admin.rpc("rls_internal_scope_leaks" as never);
    expect(error).toBeNull();
    expect(data ?? []).toEqual([]);
  });
});
