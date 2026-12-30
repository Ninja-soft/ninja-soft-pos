// @vitest-environment node
// =============================================================================
// PRD-70 (ADR-261) · Qué fecha manda en una venta offline sincronizada en un
// turno POSTERIOR al que se vendió.
//
// Escenario: turno A abierto; una venta offline (débito) se hace DURANTE A;
// A cierra sin que se haya sincronizado; la venta queda en revisión; se abre B
// y el dueño la registra en B. offline_sold_at queda ANTERIOR a la apertura
// de B (y dentro de la ventana de A).
//
// Regla (ADR-261): una sola fecha para todos los reportes, la de registro
// (sales.created_at = sincronización) y su turno (sales.cash_shift_id). Se
// verifica que cada reporte la ponga en B y ninguno en A:
//   * Z de A (foto) y Z de B (cash_z_closures),
//   * sales_report por la ventana de cada turno (total, count, by_day, by_method),
//   * movimientos de caja y pagos (created_at y turno),
//   * la suma de los Z cuadra con sales_report de los dos turnos juntos.
// Y que la hora real (offline_sold_at) sigue guardada para el aviso de la UI
// (la misma consulta que usan reportsApi.offlineInPeriod y
// offlineApi.shiftSoldBeforeOpening). La fecha fiscal (FIS-001) no se mira acá.
//
// Corre contra un Supabase LOCAL (mismas variables que rls.test.ts). Sin ellas
// la suite se salta. NUNCA apuntar a producción (guard de host local).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { offlinePeriodSummary } from "@/lib/sales/offlineDate";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(URL_ ?? "");
const enabled = Boolean(URL_ && ANON && SERVICE && isLocal);

