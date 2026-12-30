// @vitest-environment node
// =============================================================================
// SEC-20 (ADR-266): policies PERMISSIVE consolidadas
// (migración 20270208200000_sec20_policies_consolidadas).
//   · coupons, delivery_zones, menus, menu_windows, product_menus: el dueño
//     de A lee y escribe lo suyo, no lo de B; el cajero lee y no escribe; el
//     staff interno no ve nada (nunca tuvo acceso directo); anon tampoco.
//   · Cobranza de la plataforma (tenant_billing_terms, platform_charges,
//     platform_charge_lines, platform_documents): el dueño ve lo suyo, el
//     cajero y el otro negocio no; el staff con el header del panel interno ve
//     los dos negocios (sin header, nada); platform_documents exige además el
//     permiso Cobranzas.
//   · appointments: un usuario de A ya no ve turnos de B (la policy
//     appointments_staff_own_select había quedado PERMISSIVE) y
//     pos_settings.staff_sees_own_only vuelve a filtrar al staff.
//   · Catálogo: ninguna tabla de public con 2+ PERMISSIVE para el mismo rol y
//     comando (fuera de la allowlist) y los guardarraíles de RLS en 0.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `sec20-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PV = 8000 + Math.floor(Math.random() * 900);

// Tablas con 2+ PERMISSIVE para el mismo rol y comando que se aceptan a
// propósito (ADR-266). Vacía: si aparece una, se consolida o se documenta acá.
const MULTIPLE_PERMISSIVE_ALLOWLIST: string[] = [];

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (
  c: SupabaseClient,
  fn: string,
  args: Record<string, unknown> = {},
) => c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

type Row = { id: string; tenant_id: string };

const ctx = {} as {
  admin: SupabaseClient;
  anon: SupabaseClient;
  tenantA: string;
  tenantB: string;
  userIds: string[];
  ownerA: SupabaseClient;
  cashierA: SupabaseClient;
  cashierAId: string;
  ownerB: SupabaseClient;
  support: SupabaseClient;
  supportPlain: SupabaseClient;
  cobranzas: SupabaseClient;
  noTenant: SupabaseClient;
  rows: Record<string, { a: string; b: string }>;
  apptMine: string;
  apptOther: string;
  apptFree: string;
};

async function signIn(
  email: string,
  internalScope: boolean,
): Promise<SupabaseClient> {
  const client = createClient(URL_!, ANON!, {
    auth: { persistSession: false },
    ...(internalScope
      ? { global: { headers: { "x-ninja-scope": "internal" } } }
      : {}),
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
  membership?: { tenantId: string; role: string },
): Promise<string> {
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: appMeta,
  });
  if (error) throw error;
  const id = data.user!.id;
  await ctx.admin
    .from("users")
    .upsert({ id, email, full_name: email.split("@")[0] });
  const level = appMeta.internal_level as string | undefined;
  if (level)
    await ctx.admin
      .from("users")
      .update({ internal_level: level })
      .eq("id", id);
  if (membership) {
    const { error: mErr } = await ctx.admin.from("tenant_users").insert({
      tenant_id: membership.tenantId,
      user_id: id,
      role: membership.role,
      status: "active",
    });
    if (mErr) throw mErr;
  }
  ctx.userIds.push(id);
  return id;
}

async function makeTenant(suffix: string): Promise<string> {
  const { data, error } = await ctx.admin
    .from("tenants")
    .insert({
      name: `SEC-20 ${suffix} ${STAMP}`,
      slug: `${STAMP}-${suffix}`,
      status: "active",
      industry: "restaurante",
    })
    .select("id")
    .single();
  if (error) throw error;
  return (data as { id: string }).id;
}

async function insertRow(
  table: string,
  row: Record<string, unknown>,
  key = "id",
): Promise<string> {
  const { data, error } = await ctx.admin
    .from(table as never)
    .insert(row as never)
    .select(key)
    .single();
  if (error) throw new Error(`${table}: ${error.message}`);
  return (data as unknown as Record<string, string>)[key]!;
}

