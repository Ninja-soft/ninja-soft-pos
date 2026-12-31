// @vitest-environment node
// =============================================================================
// OPS-63 (ADR-277): payments.store_id denormalizada desde la venta y
// payments_branch_scope sobre la columna (sin el exists sobre sales).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
//
// Escenario: negocio con Centro, Norte y Sur; un dueño (vende en Centro) y un
// cajero con base en Norte (vende en Norte).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `ops63-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  owner: SupabaseClient;
  cashier: SupabaseClient;
  cashierId: string;
  userIds: string[];
  product: string;
  centro: string;
  norte: string;
  sur: string;
  saleCentro: string;
  saleNorte: string;
};
const ctx = {} as Ctx;

async function makeUser(
  admin: SupabaseClient,
  email: string,
  tenantId: string,
  role: string,
) {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  await admin
    .from("users")
    .upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await admin
    .from("tenant_users")
    .insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, {
    auth: { persistSession: false },
  });
  const { error: sErr } = await client.auth.signInWithPassword({
    email,
    password: PASSWORD,
  });
  if (sErr) throw sErr;
  return { id, client };
}

const rpc = (
  c: SupabaseClient,
  fn: string,
  args: Record<string, unknown> = {},
) =>
  c.rpc(fn as never, args as never) as unknown as Promise<{
    data: unknown;
    error: { message: string } | null;
  }>;

const ITEM = (product: string) => [
  { product_id: product, quantity: 1, unit_price: 100, discount: 0 },
];
const CASH = [{ method: "cash", amount: 100 }];

type PayRow = { id: string; sale_id: string; store_id: string | null };

async function paymentsOf(
  c: SupabaseClient,
  saleId?: string,
): Promise<PayRow[]> {
  let q = c.from("payments" as never).select("id, sale_id, store_id");
  if (saleId) q = q.eq("sale_id", saleId);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as PayRow[];
}

