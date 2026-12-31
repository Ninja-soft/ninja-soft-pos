// @vitest-environment node
// =============================================================================
// SEC-69 (ADR-273): las policies RESTRICTIVE por sucursal de sales,
// cash_shifts, cash_movements y cash_z_closures usan internal_scope() (no
// is_internal()), y rls_internal_scope_leaks() también marca las RESTRICTIVE.
//
// - El cajero asignado a una sucursal sigue viendo sólo esa sucursal.
// - El staff interno no ve ventas ni turnos de otro negocio, con o sin el
//   header x-ninja-scope (las PERMISSIVE de sales / cash_shifts no abren otros
//   negocios y una RESTRICTIVE sólo recorta).
// - El staff interno sigue viendo las ventas de su propio negocio activo, con
//   y sin el header (user_allowed_store_ids() le da todas sus sucursales).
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

const STAMP = `sec69-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const INTERNAL = { "x-ninja-scope": "internal" };

type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  staffTenant: string;
  storeA: string;
  storeB: string;
  saleA: string;
  saleB: string;
  shiftB: string;
  staffSale: string;
  ownerId: string;
  cashierId: string;
  cashierEmail: string;
  staffEmail: string;
  userIds: string[];
};
const ctx = {} as Ctx;

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (
  c: SupabaseClient,
  fn: string,
  args: Record<string, unknown> = {},
) => c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

async function must<T>(
  p: PromiseLike<{ data: T | null; error: { message: string } | null }>,
): Promise<T> {
  const r = await p;
  if (r.error) throw new Error(r.error.message);
  return r.data as T;
}

async function signIn(
  email: string,
  headers?: Record<string, string>,
): Promise<SupabaseClient> {
  const client = createClient(URL_!, ANON!, {
    auth: { persistSession: false },
    ...(headers ? { global: { headers } } : {}),
  });
  const { error } = await client.auth.signInWithPassword({
    email,
    password: PASSWORD,
  });
  if (error) throw error;
  return client;
}

async function makeUser(
  email: string,
  appMeta: Record<string, unknown>,
  tenantId: string,
  role: string,
) {
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: appMeta,
  });
  if (error) throw error;
  const id = data.user!.id;
  ctx.userIds.push(id);
  await ctx.admin
    .from("users")
    .upsert({ id, email, full_name: email.split("@")[0] });
  await must(
    ctx.admin
      .from("tenant_users")
      .insert({ tenant_id: tenantId, user_id: id, role, status: "active" }),
  );
  return id;
}

async function ids(
  c: SupabaseClient,
  table: string,
  list: string[],
): Promise<string[]> {
  const { data, error } = await c.from(table).select("id").in("id", list);
  expect(error, table).toBeNull();
  return ((data ?? []) as { id: string }[]).map((r) => r.id).sort();
}

describe.skipIf(!enabled)(
  "SEC-69 · alcance por sucursal con internal_scope()",
  () => {
    beforeAll(async () => {
      ctx.admin = createClient(URL_!, SERVICE!, {
        auth: { persistSession: false },
      });
      ctx.userIds = [];

      const tenants = await must(
        ctx.admin
          .from("tenants")
          .insert([
            { name: `Sec69 ${STAMP}`, slug: `s69-${STAMP}`, status: "active" },
            {
              name: `Sec69 staff ${STAMP}`,
              slug: `s69s-${STAMP}`,
              status: "active",
            },
          ])
          .select("id, slug"),
      );
      const list = tenants as unknown as { id: string; slug: string }[];
      ctx.tenant = list.find((t) => t.slug === `s69-${STAMP}`)!.id;
      ctx.staffTenant = list.find((t) => t.slug === `s69s-${STAMP}`)!.id;

      await must(
        ctx.admin.from("subscription_addons").insert(
          ["multi_sucursal", "multi_caja"].map((key) => ({
            tenant_id: ctx.tenant,
            addon_key: key,
            status: "active",
            source: "granted",
          })),
        ),
      );

      const stores = await must(
        ctx.admin
          .from("stores")
          .insert([
            { tenant_id: ctx.tenant, name: "Centro" },
            { tenant_id: ctx.tenant, name: "Norte" },
          ])
          .select("id, name"),
      );
      const st = stores as unknown as { id: string; name: string }[];
      ctx.storeA = st.find((s) => s.name === "Centro")!.id;
      ctx.storeB = st.find((s) => s.name === "Norte")!.id;

      const sales = await must(
        ctx.admin
          .from("sales")
          .insert([
            {
              tenant_id: ctx.tenant,
              store_id: ctx.storeA,
              number: 1,
              subtotal: 100,
              total: 100,
              status: "completed",
            },
            {
              tenant_id: ctx.tenant,
              store_id: ctx.storeB,
              number: 2,
              subtotal: 200,
              total: 200,
              status: "completed",
            },
          ])
          .select("id, number"),
      );
      const sl = sales as unknown as { id: string; number: number }[];
      ctx.saleA = sl.find((s) => Number(s.number) === 1)!.id;
      ctx.saleB = sl.find((s) => Number(s.number) === 2)!.id;

      ctx.ownerId = await makeUser(
        `owner-${STAMP}@test.local`,
        { current_tenant_id: ctx.tenant },
        ctx.tenant,
        "owner",
      );
      const reg = await must(
        ctx.admin
          .from("cash_registers")
          .insert({
            tenant_id: ctx.tenant,
            store_id: ctx.storeB,
            name: "Caja N1",
          })
          .select("id")
          .single(),
      );
      const shift = await must(
        ctx.admin
          .from("cash_shifts")
          .insert({
            tenant_id: ctx.tenant,
            store_id: ctx.storeB,
            cash_register_id: (reg as unknown as { id: string }).id,
            opening_amount: 0,
            opened_by: ctx.ownerId,
          })
          .select("id")
          .single(),
      );
      ctx.shiftB = (shift as unknown as { id: string }).id;

      const staffStore = await must(
        ctx.admin
          .from("stores")
          .insert({ tenant_id: ctx.staffTenant, name: "Propia" })
          .select("id")
          .single(),
      );
      const staffSale = await must(
        ctx.admin
          .from("sales")
          .insert({
            tenant_id: ctx.staffTenant,
            store_id: (staffStore as unknown as { id: string }).id,
            number: 1,
            subtotal: 50,
            total: 50,
            status: "completed",
          })
          .select("id")
          .single(),
      );
      ctx.staffSale = (staffSale as unknown as { id: string }).id;

      ctx.cashierEmail = `caj-${STAMP}@test.local`;
      ctx.cashierId = await makeUser(
        ctx.cashierEmail,
        { current_tenant_id: ctx.tenant },
        ctx.tenant,
        "cashier",
      );
      const assign = await rpc(ctx.admin, "staff_assign_on_invite", {
        p_tenant: ctx.tenant,
        p_actor: ctx.ownerId,
        p_user: ctx.cashierId,
        p_store_ids: [ctx.storeA],
        p_role: null,
      });
      if (assign.error) throw new Error(assign.error.message);

      // Staff interno con su propio negocio activo (no el del cliente).
      ctx.staffEmail = `staff-${STAMP}@test.local`;
      await makeUser(
        ctx.staffEmail,
        {
          is_internal: true,
          internal_level: "admin",
          current_tenant_id: ctx.staffTenant,
        },
        ctx.staffTenant,
        "owner",
      );
    }, 120_000);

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
      await admin
        .from("audit_logs")
        .delete()
        .in("tenant_id", [ctx.tenant, ctx.staffTenant]);
      await admin
        .from("tenants")
        .delete()
        .in("id", [ctx.tenant, ctx.staffTenant]);
      for (const id of ctx.userIds) {
        await admin.from("users").delete().eq("id", id);
        await admin.auth.admin.deleteUser(id);
      }
    }, 60_000);

    it("el cajero de una sucursal ve sólo las ventas y turnos de su sucursal", async () => {
      const cashier = await signIn(ctx.cashierEmail);
      expect(await ids(cashier, "sales", [ctx.saleA, ctx.saleB])).toEqual([
        ctx.saleA,
      ]);
      expect(await ids(cashier, "cash_shifts", [ctx.shiftB])).toEqual([]);
    });

    it("staff interno sin el header del panel interno no ve ventas ni turnos del cliente", async () => {
      const panel = await signIn(ctx.staffEmail);
      expect(await ids(panel, "sales", [ctx.saleA, ctx.saleB])).toEqual([]);
      expect(await ids(panel, "cash_shifts", [ctx.shiftB])).toEqual([]);
    });

    it("staff interno con el header tampoco ve ventas ni turnos de otro negocio", async () => {
      const internal = await signIn(ctx.staffEmail, INTERNAL);
      expect(await ids(internal, "sales", [ctx.saleA, ctx.saleB])).toEqual([]);
      expect(await ids(internal, "cash_shifts", [ctx.shiftB])).toEqual([]);
    });

    it("staff interno sigue viendo las ventas de su propio negocio", async () => {
      const panel = await signIn(ctx.staffEmail);
      expect(await ids(panel, "sales", [ctx.staffSale])).toEqual([
        ctx.staffSale,
      ]);
      const internal = await signIn(ctx.staffEmail, INTERNAL);
      expect(await ids(internal, "sales", [ctx.staffSale])).toEqual([
        ctx.staffSale,
      ]);
    });

    it("guards de RLS en 0, con las RESTRICTIVE incluidas (ADR-052, ADR-273)", async () => {
      for (const fn of [
        "rls_internal_scope_leaks",
        "rls_bare_current_tenant_policies",
        "rls_policies_without_initplan",
      ]) {
        const { data, error } = await rpc(ctx.admin, fn);
        expect(error, fn).toBeNull();
        expect(data, fn).toEqual([]);
      }
    });
  },
);