async function makeCharge(tenant: string, key: string): Promise<string> {
  const { data, error } = await rpc(ctx.admin, "platform_create_charge", {
    p_tenant: tenant,
    p_sub: null,
    p_kind: "one_off",
    p_description: "Cuota de prueba",
    p_start: null,
    p_end: null,
    p_due: new Date().toISOString().slice(0, 10),
    p_lines: [
      {
        source: "manual",
        description: "Cuota de prueba",
        amount_cents: 500000,
      },
    ],
    p_key: key,
    p_actor: null,
    p_source: "staff",
    p_reason: "Cargo de prueba",
  });
  if (error) throw new Error(error.message);
  return data as string;
}

let nro = Math.floor(Math.random() * 1_000_000) + 1;
async function insertDoc(
  tenant: string,
  charge: string,
  key: string,
): Promise<string> {
  return insertRow("platform_documents", {
    tenant_id: tenant,
    kind: "invoice",
    charge_id: charge,
    total_cents: 500000,
    net_cents: 413223,
    iva_cents: 86777,
    letter: "B",
    cbte_tipo: 6,
    environment: "produccion",
    pto_vta: PV,
    idempotency_key: key,
    cbte_nro: nro++,
    issue_date: new Date().toISOString().slice(0, 10),
    cae: "75123456789012",
    status: "approved",
  });
}

// Ids visibles para `c` entre los dos de la tabla.
async function visible(
  c: SupabaseClient,
  table: string,
  ids: string[],
  col = "id",
): Promise<string[]> {
  const { data } = await c
    .from(table as never)
    .select(col)
    .in(col, ids);
  return ((data ?? []) as unknown as Record<string, string>[])
    .map((r) => r[col]!)
    .sort();
}

