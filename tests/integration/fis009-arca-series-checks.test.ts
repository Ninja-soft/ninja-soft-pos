// @vitest-environment node
// =============================================================================
// FIS-009 (ADR-243): conciliación periódica de numeración por serie.
//
// arca_series_to_check() / arca_series_check_record() y la tabla
// arca_series_checks: clasificación (ok, drift_ahead, drift_behind, error),
// aviso al dueño + audit_logs arca_series_drift + incidente ops_incidents en
// producción, sin duplicar avisos, carrera con el worker ('busy') y RLS (un
// negocio no ve las series de otro; el cajero tampoco).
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

const STAMP = `fis009-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PV = 3;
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
  productId: string;
  doc: string;
  key: string;
};

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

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

const record = (arcaLast: number | null, error: string | null = null) =>
  rpc(ctx.admin, "arca_series_check_record", {
    p_tenant: ctx.tenant,
    p_env: "produccion",
    p_pto_vta: PV,
    p_cbte_tipo: TIPO,
    p_arca_last: arcaLast,
    p_error: error,
  });

const checkRow = async () => {
  const { data, error } = await ctx.admin
    .from("arca_series_checks")
    .select("status, local_last, arca_last, message, drift_since")
    .eq("tenant_id", ctx.tenant)
    .eq("environment", "produccion")
    .eq("pto_vta", PV)
    .eq("cbte_tipo", TIPO)
    .maybeSingle();
  if (error) throw error;
  return data as { status: string; local_last: number; arca_last: number | null; message: string | null; drift_since: string | null } | null;
};

const count = async (table: string, filter: Record<string, string>) => {
  let q = ctx.admin.from(table).select("id", { count: "exact", head: true });
  for (const [k, v] of Object.entries(filter)) q = q.eq(k, v);
  const { count: n, error } = await q;
  if (error) throw error;
  return n ?? 0;
};

const openIncident = async () => {
  const { data, error } = await ctx.admin
    .from("ops_incidents")
    .select("severity, count, tenant_id")
    .eq("source", "arca")
    .eq("key", ctx.key)
    .is("resolved_at", null);
  if (error) throw error;
  return (data ?? []) as { severity: string; count: number; tenant_id: string | null }[];
};

describe.skipIf(!enabled)("FIS-009 · conciliación de numeración por serie", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: t, error } = await admin
      .from("tenants")
      .insert([
        { name: `Series A ${STAMP}`, slug: `sa-${STAMP}`, status: "active" },
        { name: `Series B ${STAMP}`, slug: `sb-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (error || !t) throw error ?? new Error("tenants");
    const rows = t as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `sa-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `sb-${STAMP}`)!.id;
    ctx.key = `series_drift:${ctx.tenant}:produccion:${PV}:${TIPO}`;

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
    const { data: reg, error: rErr } = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: (store as { id: string }).id, name: "Caja 1" } as never)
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
    ctx.productId = (prod as { id: string }).id;

    const s = await rpc(ctx.cashier.client, "create_sale", {
      p_items: [{ product_id: ctx.productId, quantity: 1, unit_price: 121, discount: 0 }],
      p_payments: [{ method: "cash", amount: 121 }],
    });
    if (s.error) throw new Error(s.error.message);
    const saleId = (s.data as { sale_id: string }).sale_id;
    const { data: doc, error: dErr } = await admin.from("fiscal_documents").select("id").eq("sale_id", saleId).single();
    if (dErr || !doc) throw dErr ?? new Error("fiscal_document");
    ctx.doc = (doc as { id: string }).id;
    // Factura B N° 5 aprobada en producción hace una hora.
    const today = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
    const { error: uErr } = await admin
      .from("fiscal_documents")
      .update({
        environment: "produccion", status: "aprobado", pto_vta: PV, cbte_tipo: TIPO, cbte_nro: 5, cbte_fch: today,
        doc_tipo: 99, doc_nro: "0", imp_total: 121, cae: "76412345678901", cae_vto: today,
        approved_at: new Date(Date.now() - 3600_000).toISOString(),
      })
      .eq("id", ctx.doc);
    if (uErr) throw uErr;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("ops_incidents").delete().eq("key", ctx.key);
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

  it("la serie con emisión reciente sale para chequear, con su último local", async () => {
    const r = await rpc(ctx.admin, "arca_series_to_check", { p_limit: 100 });
    expect(r.error).toBeNull();
    const mine = (r.data as { tenant_id: string; environment: string; pto_vta: number; cbte_tipo: number; local_last: number }[]).filter(
      (x) => x.tenant_id === ctx.tenant,
    );
    expect(mine).toEqual([expect.objectContaining({ environment: "produccion", pto_vta: PV, cbte_tipo: TIPO, local_last: 5 })]);
  });

  it("ARCA con más números: drift_ahead, aviso al dueño, audit_logs e incidente; sin duplicar", async () => {
    const r = await record(7);
    expect(r.error).toBeNull();
    expect(r.data).toBe("drift_ahead");
    const row = await checkRow();
    expect(row).toMatchObject({ status: "drift_ahead", local_last: 5, arca_last: 7, message: null });
    expect(row!.drift_since).not.toBeNull();
    expect(await count("notifications", { target_tenant_id: ctx.tenant, type: "afip", target_role: "owner" })).toBe(1);
    expect(await count("audit_logs", { tenant_id: ctx.tenant, action: "arca_series_drift" })).toBe(1);
    expect(await openIncident()).toEqual([{ severity: "high", count: 1, tenant_id: ctx.tenant }]);

    // El mismo desfasaje en el chequeo siguiente no vuelve a avisar.
    expect((await record(7)).data).toBe("drift_ahead");
    expect(await count("notifications", { target_tenant_id: ctx.tenant, type: "afip", target_role: "owner" })).toBe(1);
    expect(await count("audit_logs", { tenant_id: ctx.tenant, action: "arca_series_drift" })).toBe(1);

    // Recién chequeada: no vuelve a salir por 6 h.
    const again = await rpc(ctx.admin, "arca_series_to_check", { p_limit: 100 });
    expect((again.data as { tenant_id: string }[]).some((x) => x.tenant_id === ctx.tenant)).toBe(false);

    // Sólo informa: el comprobante y su número no cambian.
    const { data: d } = await ctx.admin.from("fiscal_documents").select("cbte_nro, status").eq("id", ctx.doc).single();
    expect(d).toEqual({ cbte_nro: 5, status: "aprobado" });
  });

  it("RLS: el dueño ve sus series; el cajero, otro negocio y anon no; nadie más escribe ni llama las RPC", async () => {
    const own = await ctx.owner.client.from("arca_series_checks").select("status, pto_vta");
    expect(own.error).toBeNull();
    expect(own.data).toEqual([{ status: "drift_ahead", pto_vta: PV }]);
    expect((await ctx.cashier.client.from("arca_series_checks").select("id")).data ?? []).toEqual([]);
    expect((await ctx.ownerB.client.from("arca_series_checks").select("id").eq("tenant_id", ctx.tenant)).data ?? []).toEqual([]);
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    expect((await anon.from("arca_series_checks").select("id")).data ?? []).toEqual([]);

    const ins = await ctx.owner.client
      .from("arca_series_checks")
      .insert({ tenant_id: ctx.tenant, environment: "produccion", pto_vta: 9, cbte_tipo: 6, status: "ok" } as never);
    expect(ins.error).not.toBeNull();
    const upd = await ctx.owner.client.from("arca_series_checks").update({ status: "ok" } as never).eq("tenant_id", ctx.tenant).select("id");
    expect(upd.data ?? []).toEqual([]);
    for (const c of [ctx.owner.client, ctx.ownerB.client, anon]) {
      expect((await rpc(c, "arca_series_to_check", { p_limit: 5 })).error).not.toBeNull();
      expect(
        (await rpc(c, "arca_series_check_record", { p_tenant: ctx.tenant, p_env: "produccion", p_pto_vta: PV, p_cbte_tipo: TIPO, p_arca_last: 5 })).error,
      ).not.toBeNull();
    }
    expect((await checkRow())!.status).toBe("drift_ahead");
  });

  it("un error de ARCA no borra el desfasaje detectado; al volver a coincidir queda ok y el incidente se resuelve", async () => {
    expect((await record(null, "sin_respuesta: timeout")).data).toBe("error");
    expect(await checkRow()).toMatchObject({ status: "drift_ahead", arca_last: 7, message: "sin_respuesta: timeout" });

    expect((await record(5)).data).toBe("ok");
    expect(await checkRow()).toMatchObject({ status: "ok", local_last: 5, arca_last: 5, message: null, drift_since: null });
    expect(await openIncident()).toEqual([]);
  });

  it("ARCA con menos números: drift_behind, audita e incidente, sin aviso de 'ARCA tiene más'", async () => {
    expect((await record(3)).data).toBe("drift_behind");
    expect(await checkRow()).toMatchObject({ status: "drift_behind", local_last: 5, arca_last: 3 });
    expect(await count("audit_logs", { tenant_id: ctx.tenant, action: "arca_series_drift" })).toBe(2);
    expect(await count("notifications", { target_tenant_id: ctx.tenant, type: "afip", target_role: "owner" })).toBe(1);
    expect(await openIncident()).toHaveLength(1);
    expect((await record(5)).data).toBe("ok");
  });

  it("carrera con el worker: con un aprobado de hace segundos no graba ('busy')", async () => {
    await ctx.admin.from("fiscal_documents").update({ approved_at: new Date().toISOString() }).eq("id", ctx.doc);
    expect((await record(9)).data).toBe("busy");
    expect((await checkRow())!.arca_last).toBe(5);
  });

  it("valida parámetros", async () => {
    const bad = await rpc(ctx.admin, "arca_series_check_record", { p_tenant: ctx.tenant, p_env: "otro", p_pto_vta: PV, p_cbte_tipo: TIPO, p_arca_last: 1 });
    expect(bad.error).not.toBeNull();
    const neg = await rpc(ctx.admin, "arca_series_check_record", { p_tenant: ctx.tenant, p_env: "produccion", p_pto_vta: PV, p_cbte_tipo: TIPO, p_arca_last: -1 });
    expect(neg.error).not.toBeNull();
  });

  it("los guardarraíles de RLS siguen en cero", async () => {
    for (const fn of ["rls_internal_scope_leaks", "rls_bare_current_tenant_policies", "rls_policies_without_initplan"]) {
      const { data, error } = await ctx.admin.rpc(fn as never);
      expect(error, fn).toBeNull();
      expect(data, fn).toEqual([]);
    }
  });
});
