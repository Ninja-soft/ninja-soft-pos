// @vitest-environment node
// =============================================================================
// PRD-75 (ADR-270) · Numeración de cierres Z sin duplicados con cierres a la vez.
//
// z_number es por negocio; store_z_number por sucursal; register_z_number por
// caja. Los asigna el trigger czc_numbering bajo lock por negocio (ADR-080) y
// la migración 20270208250000 suma el índice único (tenant_id, z_number).
//
// Dos cajeros (dos sesiones, dos requests en paralelo = dos conexiones a la
// base) cierran a la vez dos turnos de la misma sucursal, en varias rondas.
// Cada ronda tiene que dar dos números de negocio consecutivos y distintos.
// Después, un duplicado manual (service_role) tiene que chocar con el índice.
//
// Corre contra un Supabase LOCAL (variables SUPABASE_TEST_*, guard de host
// local como flujo-venta-caja-z). Sin ellas la suite se salta.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(URL_ ?? "");
const enabled = Boolean(URL_ && ANON && SERVICE && isLocal);

const STAMP = `prd75-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const ROUNDS = 3;

type RpcRes = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;
type Z = {
  id: string;
  cash_shift_id: string;
  cash_register_id: string;
  z_number: number;
  store_z_number: number;
  register_z_number: number;
};

const ctx = { userIds: [] as string[] } as {
  admin: SupabaseClient;
  tenant: string;
  store: string;
  cashiers: { client: SupabaseClient; register: string }[];
  userIds: string[];
};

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
  const { error: tuErr } = await admin
    .from("tenant_users")
    .insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

async function zRows(): Promise<Z[]> {
  const { data, error } = await ctx.admin
    .from("cash_z_closures")
    .select("id, cash_shift_id, cash_register_id, z_number, store_z_number, register_z_number")
    .eq("tenant_id", ctx.tenant)
    .order("z_number");
  if (error) throw error;
  return ((data ?? []) as unknown as Z[]).map((z) => ({
    ...z,
    z_number: Number(z.z_number),
    store_z_number: Number(z.store_z_number),
    register_z_number: Number(z.register_z_number),
  }));
}

describe.skipIf(!enabled)("PRD-75 · cierres Z a la vez sin números repetidos", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;

    const { data: t, error: tErr } = await admin
      .from("tenants")
      .insert({ name: `PRD75 ${STAMP}`, slug: STAMP, status: "active" })
      .select("id")
      .single();
    if (tErr || !t) throw tErr ?? new Error("tenant");
    ctx.tenant = (t as { id: string }).id;

    const { error: addonErr } = await admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: "multi_caja", status: "active", source: "granted" });
    if (addonErr) throw addonErr;

    // Dos dueños: cada uno abre y cierra su propio turno en su caja.
    const a = await makeUser(admin, `a-${STAMP}@test.local`, ctx.tenant, "owner");
    const b = await makeUser(admin, `b-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.userIds.push(a.id, b.id);

    const st = await a.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    ctx.store = (st.data as unknown as { id: string }).id;

    const regs = await a.client
      .from("cash_registers")
      .insert([1, 2].map((n) => ({ store_id: ctx.store, name: `Caja ${n}` })) as never)
      .select("id, name");
    if (regs.error || !regs.data) throw regs.error ?? new Error("registers");
    const rows = regs.data as unknown as { id: string; name: string }[];
    ctx.cashiers = [
      { client: a.client, register: rows.find((r) => r.name === "Caja 1")!.id },
      { client: b.client, register: rows.find((r) => r.name === "Caja 2")!.id },
    ];
  }, 120_000);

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

  it(`${ROUNDS} rondas de dos cierres simultáneos en la misma sucursal: números consecutivos y distintos`, async () => {
    for (let round = 1; round <= ROUNDS; round++) {
      const shifts = await Promise.all(
        ctx.cashiers.map(async (c) => {
          const r = await rpc(c.client, "open_cash_shift", { p_register_id: c.register, p_opening_amount: 0 });
          expect(r.error, `ronda ${round}: apertura`).toBeNull();
          return r.data as string;
        }),
      );

      // Los dos cierres salen a la vez: cada request es su propia conexión.
      const closes = await Promise.all(
        ctx.cashiers.map((c, i) => rpc(c.client, "close_cash_shift", { p_shift_id: shifts[i], p_closing_amount: 0 })),
      );
      for (const c of closes) expect(c.error, `ronda ${round}: cierre`).toBeNull();

      const zs = (await zRows()).filter((z) => shifts.includes(z.cash_shift_id));
      expect(zs, `ronda ${round}`).toHaveLength(2);
      const base = (round - 1) * 2;
      // Negocio y sucursal: dos números seguidos, sin repetir.
      expect(zs.map((z) => z.z_number).sort((x, y) => x - y)).toEqual([base + 1, base + 2]);
      expect(zs.map((z) => z.store_z_number).sort((x, y) => x - y)).toEqual([base + 1, base + 2]);
      // Caja: cada una lleva su serie.
      for (const z of zs) expect(z.register_z_number, `ronda ${round}`).toBe(round);
    }

    const all = await zRows();
    expect(all.map((z) => z.z_number)).toEqual(Array.from({ length: ROUNDS * 2 }, (_, i) => i + 1));
  }, 120_000);

  it("el índice único rechaza un número de Z repetido en el negocio", async () => {
    const [first, second] = await zRows();
    expect(first && second).toBeTruthy();
    // El INSERT lo renumera el trigger; el duplicado manual posible es un UPDATE.
    const dup = await ctx.admin
      .from("cash_z_closures")
      .update({ z_number: first!.z_number } as never)
      .eq("id", second!.id);
    expect(dup.error?.code).toBe("23505");
    expect(dup.error?.message).toMatch(/czc_tenant_z_number_key/);

    const after = await zRows();
    expect(after.find((z) => z.id === second!.id)!.z_number).toBe(second!.z_number);
  });
});