describe.skipIf(!enabled)("SEC-20 · policies PERMISSIVE consolidadas", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, {
      auth: { persistSession: false },
    });
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.rows = {};
    ctx.tenantA = await makeTenant("a");
    ctx.tenantB = await makeTenant("b");

    await makeUser(
      `owner-a-${STAMP}@test.local`,
      { current_tenant_id: ctx.tenantA },
      { tenantId: ctx.tenantA, role: "owner" },
    );
    ctx.cashierAId = await makeUser(
      `cashier-a-${STAMP}@test.local`,
      { current_tenant_id: ctx.tenantA },
      { tenantId: ctx.tenantA, role: "cashier" },
    );
    await makeUser(
      `owner-b-${STAMP}@test.local`,
      { current_tenant_id: ctx.tenantB },
      { tenantId: ctx.tenantB, role: "owner" },
    );
    await makeUser(`support-${STAMP}@test.local`, {
      is_internal: true,
      internal_level: "support",
    });
    const cobId = await makeUser(`cob-${STAMP}@test.local`, {
      is_internal: true,
      internal_level: "support",
    });
    await ctx.admin
      .from("platform_staff_permissions" as never)
      .insert({ user_id: cobId, permission: "cobranzas" } as never);
    await makeUser(`nadie-${STAMP}@test.local`, {});

    // Catálogo gastronómico y cupones de los dos negocios.
    for (const [key, t] of [
      ["a", ctx.tenantA],
      ["b", ctx.tenantB],
    ] as const) {
      const product = await insertRow("products", {
        tenant_id: t,
        name: `Milanesa ${STAMP}`,
        price: 1000,
      });
      const menu = await insertRow("menus", {
        tenant_id: t,
        name: `Almuerzo ${STAMP}`,
      });
      const rows: Record<string, string> = {
        coupons: await insertRow("coupons", {
          tenant_id: t,
          code: `SEC20${key.toUpperCase()}${STAMP.slice(-4)}`,
          discount_type: "percent",
          discount_value: 10,
        }),
        delivery_zones: await insertRow("delivery_zones", {
          tenant_id: t,
          name: `Centro ${STAMP}`,
        }),
        menus: menu,
        menu_windows: await insertRow("menu_windows", {
          tenant_id: t,
          menu_id: menu,
          weekday: 1,
          start_min: 720,
          end_min: 900,
        }),
        // PK compuesta (product_id, menu_id): se identifica por el producto.
        product_menus: await insertRow(
          "product_menus",
          { tenant_id: t, product_id: product, menu_id: menu },
          "product_id",
        ),
      };
      for (const [table, id] of Object.entries(rows)) {
        ctx.rows[table] = {
          ...(ctx.rows[table] ?? { a: "", b: "" }),
          [key]: id,
        };
      }
    }

    // Cobranza de la plataforma.
    for (const [key, t] of [
      ["a", ctx.tenantA],
      ["b", ctx.tenantB],
    ] as const) {
      await ctx.admin
        .from("tenant_billing_terms" as never)
        .upsert({ tenant_id: t, billing_mode: "account" } as never, {
          onConflict: "tenant_id",
        });
      const charge = await makeCharge(t, `${STAMP}:${key}`);
      const doc = await insertDoc(t, charge, `${STAMP}:inv-${key}`);
      ctx.rows.platform_charges = {
        ...(ctx.rows.platform_charges ?? { a: "", b: "" }),
        [key]: charge,
      };
      ctx.rows.platform_documents = {
        ...(ctx.rows.platform_documents ?? { a: "", b: "" }),
        [key]: doc,
      };
    }

    // Turnos: en A uno del profesional del cajero, uno de otro y uno sin
    // profesional; en B uno sin profesional.
    const mine = await insertRow("professionals", {
      tenant_id: ctx.tenantA,
      name: `Caja ${STAMP}`,
      user_id: ctx.cashierAId,
    });
    const other = await insertRow("professionals", {
      tenant_id: ctx.tenantA,
      name: `Otro ${STAMP}`,
    });
    const appt = (tenant: string, professional: string | null) =>
      insertRow("appointments", {
        tenant_id: tenant,
        professional_id: professional,
        service_name: "Corte",
        service_price: 1000,
        starts_at: new Date(Date.now() + 86_400_000).toISOString(),
      });
    ctx.apptMine = await appt(ctx.tenantA, mine);
    ctx.apptOther = await appt(ctx.tenantA, other);
    ctx.apptFree = await appt(ctx.tenantA, null);
    ctx.rows.appointments = {
      a: ctx.apptFree,
      b: await appt(ctx.tenantB, null),
    };

    ctx.ownerA = await signIn(`owner-a-${STAMP}@test.local`, false);
    ctx.cashierA = await signIn(`cashier-a-${STAMP}@test.local`, false);
    ctx.ownerB = await signIn(`owner-b-${STAMP}@test.local`, false);
    ctx.support = await signIn(`support-${STAMP}@test.local`, true);
    ctx.supportPlain = await signIn(`support-${STAMP}@test.local`, false);
    ctx.cobranzas = await signIn(`cob-${STAMP}@test.local`, true);
    ctx.noTenant = await signIn(`nadie-${STAMP}@test.local`, false);
  }, 180_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    for (const id of ctx.userIds ?? []) {
      try {
        await ctx.admin
          .from("platform_staff_permissions" as never)
          .delete()
          .eq("user_id", id);
        await ctx.admin.from("tenant_users").delete().eq("user_id", id);
        await ctx.admin.auth.admin.deleteUser(id);
      } catch {
        /* best effort */
      }
    }
  }, 120_000);

  const both = (t: string) => [ctx.rows[t]!.a, ctx.rows[t]!.b].sort();

  it.each([
    "coupons",
    "delivery_zones",
    "menus",
    "menu_windows",
    "product_menus",
  ])("%s: cada negocio lee lo suyo; staff interno y anon, nada", async (t) => {
    const ids = both(t);
    const col = t === "product_menus" ? "product_id" : "id";
    expect(await visible(ctx.ownerA, t, ids, col)).toEqual([ctx.rows[t]!.a]);
    expect(await visible(ctx.cashierA, t, ids, col)).toEqual([ctx.rows[t]!.a]);
    expect(await visible(ctx.ownerB, t, ids, col)).toEqual([ctx.rows[t]!.b]);
    expect(await visible(ctx.support, t, ids, col)).toEqual([]);
    expect(await visible(ctx.supportPlain, t, ids, col)).toEqual([]);
    expect(await visible(ctx.noTenant, t, ids, col)).toEqual([]);
    expect(await visible(ctx.anon, t, ids, col)).toEqual([]);
  });

  it("delivery_zones: el dueño escribe en su negocio; el cajero y el otro negocio no", async () => {
    const ins = await ctx.ownerA
      .from("delivery_zones" as never)
      .insert({ tenant_id: ctx.tenantA, name: `Norte ${STAMP}` } as never)
      .select("id")
      .single();
    expect(ins.error).toBeNull();
    const id = (ins.data as unknown as { id: string }).id;

    const intoB = await ctx.ownerA
      .from("delivery_zones" as never)
      .insert({ tenant_id: ctx.tenantB, name: `Ajena ${STAMP}` } as never);
    expect(intoB.error).not.toBeNull();
    const byCashier = await ctx.cashierA
      .from("delivery_zones" as never)
      .insert({ tenant_id: ctx.tenantA, name: `Caja ${STAMP}` } as never);
    expect(byCashier.error).not.toBeNull();

    // update / delete: sobre lo ajeno o sin rol no tocan filas.
    const updB = await ctx.ownerA
      .from("delivery_zones" as never)
      .update({ name: "x" } as never)
      .eq("id", ctx.rows.delivery_zones!.b)
      .select("id");
    expect(updB.data ?? []).toEqual([]);
    const updCashier = await ctx.cashierA
      .from("delivery_zones" as never)
      .update({ name: "x" } as never)
      .eq("id", id)
      .select("id");
    expect(updCashier.data ?? []).toEqual([]);
    const upd = await ctx.ownerA
      .from("delivery_zones" as never)
      .update({ name: `Norte 2 ${STAMP}` } as never)
      .eq("id", id)
      .select("id");
    expect(upd.data ?? []).toHaveLength(1);

    const delCashier = await ctx.cashierA
      .from("delivery_zones" as never)
      .delete()
      .eq("id", id)
      .select("id");
    expect(delCashier.data ?? []).toEqual([]);
    const delB = await ctx.ownerB
      .from("delivery_zones" as never)
      .delete()
      .eq("id", id)
      .select("id");
    expect(delB.data ?? []).toEqual([]);
    const del = await ctx.ownerA
      .from("delivery_zones" as never)
      .delete()
      .eq("id", id)
      .select("id");
    expect(del.data ?? []).toHaveLength(1);
  });

  it("menus: el dueño edita lo suyo y el cajero no", async () => {
    const upd = await ctx.ownerA
      .from("menus" as never)
      .update({ name: `Cena ${STAMP}` } as never)
      .eq("id", ctx.rows.menus!.a)
      .select("id");
    expect(upd.data ?? []).toHaveLength(1);
    const cashier = await ctx.cashierA
      .from("menus" as never)
      .update({ name: "x" } as never)
      .eq("id", ctx.rows.menus!.a)
      .select("id");
    expect(cashier.data ?? []).toEqual([]);
    const other = await ctx.ownerB
      .from("menus" as never)
      .update({ name: "x" } as never)
      .eq("id", ctx.rows.menus!.a)
      .select("id");
    expect(other.data ?? []).toEqual([]);
  });

  it.each([
    "tenant_billing_terms",
    "platform_charges",
    "platform_charge_lines",
  ])(
    "%s: el dueño ve lo suyo; el staff con el header ve los dos negocios",
    async (t) => {
      const col =
        t === "platform_charges"
          ? "id"
          : t === "platform_charge_lines"
            ? "charge_id"
            : "tenant_id";
      const ids =
        col === "tenant_id"
          ? [ctx.tenantA, ctx.tenantB].sort()
          : both("platform_charges");
      const own =
        col === "tenant_id" ? ctx.tenantA : ctx.rows.platform_charges!.a;
      const theirs =
        col === "tenant_id" ? ctx.tenantB : ctx.rows.platform_charges!.b;
      const uniq = async (c: SupabaseClient) =>
        [...new Set(await visible(c, t, ids, col))].sort();
      expect(await uniq(ctx.ownerA)).toEqual([own]);
      expect(await uniq(ctx.ownerB)).toEqual([theirs]);
      expect(await uniq(ctx.cashierA)).toEqual([]);
      expect(await uniq(ctx.noTenant)).toEqual([]);
      expect(await uniq(ctx.support)).toEqual(ids);
      expect(await uniq(ctx.supportPlain)).toEqual([]);
      expect(await uniq(ctx.anon)).toEqual([]);
    },
  );

  it("platform_documents: dueño lo suyo aprobado; staff sólo con Cobranzas y el header", async () => {
    const ids = both("platform_documents");
    expect(await visible(ctx.ownerA, "platform_documents", ids)).toEqual([
      ctx.rows.platform_documents!.a,
    ]);
    expect(await visible(ctx.ownerB, "platform_documents", ids)).toEqual([
      ctx.rows.platform_documents!.b,
    ]);
    expect(await visible(ctx.cashierA, "platform_documents", ids)).toEqual([]);
    expect(await visible(ctx.cobranzas, "platform_documents", ids)).toEqual(
      ids,
    );
    expect(await visible(ctx.support, "platform_documents", ids)).toEqual([]);
    expect(await visible(ctx.anon, "platform_documents", ids)).toEqual([]);
  });

  it("appointments: ningún usuario ve turnos de otro negocio", async () => {
    const ids = both("appointments");
    expect(await visible(ctx.ownerA, "appointments", ids)).toEqual([
      ctx.rows.appointments!.a,
    ]);
    expect(await visible(ctx.ownerB, "appointments", ids)).toEqual([
      ctx.rows.appointments!.b,
    ]);
    expect(await visible(ctx.cashierA, "appointments", ids)).toEqual([
      ctx.rows.appointments!.a,
    ]);
    // Antes de SEC-20 estos tres veían los turnos de A y B.
    expect(await visible(ctx.noTenant, "appointments", ids)).toEqual([]);
    expect(await visible(ctx.support, "appointments", ids)).toEqual([]);
    expect(await visible(ctx.supportPlain, "appointments", ids)).toEqual([]);
    expect(await visible(ctx.anon, "appointments", ids)).toEqual([]);
  });

  it("appointments: staff_sees_own_only filtra al staff; el dueño ve todo", async () => {
    const ids = [ctx.apptMine, ctx.apptOther, ctx.apptFree].sort();
    expect(await visible(ctx.cashierA, "appointments", ids)).toEqual(ids);

    const on = await ctx.admin
      .from("pos_settings")
      .upsert({ tenant_id: ctx.tenantA, staff_sees_own_only: true } as never, {
        onConflict: "tenant_id",
      });
    expect(on.error).toBeNull();
    try {
      expect(await visible(ctx.cashierA, "appointments", ids)).toEqual(
        [ctx.apptMine, ctx.apptFree].sort(),
      );
      expect(await visible(ctx.ownerA, "appointments", ids)).toEqual(ids);
    } finally {
      await ctx.admin
        .from("pos_settings")
        .update({ staff_sees_own_only: false } as never)
        .eq("tenant_id", ctx.tenantA);
    }
  });

  it("catálogo: sin 2+ PERMISSIVE para el mismo rol y comando fuera de la allowlist", async () => {
    const { data, error } = await rpc(
      ctx.admin,
      "rls_multiple_permissive_policies",
    );
    expect(error).toBeNull();
    const rows = (data ?? []) as {
      tablename: string;
      cmd: string;
      policies: string[];
    }[];
    const leftovers = rows.filter(
      (r) => !MULTIPLE_PERMISSIVE_ALLOWLIST.includes(r.tablename),
    );
    expect(leftovers).toEqual([]);
    // El guardarraíl es sólo de service_role.
    const denied = await rpc(ctx.ownerA, "rls_multiple_permissive_policies");
    expect(denied.error).not.toBeNull();
  });

  it("guardarraíles de RLS en 0", async () => {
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
});
