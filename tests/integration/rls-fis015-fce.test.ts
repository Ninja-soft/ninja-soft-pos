// @vitest-environment node
// =============================================================================
// FIS-015 (ADR-307): FCE MiPyME (migración 20270213130000).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos. No llama a
// ARCA: el worker se simula con las RPC de service_role. CBU y CUIT sintéticos.
//
// Escenario (negocio responsable inscripto con facturación en homologación):
//   · Flag `arca_fce` apagado (default): las RPC rechazan con
//     feature_disabled sin escribir, la marca del cliente no cambia por REST y
//     la venta a la empresa sale Factura A común (tipo 1).
//   · Flag prendido: el cajero no puede configurar; CBU inválido y falta de
//     mínimo se rechazan; el dueño configura (auditado) y marca al cliente.
//     Venta >= mínimo → FCE A (201) con el CBU congelado; venta < mínimo →
//     Factura A (1). Con la FCE aprobada, la ND sale FCE (202, anulación N),
//     idempotente por clave, y el reproceso la deja en 202.
//   · Flag apagado otra vez: la venta nueva sale común, la ND de la FCE sigue
//     siendo FCE.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `fis015-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
// Sintéticos: banco 000 (no existe) y una CUIT de prueba con dígito válido.
const CBU = "0000003100000000000017";
const CUIT_CLIENTE = "30712345671";

type User = { id: string; client: SupabaseClient };
type RpcRes = { data: unknown; error: { message: string; code?: string; details?: string } | null };
type Doc = { id: string; origin: string; cbte_tipo: number | null; fce: boolean; fce_cbu: string | null; fce_anulacion: boolean | null };

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  owner: User;
  cashier: User;
  userIds: string[];
  productId: string;
  customerId: string;
  fceSaleId: string;
  fceDocId: string;
  ndId: string;
};

const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

async function makeUser(email: string, tenantId: string, role: string): Promise<User> {
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  ctx.userIds.push(id);
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await ctx.admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

async function setFlag(key: string, on: boolean) {
  const { data: ff, error } = await ctx.admin.from("feature_flags").select("id").eq("key", key).single();
  if (error || !ff) throw error ?? new Error(`flag ${key} sin sembrar`);
  const { error: uErr } = await ctx.admin
    .from("tenant_feature_flags")
    .upsert({ tenant_id: ctx.tenant, feature_flag_id: (ff as { id: string }).id, enabled: on }, { onConflict: "tenant_id,feature_flag_id" });
  if (uErr) throw uErr;
}

async function sell(total: number): Promise<{ saleId: string; doc: Doc }> {
  const r = await rpc(ctx.cashier.client, "create_sale", {
    p_items: [{ product_id: ctx.productId, quantity: total / 1000, unit_price: 1000, discount: 0 }],
    p_payments: [{ method: "cash", amount: total }],
    p_customer_id: ctx.customerId,
  });
  if (r.error) throw new Error(r.error.message);
  const saleId = (r.data as { sale_id: string }).sale_id;
  const { data } = await ctx.admin
    .from("fiscal_documents")
    .select("id, origin, cbte_tipo, fce, fce_cbu, fce_anulacion")
    .eq("sale_id", saleId)
    .eq("origin", "sale")
    .single();
  return { saleId, doc: data as Doc };
}

async function approve(id: string, nro: number) {
  await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_ids: [id] });
  await rpc(ctx.admin, "arca_mark_sending", {
    p_doc: id,
    p: { cbte_nro: nro, cbte_fch: "2026-12-30", concepto: 1, doc_tipo: 80, doc_nro: CUIT_CLIENTE },
  });
  const ok = await rpc(ctx.admin, "arca_apply_result", {
    p_doc: id,
    p: { outcome: "aprobado", cbte_nro: nro, cbte_fch: "2026-12-30", cae: "76412345678901", cae_vto: "2027-01-09" },
  });
  expect(ok.data).toMatchObject({ status: "aprobado" });
}

async function auditCount(action: string) {
  const { count } = await ctx.admin
    .from("audit_logs")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", ctx.tenant)
    .eq("action", action);
  return count ?? 0;
}

