// @vitest-environment node
// =============================================================================
// FIS-010 (ADR-283): arca_monitor_stats(), métricas de 24 h del monitor fiscal.
//
// Cuenta aprobados / rechazados y el p95 del intento desde
// fiscal_document_events del negocio activo; ignora eventos viejos, sin
// documento o del reenvío por email; filtra por sucursal y PV; sólo dueño o
// encargado (el cajero, otro negocio y anon no ven nada del negocio).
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

const STAMP = `fis010-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PV = 4;
const TIPO = 6;

type User = { id: string; client: SupabaseClient };
const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  cashier: User;
  ownerB: User;
  userIds: string[];
  storeId: string;
  doc: string;
};

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

type Stats = {
  approved: number;
  rejected: number;
  retried: number;
  dead_letter: number;
  attempts: number;
  p95_ms: number | null;
  by_series: { environment: string; pto_vta: number; cbte_tipo: number; approved: number; rejected: number; attempts: number; p95_ms: number | null }[];
};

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

describe.skipIf(!enabled)("FIS-010 · arca_monitor_stats", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: t, error } = await admin
      .from("tenants")
      .insert([
        { name: `Monitor A ${STAMP}`, slug: `ma-${STAMP}`, status: "active" },
        { name: `Monitor B ${STAMP}`, slug: `mb-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (error || !t) throw error ?? new Error("tenants");
    const rows = t as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `ma-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `mb-${STAMP}`)!.id;

    const { error: aErr } = await admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: "facturacion_afip", status: "active", source: "granted" });
    if (aErr) throw aErr;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.ownerB.id);

    const tax = await rpc(ctx.owner.client, "tax_settings_save", { p: { iva_condition: "responsable_inscripto", cuit: "30-50000000-3" } });
    if (tax.error) throw new Error(tax.error.message);
    const cert = await rpc(admin, "arca_certificate_store", {
      p_tenant: ctx.tenant,
      p_user: ctx.owner.id,
      p: {
        environment: "homologacion",
        status: "active",
        cert_pem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
        key_enc: "v1:QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
        cuit: "30500000003",
        not_after: "2030-01-01T00:00:00Z",
      },
    });
    if (cert.error) throw new Error(cert.error.message);
    const arca = await rpc(ctx.owner.client, "arca_settings_save", { p: { enabled: true } });
    if (arca.error) throw new Error(arca.error.message);

    const { data: store, error: sErr } = await ctx.owner.client
      .from("stores")
      .insert({ name: "Centro", afip_pos_number: PV } as never)
      .select("id")
      .single();
    if (sErr || !store) throw sErr ?? new Error("store");
    ctx.storeId = (store as { id: string }).id;
    const { data: reg, error: rErr } = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: ctx.storeId, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (rErr || !reg) throw rErr ?? new Error("register");
    const sh = await rpc(ctx.cashier.client, "open_cash_shift", { p_register_id: (reg as { id: string }).id, p_opening_amount: 0 });
    if (sh.error) throw new Error(sh.error.message);
    const { data: prod, error: pErr } = await ctx.owner.client
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Prod ${STAMP}`, price: 121, tax_rate_code: "21" } as never)
      .select("id")
      .single();
    if (pErr || !prod) throw pErr ?? new Error("product");

    const s = await rpc(ctx.cashier.client, "create_sale", {
      p_items: [{ product_id: (prod as { id: string }).id, quantity: 1, unit_price: 121, discount: 0 }],
      p_payments: [{ method: "cash", amount: 121 }],
    });
    if (s.error) throw new Error(s.error.message);
    const saleId = (s.data as { sale_id: string }).sale_id;
    const { data: doc, error: dErr } = await admin.from("fiscal_documents").select("id").eq("sale_id", saleId).single();
    if (dErr || !doc) throw dErr ?? new Error("fiscal_document");
    ctx.doc = (doc as { id: string }).id;
    const { error: uErr } = await admin
      .from("fiscal_documents")
      .update({ environment: "produccion", pto_vta: PV, cbte_tipo: TIPO, store_id: ctx.storeId })
      .eq("id", ctx.doc);
    if (uErr) throw uErr;

    // Ventana de 24 h: 3 aprobados (100, 200, 1000 ms), 1 rechazado (300 ms),
    // 1 reintento sin duración. Afuera: uno de hace 30 h, uno de email y uno
    // sin documento (prueba de conexión).
    const ev = (outcome: string, duration: number | null, extra: Record<string, unknown> = {}) => ({
      tenant_id: ctx.tenant,
      document_id: ctx.doc,
      environment: "produccion",
      action: "FECAESolicitar",
      outcome,
      attempt: 1,
      duration_ms: duration,
      // Un insert en lote de PostgREST manda null en las claves que faltan:
      // todas las filas llevan las mismas columnas.
      created_at: new Date().toISOString(),
      ...extra,
    });
    const old = new Date(Date.now() - 30 * 3600_000).toISOString();
    const { error: eErr } = await admin.from("fiscal_document_events").insert([
      ev("aprobado", 100),
      ev("aprobado", 200),
      ev("aprobado", 1000),
      ev("rechazado", 300),
      ev("reintentar", null),
      ev("aprobado", 50_000, { created_at: old }),
      ev("aprobado", 50_000, { action: "email_cae" }),
      ev("aprobado", 50_000, { document_id: null, action: "FEDummy" }),
    ]);
    if (eErr) throw eErr;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    for (const tenant of [ctx.tenant, ctx.tenantB]) {
      await admin.from("subscription_addons").delete().eq("tenant_id", tenant);
      await admin.from("audit_logs").delete().eq("tenant_id", tenant);
      await admin.from("tenants").delete().eq("id", tenant);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("cuenta los intentos de 24 h del negocio, con el p95 y el detalle por serie", async () => {
    const r = await rpc(ctx.owner.client, "arca_monitor_stats");
    expect(r.error).toBeNull();
    const st = r.data as Stats;
    expect(st).toMatchObject({ approved: 3, rejected: 1, retried: 1, dead_letter: 0, attempts: 5 });
    // percentile_cont(0.95) de 100, 200, 300, 1000 = 300 + 0.85 * 700.
    expect(st.p95_ms).toBe(895);
    expect(st.by_series).toEqual([
      { environment: "produccion", pto_vta: PV, cbte_tipo: TIPO, approved: 3, rejected: 1, attempts: 5, p95_ms: 895 },
    ]);
  });

  it("filtra por sucursal y por punto de venta", async () => {
    const byStore = (await rpc(ctx.owner.client, "arca_monitor_stats", { p_store_id: ctx.storeId })).data as Stats;
    expect(byStore.approved).toBe(3);
    const otherPv = await rpc(ctx.owner.client, "arca_monitor_stats", { p_pto_vta: PV + 1 });
    expect(otherPv.error).toBeNull();
    expect(otherPv.data).toMatchObject({ approved: 0, rejected: 0, attempts: 0, p95_ms: null, by_series: [] });
    const otherStore = (await rpc(ctx.owner.client, "arca_monitor_stats", { p_store_id: "00000000-0000-0000-0000-000000000000" })).data as Stats;
    expect(otherStore.attempts).toBe(0);
    expect((await rpc(ctx.owner.client, "arca_monitor_stats", { p_pto_vta: 0 })).error).not.toBeNull();
  });

  it("alcance: otro negocio ve sólo lo suyo; el cajero y anon no pueden", async () => {
    const b = await rpc(ctx.ownerB.client, "arca_monitor_stats");
    expect(b.error).toBeNull();
    expect(b.data).toMatchObject({ approved: 0, rejected: 0, attempts: 0 });
    expect((await rpc(ctx.cashier.client, "arca_monitor_stats")).error).not.toBeNull();
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    expect((await rpc(anon, "arca_monitor_stats")).error).not.toBeNull();
  });
});
