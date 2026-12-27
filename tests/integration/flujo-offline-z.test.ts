// @vitest-environment node
// =============================================================================
// OPS-26 · Venta offline contra el cierre de caja y el Z.
//
// Complementa rls-venta-offline.test.ts (ADR-077) y flujo-venta-caja-z.test.ts
// (OPS-21). Fija el contrato VIGENTE (no se cambia ninguna RPC ni migración):
//
//   * Sincronizada ANTES del cierre: la venta queda en el turno que manda el
//     POS (payload.cash_shift_id) y el Z la cuenta como cualquier otra
//     (sales_count / sales_total por sales.cash_shift_id, payment_breakdown y
//     esperado por cash_movements del turno). sales.created_at es el momento
//     de la sincronización y sales.offline_sold_at el de la venta real.
//   * Sincronizada DESPUÉS del cierre (vendida durante el turno): el Z es una
//     foto (cash_z_closures se inserta en close_cash_shift) y NO cambia.
//     sync_offline_sale no da error duro: create_sale rechaza con
//     shift_not_open (resolve_sale_shift estricto), la venta queda en la
//     bandeja offline_sales con status 'needs_review', reasons
//     ['sale_rejected'] y auditoría 'offline_sale_needs_review'. No se pierde.
//   * Revisión del dueño: 'retry' sin turno vuelve a intentar en el turno
//     original (cerrado) y sigue en revisión; 'retry' con p_cash_shift_id de
//     un turno abierto la registra ahí, y entra en el Z de ESE turno (con
//     offline_sold_at anterior a su apertura). El Z cerrado sigue igual.
//   * Idempotencia: el mismo client_sale_id mandado en paralelo desde dos
//     dispositivos del mismo usuario (Promise.all) deja una sola venta; los
//     dos reciben el mismo sale_id y exactamente uno viene duplicate=true.
//
// No cubre ops_health_summary() (OPS-32, ADR-220: cuenta offline_sales en
// revisión de más de 24 h): todavía no está en esta tanda. Acá se verifica la
// fila 'needs_review' que esa métrica cuenta.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos (guard de host
// local). audit_logs es inmutable (ADR-083): el cleanup no la toca.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(URL_ ?? "");
const enabled = Boolean(URL_ && ANON && SERVICE && isLocal);