describe.skipIf(!enabled)("FIS-015 · FCE MiPyME", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const { data: t, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `FCE ${STAMP}`, slug: `fce-${STAMP}`, status: "active" })
      .select("id")
      .single();
    if (error || !t) throw error ?? new Error("tenant");
    ctx.tenant = (t as { id: string }).id;
    const { error: aErr } = await ctx.admin
      .from("subscription_addons")
      .insert([{ tenant_id: ctx.tenant, addon_key: "facturacion_afip", status: "active", source: "granted" }] as never);
    if (aErr) throw aErr;
    ctx.owner = await makeUser(`owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(`caj-${STAMP}@test.local`, ctx.tenant, "cashier");

    const tax = await rpc(ctx.owner.client, "tax_settings_save", { p: { iva_condition: "responsable_inscripto", cuit: "30-50000000-3" } });
    if (tax.error) throw new Error(tax.error.message);
    const { data: store, error: sErr } = await ctx.owner.client
      .from("stores")
      .insert({ name: "Centro", afip_pos_number: 3 } as never)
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

    const { data: prod, error: pErr } = await ctx.admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Prod ${STAMP}`, price: 1000, tax_rate_code: "21", stock: 100000 } as never)
      .select("id")
      .single();
    if (pErr || !prod) throw pErr ?? new Error("product");
    ctx.productId = (prod as { id: string }).id;

    const { data: cust, error: cErr } = await ctx.admin
      .from("customers")
      .insert({
        tenant_id: ctx.tenant,
        name: `Empresa grande ${STAMP}`,
        document_type: "cuit",
        document_number: CUIT_CLIENTE,
        iva_condition: "responsable_inscripto",
      } as never)
      .select("id")
      .single();
    if (cErr || !cust) throw cErr ?? new Error("customer");
    ctx.customerId = (cust as { id: string }).id;

    const cert = await rpc(ctx.admin, "arca_certificate_store", {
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
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("subscription_addons").delete().eq("tenant_id", ctx.tenant);
    await admin.from("tenant_feature_flags").delete().eq("tenant_id", ctx.tenant);
    await admin.from("audit_logs").delete().eq("tenant_id", ctx.tenant);
    await admin.from("tenants").delete().eq("id", ctx.tenant);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("flag apagado: feature_disabled sin escribir, la marca no cambia por REST y la venta sale común", async () => {
    const { data: flag } = await ctx.admin.from("feature_flags").select("default_enabled").eq("key", "arca_fce").single();
    expect(flag).toEqual({ default_enabled: false });

    const save = await rpc(ctx.owner.client, "arca_fce_settings_save", { p_enabled: true, p_cbu: CBU, p_min_amount: 500000 });
    expect(save.error?.message).toMatch(/feature_disabled: arca_fce/);
    const mark = await rpc(ctx.owner.client, "customer_set_fce_obligado", { p_customer_id: ctx.customerId, p_obligado: true });
    expect(mark.error?.message).toMatch(/feature_disabled: arca_fce/);
    const get = await rpc(ctx.owner.client, "arca_fce_get");
    expect(get.data).toEqual({ flag: false });

    const rest = await ctx.owner.client.from("customers").update({ fce_obligado: true } as never).eq("id", ctx.customerId);
    expect(rest.error?.message).toMatch(/use_customer_set_fce_obligado/);
    const { data: c } = await ctx.admin.from("customers").select("fce_obligado").eq("id", ctx.customerId).single();
    expect(c).toEqual({ fce_obligado: false });
    expect(await auditCount("arca_fce_settings_saved")).toBe(0);

    const { doc } = await sell(1_000_000);
    expect(doc).toMatchObject({ cbte_tipo: 1, fce: false });
  });

  it("flag prendido: el cajero no configura; CBU inválido y sin mínimo se rechazan", async () => {
    await setFlag("arca_fce", true);
    const caj = await rpc(ctx.cashier.client, "arca_fce_settings_save", { p_enabled: true, p_cbu: CBU, p_min_amount: 500000 });
    expect(caj.error?.message).toMatch(/forbidden/);
    const bad = await rpc(ctx.owner.client, "arca_fce_settings_save", { p_enabled: true, p_cbu: "0000003200000000000017", p_min_amount: 500000 });
    expect(bad.error?.message).toMatch(/fce_invalid_cbu/);
    const noMin = await rpc(ctx.owner.client, "arca_fce_settings_save", { p_enabled: true, p_cbu: CBU });
    expect(noMin.error?.message).toMatch(/fce_min_amount_required/);
    expect(await auditCount("arca_fce_settings_saved")).toBe(0);
  });

  it("el dueño configura la FCE (auditado) y marca al cliente", async () => {
    const r = await rpc(ctx.owner.client, "arca_fce_settings_save", {
      p_enabled: true,
      p_cbu: CBU,
      p_alias: "ninja.fce.test",
      p_transfer: "SCA",
      p_payment_days: 30,
      p_min_amount: 500000,
      p_min_from: "2000-01-01",
    });
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ ok: true, enabled: true, cbu: CBU, alias: "ninja.fce.test", transfer: "SCA", payment_days: 30 });
    expect(Number((r.data as { min_amount: number }).min_amount)).toBe(500000);
    expect(await auditCount("arca_fce_settings_saved")).toBe(1);

    const m = await rpc(ctx.owner.client, "customer_set_fce_obligado", { p_customer_id: ctx.customerId, p_obligado: true });
    expect(m.error).toBeNull();
    expect(m.data).toMatchObject({ ok: true, changed: true, fce_obligado: true });
    expect(await auditCount("customer_fce_obligado_set")).toBe(1);
  });

  it("venta >= mínimo → FCE A (201) con el CBU; venta < mínimo → Factura A (1)", async () => {
    const big = await sell(1_000_000);
    expect(big.doc).toMatchObject({ cbte_tipo: 201, fce: true, fce_cbu: CBU, fce_anulacion: null });
    ctx.fceSaleId = big.saleId;
    ctx.fceDocId = big.doc.id;
    const snap = (await rpc(ctx.admin, "arca_snapshot", { p_doc: ctx.fceDocId })).data as {
      document: { fce: boolean; fce_cbu: string; fce_alias: string; fce_transfer: string; fce_payment_days: number };
    };
    expect(snap.document).toMatchObject({ fce: true, fce_cbu: CBU, fce_alias: "ninja.fce.test", fce_transfer: "SCA", fce_payment_days: 30 });

    const small = await sell(100_000);
    expect(small.doc).toMatchObject({ cbte_tipo: 1, fce: false });
  });

  it("la ND de la FCE aprobada sale FCE (202), idempotente, y el reproceso la deja en 202", async () => {
    await approve(ctx.fceDocId, 1);
    await setFlag("arca_debit_notes", true);
    const args = { p_sale_id: ctx.fceSaleId, p_amount: 12100, p_reason: "Interés: mora", p_idempotency_key: `nd-${STAMP}` };
    const nd = await rpc(ctx.owner.client, "arca_enqueue_debit_note", args);
    expect(nd.error).toBeNull();
    expect(nd.data).toMatchObject({ duplicate: false, cbte_tipo: 202, letter: "A" });
    ctx.ndId = (nd.data as { id: string }).id;
    const again = await rpc(ctx.owner.client, "arca_enqueue_debit_note", args);
    expect(again.data).toMatchObject({ duplicate: true, id: ctx.ndId });

    const { data: doc } = await ctx.admin.from("fiscal_documents").select("cbte_tipo, fce, fce_anulacion, fce_cbu").eq("id", ctx.ndId).single();
    expect(doc).toEqual({ cbte_tipo: 202, fce: true, fce_anulacion: false, fce_cbu: null });

    const rej = await rpc(ctx.admin, "arca_apply_result", { p_doc: ctx.ndId, p: { outcome: "requiere_accion", error_code: "600", error_msg: "prueba" } });
    expect(rej.error).toBeNull();
    const retry = await rpc(ctx.owner.client, "arca_document_retry", { p_id: ctx.ndId });
    expect(retry.error).toBeNull();
    const { data: after } = await ctx.admin.from("fiscal_documents").select("cbte_tipo, fce").eq("id", ctx.ndId).single();
    expect(after).toEqual({ cbte_tipo: 202, fce: true });
  });

  it("flag apagado otra vez: la venta nueva sale común; la FCE no se puede reconfigurar", async () => {
    await setFlag("arca_fce", false);
    const { doc } = await sell(1_000_000);
    expect(doc).toMatchObject({ cbte_tipo: 1, fce: false });
    const save = await rpc(ctx.owner.client, "arca_fce_settings_save", { p_enabled: false, p_cbu: CBU });
    expect(save.error?.message).toMatch(/feature_disabled: arca_fce/);
  });
});
