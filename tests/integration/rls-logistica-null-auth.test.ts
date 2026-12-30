// @vitest-environment node
// =============================================================================
// Logística · autorización NULL-safe (20270207310000). Hoja de ruta SIN
// acompañante: otro Repartidor del mismo negocio (logistics.deliver, sin
// logistics.view) no ve la hoja ni sus renglones, ni manda posiciones; el
// Repartidor de la hoja y quien tiene logistics.view siguen igual.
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

const STAMP = `nullauth-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const DRIVER_ROLE = "00000000-0000-4000-8000-0000000000a7";

type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  owner: SupabaseClient;
  driverA: SupabaseClient;
  driverB: SupabaseClient;
  driverAId: string;
  userIds: string[];
  route: string;
};
const ctx = {} as Ctx;

async function makeUser(
  admin: SupabaseClient,
  email: string,
  tenantId: string,
  role: string,
  roleId: string | null = null,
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
    .insert({
      tenant_id: tenantId,
      user_id: id,
      role,
      status: "active",
      role_id: roleId,
    });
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

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (
  c: SupabaseClient,
  fn: string,
  args: Record<string, unknown> = {},
) => c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;
const point = () => [
  {
    id: crypto.randomUUID(),
    t: new Date(Date.now() - 30_000).toISOString(),
    lat: -34.41,
    lng: -58.58,
    acc: 10,
  },
];

describe.skipIf(!enabled)(
  "Logística · autorización NULL-safe en hojas sin acompañante (RPC reales)",
  () => {
    beforeAll(async () => {
      const admin = createClient(URL_!, SERVICE!, {
        auth: { persistSession: false },
      });
      ctx.admin = admin;
      ctx.userIds = [];
      const t = await admin
        .from("tenants")
        .insert({
          name: `NullAuth ${STAMP}`,
          slug: `n-${STAMP}`,
          status: "active",
        })
        .select("id")
        .single();
      if (t.error || !t.data) throw t.error ?? new Error("tenant");
      ctx.tenant = (t.data as { id: string }).id;
      const { error: addonErr } = await admin
        .from("subscription_addons")
        .insert(
          [
            "pedidos_despacho",
            "entregas_remitos",
            "direcciones_geo",
            "reparto_propio",
          ].map((key) => ({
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
      const a = await makeUser(
        admin,
        `chofer-a-${STAMP}@test.local`,
        ctx.tenant,
        "cashier",
        DRIVER_ROLE,
      );
      const b = await makeUser(
        admin,
        `chofer-b-${STAMP}@test.local`,
        ctx.tenant,
        "cashier",
        DRIVER_ROLE,
      );
      Object.assign(ctx, {
        owner: owner.client,
        driverA: a.client,
        driverB: b.client,
        driverAId: a.id,
      });
      ctx.userIds.push(owner.id, a.id, b.id);

      const st = await owner.client
        .from("stores")
        .insert({ name: "Centro" } as never)
        .select("id")
        .single();
      if (st.error || !st.data) throw st.error ?? new Error("store");
      const store = (st.data as unknown as { id: string }).id;

      // Hoja en curso del Repartidor A, sin acompañante (helper_user_id null).
      const r = (await admin
        .from("delivery_routes" as never)
        .insert({
          tenant_id: ctx.tenant,
          number: 1,
          store_id: store,
          service_date: new Date().toISOString().slice(0, 10),
          driver_user_id: a.id,
          helper_user_id: null,
          status: "en_curso",
          started_at: new Date(Date.now() - 60 * 60_000).toISOString(),
        } as never)
        .select("id")
        .single()) as unknown as {
        data: { id: string } | null;
        error: Error | null;
      };
      if (r.error || !r.data) throw r.error ?? new Error("route");
      ctx.route = r.data.id;
    }, 120_000);

    afterAll(async () => {
      const { admin } = ctx;
      if (!admin || !ctx.tenant) return;
      for (const t of [
        "route_positions_last",
        "route_alerts",
        "route_positions",
        "route_stops",
        "delivery_routes",
        "route_tracking_settings",
      ]) {
        await admin
          .from(t as never)
          .delete()
          .eq("tenant_id", ctx.tenant);
      }
      await admin
        .from("notifications")
        .delete()
        .eq("target_tenant_id", ctx.tenant);
      await admin
        .from("subscription_addons")
        .delete()
        .eq("tenant_id", ctx.tenant);
      await admin.from("tenants").delete().eq("id", ctx.tenant);
      for (const id of ctx.userIds) {
        await admin.from("users").delete().eq("id", id);
        await admin.auth.admin.deleteUser(id);
      }
    }, 60_000);

    it("otro Repartidor del negocio no ve la hoja, sus renglones ni manda posiciones", async () => {
      const detail = await rpc(ctx.driverB, "route_detail", {
        p_route: ctx.route,
      });
      expect(detail.error?.message).toMatch(/forbidden_capability/);
      expect(detail.data).toBeNull();
      const items = await rpc(ctx.driverB, "route_items", {
        p_route: ctx.route,
      });
      expect(items.error?.message).toMatch(/forbidden_capability/);
      expect(items.data).toBeNull();
      const push = await rpc(ctx.driverB, "route_positions_push", {
        p_route: ctx.route,
        p_points: point(),
      });
      expect(push.error?.message).toMatch(/forbidden_capability/);
      const { count } = await ctx.admin
        .from("route_positions" as never)
        .select("id", { count: "exact", head: true })
        .eq("route_id", ctx.route);
      expect(count).toBe(0);
    });

    it("el Repartidor de la hoja sigue viéndola y mandando posiciones", async () => {
      const detail = await rpc(ctx.driverA, "route_detail", {
        p_route: ctx.route,
      });
      expect(detail.error).toBeNull();
      expect((detail.data as { route: { id: string } }).route.id).toBe(
        ctx.route,
      );
      const items = await rpc(ctx.driverA, "route_items", {
        p_route: ctx.route,
      });
      expect(items.error).toBeNull();
      expect(items.data).toMatchObject({ route_id: ctx.route });
      const push = await rpc(ctx.driverA, "route_positions_push", {
        p_route: ctx.route,
        p_points: point(),
      });
      expect(push.error).toBeNull();
      expect(push.data).toMatchObject({ ok: true, accepted: 1 });
    });

    it("quien tiene logistics.view (dueño) sigue viendo la hoja y sus renglones", async () => {
      const detail = await rpc(ctx.owner, "route_detail", {
        p_route: ctx.route,
      });
      expect(detail.error).toBeNull();
      expect(
        (detail.data as { route: { id: string }; helper: unknown }).route.id,
      ).toBe(ctx.route);
      const items = await rpc(ctx.owner, "route_items", { p_route: ctx.route });
      expect(items.error).toBeNull();
      expect(items.data).toMatchObject({ route_id: ctx.route });
    });
  },
);