const STAMP = `prd70-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PRICE = 1000;
const OPENING = 5000;

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;
type Row = Record<string, unknown>;
type SalesReport = {
  total: number;
  count: number;
  by_day: { day: string; total: number; count: number }[];
  by_method: { method: string; total: number }[];
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ctx = {} as {
  admin: SupabaseClient;
  owner: SupabaseClient;
  ownerId: string;
  tenant: string;
  register: string;
  product: string;
  shiftA: string;
  shiftB: string;
  openedA: string;
  openedB: string;
  soldAt: string;
  lateSale: string;
  end: string;
};

async function rowsOf(table: string, col: string, value: string) {
  const { data, error } = await ctx.admin.from(table as never).select("*").eq(col, value);
  if (error) throw new Error(`${table}: ${error.message}`);
  return (data ?? []) as unknown as Row[];
}

async function zOf(shift: string) {
  const rows = await rowsOf("cash_z_closures", "cash_shift_id", shift);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function report(from: string, to: string) {
  const r = await rpc(ctx.owner, "sales_report", { p_from: from, p_to: to, p_store_id: null });
  if (r.error) throw new Error(r.error.message);
  return r.data as SalesReport;
}

async function openShift(amount: number) {
  const r = await rpc(ctx.owner, "open_cash_shift", { p_register_id: ctx.register, p_opening_amount: amount });
  if (r.error) throw new Error(r.error.message);
  const id = r.data as string;
  const [s] = await rowsOf("cash_shifts", "id", id);
  return { id, openedAt: String(s!.opened_at) };
}

describe.skipIf(!enabled)("PRD-70 · fecha de la venta offline sincronizada en otro turno", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    const { data: t, error: tErr } = await admin
      .from("tenants")
      .insert({ name: `PRD70 ${STAMP}`, slug: `prd70-${STAMP}`, status: "active" })
      .select("id")
      .single();
    if (tErr || !t) throw tErr ?? new Error("tenant");
    ctx.tenant = (t as { id: string }).id;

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
    const { error: tuErr } = await admin
      .from("tenant_users")
      .insert({ tenant_id: ctx.tenant, user_id: ctx.ownerId, role: "owner", status: "active" });
    if (tuErr) throw tuErr;
    const owner = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const { error: sErr } = await owner.auth.signInWithPassword({ email, password: PASSWORD });
    if (sErr) throw sErr;
    ctx.owner = owner;

    const st = await owner.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    const store = (st.data as unknown as { id: string }).id;
    const reg = await owner
      .from("cash_registers")
      .insert({ store_id: store, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("register");
    ctx.register = (reg.data as unknown as { id: string }).id;
    const pr = await admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Libre ${STAMP}`, price: PRICE, cost: PRICE / 2, track_stock: false, stock: 0 } as never)
      .select("id")
      .single();
    if (pr.error || !pr.data) throw pr.error ?? new Error("product");
    ctx.product = (pr.data as unknown as { id: string }).id;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.admin || !ctx.tenant) return;
    await ctx.admin.from("tenants").delete().eq("id", ctx.tenant);
    if (ctx.ownerId) {
      await ctx.admin.from("users").delete().eq("id", ctx.ownerId);
      await ctx.admin.auth.admin.deleteUser(ctx.ownerId);
    }
  }, 60_000);

  it("1. vendida offline en A, A cierra, se registra en B", async () => {
    const a = await openShift(OPENING);
    ctx.shiftA = a.id;
    ctx.openedA = a.openedAt;

    // Una venta online en efectivo en A.
    const online = await rpc(ctx.owner, "create_sale", {
      p_items: [{ product_id: ctx.product, quantity: 1, unit_price: PRICE, discount: 0 }],
      p_payments: [{ method: "cash", amount: PRICE }],
      p_cash_shift_id: ctx.shiftA,
    });
    expect(online.error).toBeNull();

    // La venta offline se hace DURANTE A (débito: no mueve el efectivo).
    await sleep(50);
    ctx.soldAt = new Date().toISOString();
    expect(Date.parse(ctx.soldAt)).toBeGreaterThan(Date.parse(ctx.openedA));
    await sleep(50);
    const close = await rpc(ctx.owner, "close_cash_shift", { p_shift_id: ctx.shiftA, p_closing_amount: OPENING + PRICE });
    expect(close.error).toBeNull();

    const clientId = randomUUID();
    const sale = {
      items: [{ product_id: ctx.product, quantity: 1, unit_price: PRICE, discount: 0 }],
      payments: [{ method: "debit", amount: PRICE }],
      discount_total: 0,
      customer_id: null,
      notes: null,
      extras: [],
      promo_discount: 0,
      promo_id: null,
      promo_name: null,
      cash_shift_id: ctx.shiftA,
    };
    const late = await rpc(ctx.owner, "sync_offline_sale", {
      p_client_sale_id: clientId,
      p_sale: sale,
      p_meta: { sold_at: ctx.soldAt, user_id: ctx.ownerId, integrity: "ok" },
    });
    expect(late.error).toBeNull();
    const pending = late.data as { id: string; status: string };
    expect(pending.status).toBe("needs_review");

    await sleep(50);
    const b = await openShift(OPENING);
    ctx.shiftB = b.id;
    ctx.openedB = b.openedAt;
    const ok = await rpc(ctx.owner, "offline_sale_resolve", {
      p_id: pending.id,
      p_action: "retry",
      p_cash_shift_id: ctx.shiftB,
    });
    expect(ok.error).toBeNull();
    const done = ok.data as { status: string; sale_id: string };
    expect(done.status).toBe("synced");
    ctx.lateSale = done.sale_id;

    const [s] = await rowsOf("sales", "id", ctx.lateSale);
    // Fecha de registro y turno = B; hora real = dentro de A, antes de abrir B.
    expect(s!.cash_shift_id).toBe(ctx.shiftB);
    expect(Date.parse(String(s!.created_at))).toBeGreaterThanOrEqual(Date.parse(ctx.openedB));
    expect(new Date(String(s!.offline_sold_at)).toISOString()).toBe(ctx.soldAt);
    expect(Date.parse(String(s!.offline_sold_at))).toBeLessThan(Date.parse(ctx.openedB));

    const closeB = await rpc(ctx.owner, "close_cash_shift", { p_shift_id: ctx.shiftB, p_closing_amount: OPENING });
    expect(closeB.error).toBeNull();
    ctx.end = new Date(Date.now() + 60_000).toISOString();
  }, 60_000);

  it("2. Z: cuenta en B (donde se registró), no en A", async () => {
    const zA = await zOf(ctx.shiftA);
    expect(Number(zA.sales_count)).toBe(1);
    expect(Number(zA.sales_total)).toBe(PRICE);
    expect(zA.payment_breakdown).toEqual({ cash: PRICE });
    const zB = await zOf(ctx.shiftB);
    expect(Number(zB.sales_count)).toBe(1);
    expect(Number(zB.sales_total)).toBe(PRICE);
    expect(zB.payment_breakdown).toEqual({ debit: PRICE });
  });

  it("3. sales_report por la ventana de cada turno: misma regla que el Z", async () => {
    const rA = await report(ctx.openedA, ctx.openedB);
    expect(Number(rA.count)).toBe(1);
    expect(Number(rA.total)).toBe(PRICE);
    expect(rA.by_method.map((m) => m.method)).toEqual(["cash"]);

    const rB = await report(ctx.openedB, ctx.end);
    expect(Number(rB.count)).toBe(1);
    expect(Number(rB.total)).toBe(PRICE);
    expect(rB.by_method).toEqual([{ method: "debit", total: PRICE }]);

    // Los dos turnos juntos cuadran con la suma de los Z, sin duplicar.
    const all = await report(ctx.openedA, ctx.end);
    const zA = await zOf(ctx.shiftA);
    const zB = await zOf(ctx.shiftB);
    expect(Number(all.total)).toBe(Number(zA.sales_total) + Number(zB.sales_total));
    expect(Number(all.count)).toBe(Number(zA.sales_count) + Number(zB.sales_count));
    expect(all.by_day.reduce((a, d) => a + Number(d.count), 0)).toBe(2);
  });

  it("4. caja y pagos: created_at y turno de B", async () => {
    const moves = await rowsOf("cash_movements", "reference_id", ctx.lateSale);
    expect(moves.length).toBeGreaterThan(0);
    for (const m of moves) {
      expect(m.cash_shift_id).toBe(ctx.shiftB);
      expect(Date.parse(String(m.created_at))).toBeGreaterThanOrEqual(Date.parse(ctx.openedB));
    }
    const pays = await rowsOf("payments", "sale_id", ctx.lateSale);
    for (const p of pays) expect(Date.parse(String(p.created_at))).toBeGreaterThanOrEqual(Date.parse(ctx.openedB));
  });

  it("5. avisos de la UI: la hora real sigue disponible para el dueño", async () => {
    // Z de B: la consulta de offlineApi.shiftSoldBeforeOpening.
    const { count, error } = await ctx.owner
      .from("sales")
      .select("id", { count: "exact", head: true })
      .eq("cash_shift_id", ctx.shiftB)
      .not("offline_sold_at", "is", null)
      .lt("offline_sold_at", ctx.openedB);
    expect(error).toBeNull();
    expect(count).toBe(1);

    // Reporte: la consulta de reportsApi.offlineInPeriod, con ventana de B y de A.
    const inPeriod = async (from: string, to: string) => {
      const { data, error: e } = await ctx.owner
        .from("sales")
        .select("created_at, offline_sold_at")
        .eq("status", "completed")
        .not("offline_sold_at", "is", null)
        .or(`and(created_at.gte.${from},created_at.lt.${to}),and(offline_sold_at.gte.${from},offline_sold_at.lt.${to})`);
      expect(e).toBeNull();
      return offlinePeriodSummary((data ?? []) as { created_at: string; offline_sold_at: string | null }[], from, to);
    };
    expect(await inPeriod(ctx.openedB, ctx.end)).toEqual({ soldBefore: 1, otherDay: 0, countedLater: 0 });
    expect(await inPeriod(ctx.openedA, ctx.openedB)).toEqual({ soldBefore: 0, otherDay: 0, countedLater: 1 });
  });
});