const STAMP = `ops26-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

const PRICE = 1000;
const OPENING = 5000;
type Pay = { method: "cash" | "debit"; amount: number };

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (
  c: SupabaseClient,
  fn: string,
  args: Record<string, unknown> = {},
) => c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;
type Row = Record<string, unknown>;

type OfflineResult = {
  id: string;
  status: string;
  sale_id: string | null;
  reasons: string[];
  error: string | null;
  duplicate: boolean;
};

type Ctx = {
  admin: SupabaseClient;
  owner: SupabaseClient;
  /** Segunda sesión del mismo dueño: "otro dispositivo". */
  owner2: SupabaseClient;
  ownerId: string;
  tenant: string;
  register: string;
  product: string;
  shiftA: string;
  shiftB: string;
  offlineBefore: string;
  offlineBeforeSoldAt: string;
  dupSale: string;
  late: { id: string; soldAt: string; sale: Row };
  lateRowId: string;
  zA: Row;
  zACount: number;
  zAMoves: number;
  userIds: string[];
};
const ctx = { userIds: [] as string[] } as Ctx;

const sum = (pays: Pay[], m: Pay["method"]) =>
  pays.filter((p) => p.method === m).reduce((a, p) => a + p.amount, 0);

// Escenario del turno A (los esperados se calculan de acá).
const ONLINE: Pay[] = [{ method: "cash", amount: PRICE }];
const OFFLINE_MIXED_QTY = 3;
const OFFLINE_MIXED: Pay[] = [
  { method: "cash", amount: PRICE },
  { method: "debit", amount: PRICE * OFFLINE_MIXED_QTY - PRICE },
];
const OFFLINE_DUP: Pay[] = [{ method: "cash", amount: PRICE }];
const SHIFT_A_PAYS = [...ONLINE, ...OFFLINE_MIXED, ...OFFLINE_DUP];
const SHIFT_A_TOTAL = PRICE + PRICE * OFFLINE_MIXED_QTY + PRICE;
const expectedA = () => OPENING + sum(SHIFT_A_PAYS, "cash");
// La que se sincroniza tarde: débito, para que no mueva el efectivo de B.
const LATE: Pay[] = [{ method: "debit", amount: PRICE }];

function offlineSale(shift: string, qty: number, payments: Pay[]): Row {
  return {
    items: [
      {
        product_id: ctx.product,
        quantity: qty,
        unit_price: PRICE,
        discount: 0,
      },
    ],
    payments,
    discount_total: 0,
    customer_id: null,
    notes: null,
    extras: [],
    promo_discount: 0,
    promo_id: null,
    promo_name: null,
    cash_shift_id: shift,
  };
}

const sync = (c: SupabaseClient, id: string, sale: Row, soldAt: string) =>
  rpc(c, "sync_offline_sale", {
    p_client_sale_id: id,
    p_sale: sale,
    p_meta: { sold_at: soldAt, user_id: ctx.ownerId, integrity: "ok" },
  });

async function signIn(email: string) {
  const client = createClient(URL_!, ANON!, {
    auth: { persistSession: false },
  });
  const { error } = await client.auth.signInWithPassword({
    email,
    password: PASSWORD,
  });
  if (error) throw error;
  return client;
}

async function rowsOf(table: string, col: string, value: string) {
  const { data, error } = await ctx.admin
    .from(table as never)
    .select("*")
    .eq(col, value);
  if (error) throw new Error(`${table}: ${error.message}`);
  return (data ?? []) as unknown as Row[];
}

async function zOf(shift: string) {
  const rows = await rowsOf("cash_z_closures", "cash_shift_id", shift);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function openShift(amount: number) {
  const r = await rpc(ctx.owner, "open_cash_shift", {
    p_register_id: ctx.register,
    p_opening_amount: amount,
  });
  if (r.error) throw new Error(r.error.message);
  return r.data as string;
}

describe.skipIf(!enabled)(
  "OPS-26 · venta offline contra el cierre de caja y el Z",
  () => {
    beforeAll(async () => {
      const admin = createClient(URL_!, SERVICE!, {
        auth: { persistSession: false },
      });
      ctx.admin = admin;

      const { data: t, error: tErr } = await admin
        .from("tenants")
        .insert({
          name: `OPS26 ${STAMP}`,
          slug: `ops26-${STAMP}`,
          status: "active",
        })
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
      ctx.userIds.push(ctx.ownerId);
      await admin
        .from("users")
        .upsert({ id: ctx.ownerId, email, full_name: "owner" });
      const { error: tuErr } = await admin
        .from("tenant_users")
        .insert({
          tenant_id: ctx.tenant,
          user_id: ctx.ownerId,
          role: "owner",
          status: "active",
        });
      if (tuErr) throw tuErr;
      ctx.owner = await signIn(email);
      ctx.owner2 = await signIn(email);

      const st = await ctx.owner
        .from("stores")
        .insert({ name: "Centro" } as never)
        .select("id")
        .single();
      if (st.error || !st.data) throw st.error ?? new Error("store");
      const store = (st.data as unknown as { id: string }).id;

      const reg = await ctx.owner
        .from("cash_registers")
        .insert({ store_id: store, name: "Caja 1" } as never)
        .select("id")
        .single();
      if (reg.error || !reg.data) throw reg.error ?? new Error("register");
      ctx.register = (reg.data as unknown as { id: string }).id;

      const pr = await admin
        .from("products")
        .insert({
          tenant_id: ctx.tenant,
          name: `Libre ${STAMP}`,
          price: PRICE,
          cost: PRICE / 2,
          track_stock: false,
          stock: 0,
        } as never)
        .select("id")
        .single();
      if (pr.error || !pr.data) throw pr.error ?? new Error("product");
      ctx.product = (pr.data as unknown as { id: string }).id;
    }, 120_000);

    afterAll(async () => {
      const { admin } = ctx;
      if (!admin || !ctx.tenant) return;
      // audit_logs es inmutable (ADR-083): si el negocio no se puede borrar por
      // sus auditorías, queda (datos de prueba con sello único).
      await admin.from("tenants").delete().eq("id", ctx.tenant);
      for (const id of ctx.userIds) {
        await admin.from("users").delete().eq("id", id);
        await admin.auth.admin.deleteUser(id);
      }
    }, 60_000);

    it("1. turno A: una venta online y una offline (mixta) sincronizada antes del cierre", async () => {
      ctx.shiftA = await openShift(OPENING);

      const online = await rpc(ctx.owner, "create_sale", {
        p_items: [
          {
            product_id: ctx.product,
            quantity: 1,
            unit_price: PRICE,
            discount: 0,
          },
        ],
        p_payments: ONLINE,
        p_cash_shift_id: ctx.shiftA,
      });
      expect(online.error).toBeNull();

      const id = randomUUID();
      ctx.offlineBeforeSoldAt = new Date(
        Date.now() - 20 * 60_000,
      ).toISOString();
      const r = await sync(
        ctx.owner,
        id,
        offlineSale(ctx.shiftA, OFFLINE_MIXED_QTY, OFFLINE_MIXED),
        ctx.offlineBeforeSoldAt,
      );
      expect(r.error).toBeNull();
      const res = r.data as OfflineResult;
      expect(res).toMatchObject({
        status: "synced",
        duplicate: false,
        reasons: [],
      });
      ctx.offlineBefore = res.sale_id!;

      const [sale] = await rowsOf("sales", "id", ctx.offlineBefore);
      expect(sale).toMatchObject({
        status: "completed",
        cash_shift_id: ctx.shiftA,
        offline_client_id: id,
      });
      expect(Number(sale!.total)).toBe(PRICE * OFFLINE_MIXED_QTY);
      // created_at = sincronización; offline_sold_at = venta real (anterior).
      expect(new Date(String(sale!.offline_sold_at)).toISOString()).toBe(
        ctx.offlineBeforeSoldAt,
      );
      expect(new Date(String(sale!.created_at)).getTime()).toBeGreaterThan(
        new Date(ctx.offlineBeforeSoldAt).getTime(),
      );

      // Una fila de caja por pago, con su medio, en el turno A.
      const moves = await rowsOf(
        "cash_movements",
        "reference_id",
        ctx.offlineBefore,
      );
      expect(
        moves.every((m) => m.cash_shift_id === ctx.shiftA && m.type === "sale"),
      ).toBe(true);
      expect(
        moves.map((m) => [m.payment_method, Number(m.amount)]).sort(),
      ).toEqual(OFFLINE_MIXED.map((p) => [p.method, p.amount]).sort());
    });

    it("2. mismo client_sale_id desde dos dispositivos en paralelo: una sola venta", async () => {
      const id = randomUUID();
      const soldAt = new Date(Date.now() - 10 * 60_000).toISOString();
      const sale = offlineSale(ctx.shiftA, 1, OFFLINE_DUP);
      const [a, b] = await Promise.all([
        sync(ctx.owner, id, sale, soldAt),
        sync(ctx.owner2, id, sale, soldAt),
      ]);
      expect(a.error).toBeNull();
      expect(b.error).toBeNull();
      const ra = a.data as OfflineResult;
      const rb = b.data as OfflineResult;
      expect(ra.status).toBe("synced");
      expect(rb.status).toBe("synced");
      expect(ra.sale_id).toBeTruthy();
      expect(rb.sale_id).toBe(ra.sale_id);
      expect([ra, rb].filter((x) => x.duplicate)).toHaveLength(1);
      ctx.dupSale = ra.sale_id!;

      // Un reenvío posterior tampoco duplica.
      const again = await sync(ctx.owner, id, sale, soldAt);
      expect(again.data as OfflineResult).toMatchObject({
        duplicate: true,
        sale_id: ctx.dupSale,
      });

      const { count } = await ctx.admin
        .from("sales")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", ctx.tenant)
        .eq("offline_client_id", id);
      expect(count).toBe(1);
      const { count: inbox } = await ctx.admin
        .from("offline_sales")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", ctx.tenant)
        .eq("client_sale_id", id);
      expect(inbox).toBe(1);
      expect(
        await rowsOf("cash_movements", "reference_id", ctx.dupSale),
      ).toHaveLength(OFFLINE_DUP.length);
    });

    it("3. cierre del turno A: el Z incluye las offline sincronizadas, montos y medios cuadran", async () => {
      // Venta hecha offline DURANTE el turno A que todavía no se sincronizó.
      ctx.late = {
        id: randomUUID(),
        soldAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        sale: offlineSale(ctx.shiftA, 1, LATE),
      };

      const expected = expectedA();
      const r = await rpc(ctx.owner, "close_cash_shift", {
        p_shift_id: ctx.shiftA,
        p_closing_amount: expected,
      });
      expect(r.error).toBeNull();
      expect(Number(r.data)).toBe(0);

      const z = await zOf(ctx.shiftA);
      expect(Number(z.expected_amount)).toBe(expected);
      expect(Number(z.difference)).toBe(0);
      expect(Number(z.sales_count)).toBe(3);
      expect(Number(z.sales_total)).toBe(SHIFT_A_TOTAL);
      expect(Number(z.voids_count)).toBe(0);
      const breakdown = z.payment_breakdown as Record<string, number>;
      expect(Object.keys(breakdown).sort()).toEqual(["cash", "debit"]);
      expect(Number(breakdown.cash)).toBe(sum(SHIFT_A_PAYS, "cash"));
      expect(Number(breakdown.debit)).toBe(sum(SHIFT_A_PAYS, "debit"));
      const methods = (z.count_detail as { methods: Record<string, Row> })
        .methods;
      expect(Number(methods.cash!.expected)).toBe(expected);
      expect(Number(methods.debit!.expected)).toBe(sum(SHIFT_A_PAYS, "debit"));

      // Las dos offline están en el turno que se cerró.
      const offline = (
        await rowsOf("sales", "cash_shift_id", ctx.shiftA)
      ).filter((s) => s.offline_client_id);
      expect(offline.map((s) => s.id).sort()).toEqual(
        [ctx.offlineBefore, ctx.dupSale].sort(),
      );

      ctx.zA = z;
      ctx.zACount = (await rowsOf("sales", "cash_shift_id", ctx.shiftA)).length;
      ctx.zAMoves = (
        await rowsOf("cash_movements", "cash_shift_id", ctx.shiftA)
      ).length;
    });

    it("4. sincronizada DESPUÉS del cierre: queda en revisión y el Z cerrado no cambia", async () => {
      const r = await sync(
        ctx.owner,
        ctx.late.id,
        ctx.late.sale,
        ctx.late.soldAt,
      );
      // Sin error duro: el POS no reintenta para siempre y la venta no se pierde.
      expect(r.error).toBeNull();
      const res = r.data as OfflineResult;
      expect(res.status).toBe("needs_review");
      expect(res.sale_id).toBeNull();
      expect(res.reasons).toEqual(["sale_rejected"]);
      expect(res.error).toMatch(/shift_not_open/);
      ctx.lateRowId = res.id;

      // El Z es una foto: idéntico, y el turno A no ganó ventas ni movimientos.
      expect(await zOf(ctx.shiftA)).toEqual(ctx.zA);
      expect(await rowsOf("sales", "cash_shift_id", ctx.shiftA)).toHaveLength(
        ctx.zACount,
      );
      expect(
        await rowsOf("cash_movements", "cash_shift_id", ctx.shiftA),
      ).toHaveLength(ctx.zAMoves);
      const [shiftA] = await rowsOf("cash_shifts", "id", ctx.shiftA);
      expect(shiftA).toMatchObject({ status: "closed" });
      expect(Number(shiftA!.expected_amount)).toBe(expectedA());
      const { count } = await ctx.admin
        .from("sales")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", ctx.tenant)
        .eq("offline_client_id", ctx.late.id);
      expect(count).toBe(0);

      // Queda en la bandeja (lo que cuenta el health check de pendientes) y auditada.
      const [row] = await rowsOf("offline_sales", "id", ctx.lateRowId);
      expect(row).toMatchObject({
        status: "needs_review",
        cash_shift_id: ctx.shiftA,
        sale_id: null,
      });
      expect(new Date(String(row!.sold_at)).toISOString()).toBe(
        ctx.late.soldAt,
      );
      const { data: logs } = await ctx.admin
        .from("audit_logs")
        .select("id")
        .eq("tenant_id", ctx.tenant)
        .eq("action", "offline_sale_needs_review")
        .eq("entity_id", ctx.lateRowId);
      expect(logs).toHaveLength(1);

      // El reenvío del POS devuelve lo mismo, sin otro intento.
      const again = await sync(
        ctx.owner2,
        ctx.late.id,
        ctx.late.sale,
        ctx.late.soldAt,
      );
      expect(again.data as OfflineResult).toMatchObject({
        duplicate: true,
        status: "needs_review",
        sale_id: null,
      });
    });

    it("5. revisión: retry en el turno cerrado sigue en revisión; en un turno abierto entra en SU Z", async () => {
      const stay = await rpc(ctx.owner, "offline_sale_resolve", {
        p_id: ctx.lateRowId,
        p_action: "retry",
      });
      expect(stay.error).toBeNull();
      expect(stay.data as OfflineResult).toMatchObject({
        status: "needs_review",
        sale_id: null,
      });
      expect((stay.data as OfflineResult).error).toMatch(/shift_not_open/);
      expect(await zOf(ctx.shiftA)).toEqual(ctx.zA);

      // Turno B en la misma caja, con el fondo del cierre anterior.
      const openingB = Number(ctx.zA.closing_amount);
      ctx.shiftB = await openShift(openingB);
      const ok = await rpc(ctx.owner, "offline_sale_resolve", {
        p_id: ctx.lateRowId,
        p_action: "retry",
        p_cash_shift_id: ctx.shiftB,
      });
      expect(ok.error).toBeNull();
      const done = ok.data as OfflineResult;
      expect(done.status).toBe("synced");

      const [sale] = await rowsOf("sales", "id", done.sale_id!);
      expect(sale).toMatchObject({
        cash_shift_id: ctx.shiftB,
        offline_client_id: ctx.late.id,
        status: "completed",
      });
      // Contrato vigente: conserva la hora real, que es ANTERIOR a la apertura de B.
      expect(new Date(String(sale!.offline_sold_at)).toISOString()).toBe(
        ctx.late.soldAt,
      );
      const [shiftB] = await rowsOf("cash_shifts", "id", ctx.shiftB);
      expect(new Date(String(sale!.offline_sold_at)).getTime()).toBeLessThan(
        new Date(String(shiftB!.opened_at)).getTime(),
      );

      // El Z del turno A sigue intacto.
      expect(await zOf(ctx.shiftA)).toEqual(ctx.zA);
      expect(await rowsOf("sales", "cash_shift_id", ctx.shiftA)).toHaveLength(
        ctx.zACount,
      );

      const { count: pending } = await ctx.admin
        .from("offline_sales")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", ctx.tenant)
        .eq("status", "needs_review");
      expect(pending).toBe(0);

      // Cierre de B: la venta tardía está en el Z de B, con su medio.
      const expectedB = openingB + sum(LATE, "cash");
      const c = await rpc(ctx.owner, "close_cash_shift", {
        p_shift_id: ctx.shiftB,
        p_closing_amount: expectedB,
      });
      expect(c.error).toBeNull();
      expect(Number(c.data)).toBe(0);
      const zB = await zOf(ctx.shiftB);
      expect(Number(zB.sales_count)).toBe(1);
      expect(Number(zB.sales_total)).toBe(PRICE);
      expect(Number(zB.expected_amount)).toBe(expectedB);
      expect(zB.payment_breakdown).toEqual({ debit: sum(LATE, "debit") });
      expect(Number(zB.register_z_number)).toBe(
        Number(ctx.zA.register_z_number) + 1,
      );
    });
  },
);