describe.skipIf(!enabled)(
  "OPS-63 · payments.store_id y payments_branch_scope (ADR-277)",
  () => {
    beforeAll(async () => {
      const admin = createClient(URL_!, SERVICE!, {
        auth: { persistSession: false },
      });
      ctx.admin = admin;
      ctx.userIds = [];

      const { data: t, error: tErr } = await admin
        .from("tenants")
        .insert({
          name: `OPS63 ${STAMP}`,
          slug: `p-${STAMP}`,
          status: "active",
        })
        .select("id")
        .single();
      if (tErr || !t) throw tErr ?? new Error("tenant");
      ctx.tenant = t.id;

      const { error: addonErr } = await admin
        .from("subscription_addons")
        .insert(
          ["multi_sucursal", "multi_caja"].map((key) => ({
            tenant_id: ctx.tenant,
            addon_key: key,
            status: "active",
            source: "granted",
          })),
        );
      if (addonErr) throw addonErr;

      const owner = await makeUser(
        admin,
        `owner-${STAMP}@test.local`,
        ctx.tenant,
        "owner",
      );
      const cashier = await makeUser(
        admin,
        `cajero-${STAMP}@test.local`,
        ctx.tenant,
        "cashier",
      );
      ctx.owner = owner.client;
      ctx.cashier = cashier.client;
      ctx.cashierId = cashier.id;
      ctx.userIds.push(owner.id, cashier.id);

      const { data: prod, error: pErr } = await admin
        .from("products")
        .insert({
          tenant_id: ctx.tenant,
          name: `Producto ${STAMP}`,
          price: 100,
          cost: 60,
          stock: 50,
        })
        .select("id")
        .single();
      if (pErr || !prod) throw pErr ?? new Error("product");
      ctx.product = prod.id;

      const ids: Record<string, string> = {};
      for (const name of ["Centro", "Norte", "Sur"]) {
        const r = await owner.client
          .from("stores")
          .insert({ name } as never)
          .select("id")
          .single();
        if (r.error || !r.data) throw r.error ?? new Error(name);
        ids[name] = (r.data as unknown as { id: string }).id;
      }
      ctx.centro = ids.Centro!;
      ctx.norte = ids.Norte!;
      ctx.sur = ids.Sur!;

      const regs = await owner.client
        .from("cash_registers")
        .insert([
          { store_id: ctx.centro, name: "Caja 1" },
          { store_id: ctx.norte, name: "Caja 1" },
        ] as never)
        .select("id, store_id");
      if (regs.error || !regs.data) throw regs.error ?? new Error("cajas");
      const list = regs.data as unknown as { id: string; store_id: string }[];
      const cajaCentro = list.find((r) => r.store_id === ctx.centro)!.id;
      const cajaNorte = list.find((r) => r.store_id === ctx.norte)!.id;

      const s = await rpc(owner.client, "staff_branch_schedule", {
        p_store_id: ctx.norte,
        p_kind: "home",
        p_user_id: ctx.cashierId,
        p_reason: "Base Norte",
      });
      if (s.error) throw new Error(s.error.message);

      const a = await rpc(owner.client, "open_cash_shift", {
        p_register_id: cajaCentro,
        p_opening_amount: 0,
      });
      if (a.error) throw new Error(a.error.message);
      const b = await rpc(cashier.client, "open_cash_shift", {
        p_register_id: cajaNorte,
        p_opening_amount: 0,
      });
      if (b.error) throw new Error(b.error.message);

      const sc = await rpc(owner.client, "create_sale", {
        p_items: ITEM(ctx.product),
        p_payments: CASH,
        p_cash_shift_id: a.data,
      });
      if (sc.error) throw new Error(sc.error.message);
      ctx.saleCentro = (sc.data as { sale_id: string }).sale_id;
      const sn = await rpc(cashier.client, "create_sale", {
        p_items: ITEM(ctx.product),
        p_payments: CASH,
        p_cash_shift_id: b.data,
      });
      if (sn.error) throw new Error(sn.error.message);
      ctx.saleNorte = (sn.data as { sale_id: string }).sale_id;
    }, 150_000);

    afterAll(async () => {
      const { admin } = ctx;
      if (!admin || !ctx.tenant) return;
      await admin
        .from("staff_branch_assignments")
        .delete()
        .eq("tenant_id", ctx.tenant);
      await admin
        .from("subscription_addons")
        .delete()
        .eq("tenant_id", ctx.tenant);
      await admin.from("audit_logs").delete().eq("tenant_id", ctx.tenant);
      await admin.from("tenants").delete().eq("id", ctx.tenant);
      for (const id of ctx.userIds) {
        await admin.from("users").delete().eq("id", id);
        await admin.auth.admin.deleteUser(id);
      }
    }, 60_000);

    it("create_sale deja en cada cobro la sucursal de su venta", async () => {
      const centro = await paymentsOf(ctx.admin, ctx.saleCentro);
      const norte = await paymentsOf(ctx.admin, ctx.saleNorte);
      expect(centro.length).toBeGreaterThan(0);
      expect(norte.length).toBeGreaterThan(0);
      expect(centro.every((p) => p.store_id === ctx.centro)).toBe(true);
      expect(norte.every((p) => p.store_id === ctx.norte)).toBe(true);
    });

    it("el cajero de Norte ve sus cobros y no los de Centro, ni pidiéndolos directo", async () => {
      const mine = await paymentsOf(ctx.cashier);
      const sales = new Set(mine.map((p) => p.sale_id));
      expect(sales.has(ctx.saleNorte)).toBe(true);
      expect(sales.has(ctx.saleCentro)).toBe(false);
      expect(mine.every((p) => p.store_id === ctx.norte)).toBe(true);
      expect(await paymentsOf(ctx.cashier, ctx.saleCentro)).toEqual([]);
      const { data } = await ctx.cashier
        .from("payments" as never)
        .select("id")
        .eq("store_id", ctx.centro);
      expect(data ?? []).toEqual([]);
    });

    it("el dueño ve los cobros de todas las sucursales", async () => {
      const all = new Set((await paymentsOf(ctx.owner)).map((p) => p.sale_id));
      expect(all.has(ctx.saleCentro) && all.has(ctx.saleNorte)).toBe(true);
    });

    it("store_id no se puede fijar a mano: el trigger lo vuelve a tomar de la venta", async () => {
      const [p] = await paymentsOf(ctx.admin, ctx.saleNorte);
      // Por REST (dueño, policy FOR ALL): o la rechaza o queda la sucursal de la venta.
      await ctx.owner
        .from("payments" as never)
        .update({ store_id: ctx.sur } as never)
        .eq("id", p!.id);
      // Como service_role tampoco.
      const { error } = await ctx.admin
        .from("payments" as never)
        .update({ store_id: ctx.sur } as never)
        .eq("id", p!.id);
      expect(error).toBeNull();
      const [after] = await paymentsOf(ctx.admin, ctx.saleNorte);
      expect(after!.store_id).toBe(ctx.norte);
    });

    it("si cambia la sucursal de la venta, sus cobros la siguen", async () => {
      const move = async (store: string) => {
        const { error } = await ctx.admin
          .from("sales")
          .update({ store_id: store } as never)
          .eq("id", ctx.saleCentro);
        expect(error).toBeNull();
      };
      await move(ctx.sur);
      try {
        const moved = await paymentsOf(ctx.admin, ctx.saleCentro);
        expect(moved.every((p) => p.store_id === ctx.sur)).toBe(true);
      } finally {
        await move(ctx.centro);
      }
      const back = await paymentsOf(ctx.admin, ctx.saleCentro);
      expect(back.every((p) => p.store_id === ctx.centro)).toBe(true);
    });

    it("los guardarraíles de RLS siguen en cero", async () => {
      for (const fn of [
        "rls_internal_scope_leaks",
        "rls_policies_without_initplan",
        "rls_bare_current_tenant_policies",
      ]) {
        const { data, error } = await ctx.admin.rpc(fn as never);
        expect(error, fn).toBeNull();
        expect(data, fn).toEqual([]);
      }
      // rls_multiple_permissive_policies tiene allowlist propia (SEC-20): acá,
      // que payments no aparezca.
      const { data, error } = await ctx.admin.rpc(
        "rls_multiple_permissive_policies" as never,
      );
      expect(error).toBeNull();
      expect(
        ((data ?? []) as { tablename: string }[]).filter(
          (r) => r.tablename === "payments",
        ),
      ).toEqual([]);
    });
  },
);
