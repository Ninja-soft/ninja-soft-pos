// @vitest-environment node
// =============================================================================
// PRD-72 (ADR-264) · sales_report.by_day agrupa por día de Argentina.
//
// Antes: `date_trunc('day', created_at)` sobre timestamptz con la sesión en UTC
// ponía las ventas de 21:00 a 24:00 de Argentina en el día siguiente. Ahora el
// día es `(created_at at time zone 'America/Argentina/Buenos_Aires')::date`,
// el mismo criterio que branch_compare_report y owner_dashboard_stats.
//
// Se cargan tres ventas (service role, created_at fijo):
//   10/11 10:00 ART, 10/11 22:30 ART (= 11/11 01:30 UTC), 11/11 00:30 ART.
// by_day tiene que dar 10/11 → 2 ventas y 11/11 → 1, y la suma de by_day
// tiene que coincidir con total y count.
//
// Corre contra un Supabase LOCAL (mismas variables que rls.test.ts). Sin ellas
// la suite se salta. NUNCA apuntar a producción (guard de host local).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(URL_ ?? "");
const enabled = Boolean(URL_ && ANON && SERVICE && isLocal);

const STAMP = `prd72-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type RpcRes = { data: unknown; error: { message: string } | null };
type SalesReport = {
  total: number;
  count: number;
  by_day: { day: string; total: number; count: number }[];
};

const ctx = {} as {
  admin: SupabaseClient;
  owner: SupabaseClient;
  ownerId: string;
  tenant: string;
  store: string;
};

async function must<T>(p: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  const r = await p;
  if (r.error) throw new Error(r.error.message);
  return r.data as T;
}

async function report(from: string, to: string): Promise<SalesReport> {
  const r = (await ctx.owner.rpc("sales_report" as never, { p_from: from, p_to: to, p_store_id: null } as never)) as unknown as RpcRes;
  if (r.error) throw new Error(r.error.message);
  return r.data as SalesReport;
}

describe.skipIf(!enabled)("PRD-72 · sales_report.by_day por día de Argentina", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    const t = await must(
      admin.from("tenants").insert({ name: `PRD72 ${STAMP}`, slug: `prd72-${STAMP}`, status: "active" }).select("id").single(),
    );
    ctx.tenant = (t as unknown as { id: string }).id;

    const email = `owner-${STAMP}@test.local`;
    const { data: u, error: uErr } = await admin.auth.admin.createUser({
      email,
      password: PASSWORD,
      email_confirm: true,
      app_metadata: { current_tenant_id: ctx.tenant },
    });
    if (uErr) throw uErr;
    ctx.ownerId = u.user!.id;
    await admin.from("users").upsert({ id: ctx.ownerId, email, full_name: "owner" });
    await must(admin.from("tenant_users").insert({ tenant_id: ctx.tenant, user_id: ctx.ownerId, role: "owner", status: "active" }));
    const owner = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const { error: sErr } = await owner.auth.signInWithPassword({ email, password: PASSWORD });
    if (sErr) throw sErr;
    ctx.owner = owner;

    const st = await must(admin.from("stores").insert({ tenant_id: ctx.tenant, name: "Centro" }).select("id").single());
    ctx.store = (st as unknown as { id: string }).id;

    const sales = [
      { number: 1, total: 100, created_at: "2026-11-10T10:00:00-03:00" },
      { number: 2, total: 1000, created_at: "2026-11-10T22:30:00-03:00" }, // 2026-11-11T01:30Z
      { number: 3, total: 50, created_at: "2026-11-11T00:30:00-03:00" },
    ];
    await must(
      admin.from("sales").insert(
        sales.map((s) => ({ tenant_id: ctx.tenant, store_id: ctx.store, subtotal: s.total, status: "completed", ...s })),
      ),
    );
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("tenants").delete().eq("id", ctx.tenant);
    if (ctx.ownerId) {
      await admin.from("users").delete().eq("id", ctx.ownerId);
      await admin.auth.admin.deleteUser(ctx.ownerId);
    }
  }, 60_000);

  it("la venta de las 22:30 de Argentina cuenta en su mismo día local", async () => {
    const r = await report("2026-11-10T00:00:00-03:00", "2026-11-12T00:00:00-03:00");
    expect(Number(r.count)).toBe(3);
    expect(r.by_day.map((d) => [d.day, Number(d.count), Number(d.total)])).toEqual([
      ["2026-11-10", 2, 1100],
      ["2026-11-11", 1, 50],
    ]);
    expect(r.by_day.reduce((a, d) => a + Number(d.total), 0)).toBe(Number(r.total));
  });

  it("un solo día de Argentina devuelve una sola fila con la venta nocturna", async () => {
    const r = await report("2026-11-10T00:00:00-03:00", "2026-11-11T00:00:00-03:00");
    expect(Number(r.count)).toBe(2);
    expect(r.by_day).toHaveLength(1);
    expect(r.by_day[0]!.day).toBe("2026-11-10");
    expect(Number(r.by_day[0]!.count)).toBe(2);
  });
});
