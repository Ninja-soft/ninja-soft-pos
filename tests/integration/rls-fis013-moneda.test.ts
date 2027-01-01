// @vitest-environment node
// =============================================================================
// FIS-013 (ADR-319): factura en moneda extranjera (migración 20270216130000).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos. No llama a
// ARCA: el worker se simula con las RPC de service_role. CUIT sintéticas.
//
// Escenario (negocio responsable inscripto con facturación en homologación):
//   · Flag `arca_moneda_extranjera` apagado (default): la RPC rechaza con
//     feature_disabled sin escribir, las columnas no cambian por REST y la
//     factura sale en pesos (mon_id null, la foto igual que siempre).
//   · Flag prendido: el cajero no puede; moneda y cotización inválidas se
//     rechazan; el dueño pide la factura en DOL (auditado) y la factura en
//     cola la toma (la foto incluye la moneda); se puede volver a pesos.
//   · Aprobada, ya no se puede cambiar. La ND de la factura en DOL sale en DOL.
//   · Flag apagado otra vez: la ND sigue a su factura; la RPC se rechaza.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `fis013-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const CUIT_CLIENTE = "30712345671";

type User = { id: string; client: SupabaseClient };
type RpcRes = { data: unknown; error: { message: string; code?: string; details?: string } | null };
type Doc = { id: string; origin: string; cbte_tipo: number | null; mon_id: string | null; mon_fx: number | string | null; mon_cancela: boolean | null };

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  owner: User;
  cashier: User;
  userIds: string[];
  productId: string;
  customerId: string;
  saleId: string;
  docId: string;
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
  const doc = await docOf(saleId);
  return { saleId, doc };
}

async function docOf(saleId: string, origin = "sale"): Promise<Doc> {
  const { data } = await ctx.admin
    .from("fiscal_documents")
    .select("id, origin, cbte_tipo, mon_id, mon_fx, mon_cancela")
    .eq("sale_id", saleId)
    .eq("origin", origin)
    .order("created_at", { ascending: false })
    .limit(1)
    .single();
  return data as Doc;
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

describe.skipIf(!enabled)("FIS-013 · factura en moneda extranjera", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const { data: t, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `Moneda ${STAMP}`, slug: `mon-${STAMP}`, status: "active" })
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

  it("flag apagado: feature_disabled sin escribir, REST no cambia la moneda y la factura sale en pesos", async () => {
    const { data: flag } = await ctx.admin.from("feature_flags").select("default_enabled").eq("key", "arca_moneda_extranjera").single();
    expect(flag).toEqual({ default_enabled: false });

    const { saleId, doc } = await sell(121_000);
    ctx.saleId = saleId;
    ctx.docId = doc.id;
    expect(doc).toMatchObject({ cbte_tipo: 1, mon_id: null, mon_fx: null, mon_cancela: null });

    const r = await rpc(ctx.owner.client, "sale_set_invoice_currency", { p_sale_id: saleId, p_currency: "DOL", p_fx: 1000 });
    expect(r.error?.message).toMatch(/feature_disabled: arca_moneda_extranjera/);

    const rest = await ctx.owner.client.from("sales").update({ invoice_currency: "DOL", invoice_fx: 1000 } as never).eq("id", saleId);
    if (rest.error) expect(rest.error.message).toMatch(/use_sale_set_invoice_currency|permission denied|row-level security/);
    const { data: s } = await ctx.admin.from("sales").select("invoice_currency, invoice_fx").eq("id", saleId).single();
    expect(s).toEqual({ invoice_currency: null, invoice_fx: null });
    expect(await auditCount("sale_invoice_currency_set")).toBe(0);

    const snap = (await rpc(ctx.admin, "arca_snapshot", { p_doc: doc.id })).data as { document: Record<string, unknown> };
    expect(snap.document).toMatchObject({ mon_id: null, mon_fx: null });
  });

  it("flag prendido: el cajero no puede; moneda y cotización inválidas se rechazan", async () => {
    await setFlag("arca_moneda_extranjera", true);
    const caj = await rpc(ctx.cashier.client, "sale_set_invoice_currency", { p_sale_id: ctx.saleId, p_currency: "DOL", p_fx: 1000 });
    expect(caj.error?.message).toMatch(/forbidden/);
    const cur = await rpc(ctx.owner.client, "sale_set_invoice_currency", { p_sale_id: ctx.saleId, p_currency: "US$", p_fx: 1000 });
    expect(cur.error?.message).toMatch(/invalid_currency/);
    const fx = await rpc(ctx.owner.client, "sale_set_invoice_currency", { p_sale_id: ctx.saleId, p_currency: "DOL", p_fx: 0 });
    expect(fx.error?.message).toMatch(/invalid_fx/);
    expect(await auditCount("sale_invoice_currency_set")).toBe(0);
  });

  it("el dueño pide la factura en DOL (auditado): la factura en cola y la foto la toman; vuelve a pesos", async () => {
    const r = await rpc(ctx.owner.client, "sale_set_invoice_currency", {
      p_sale_id: ctx.saleId,
      p_currency: "dol",
      p_fx: 1000,
      p_pay_in_currency: true,
    });
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ ok: true, changed: true, currency: "DOL", documents: 1 });
    expect(await auditCount("sale_invoice_currency_set")).toBe(1);
    const doc = await docOf(ctx.saleId);
    expect(doc).toMatchObject({ mon_id: "DOL", mon_cancela: true });
    expect(Number(doc.mon_fx)).toBe(1000);
    const snap = (await rpc(ctx.admin, "arca_snapshot", { p_doc: ctx.docId })).data as { document: Record<string, unknown> };
    expect(snap.document).toMatchObject({ mon_id: "DOL", mon_cancela: true });

    // El service_role tampoco cambia la moneda congelada fuera de la RPC.
    await ctx.admin.from("fiscal_documents").update({ mon_id: "060" } as never).eq("id", ctx.docId);
    expect((await docOf(ctx.saleId)).mon_id).toBe("DOL");

    const again = await rpc(ctx.owner.client, "sale_set_invoice_currency", { p_sale_id: ctx.saleId, p_currency: "DOL", p_fx: 1000, p_pay_in_currency: true });
    expect(again.data).toMatchObject({ changed: false });

    const back = await rpc(ctx.owner.client, "sale_set_invoice_currency", { p_sale_id: ctx.saleId, p_currency: null, p_fx: null });
    expect(back.error).toBeNull();
    expect(await docOf(ctx.saleId)).toMatchObject({ mon_id: null, mon_fx: null, mon_cancela: null });

    const set = await rpc(ctx.owner.client, "sale_set_invoice_currency", { p_sale_id: ctx.saleId, p_currency: "DOL", p_fx: 1000 });
    expect(set.error).toBeNull();
    expect(await auditCount("sale_invoice_currency_set")).toBe(3);
  });

  it("aprobada no se cambia; la ND de la factura en DOL sale en DOL", async () => {
    await approve(ctx.docId, 1);
    const late = await rpc(ctx.owner.client, "sale_set_invoice_currency", { p_sale_id: ctx.saleId, p_currency: null, p_fx: null });
    expect(late.error?.message).toMatch(/fiscal_document_already_sent/);

    await setFlag("arca_debit_notes", true);
    const nd = await rpc(ctx.owner.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 12100,
      p_reason: "Interés: mora",
      p_idempotency_key: `nd-${STAMP}`,
    });
    expect(nd.error).toBeNull();
    const { data: d } = await ctx.admin.from("fiscal_documents").select("mon_id, mon_fx").eq("id", (nd.data as { id: string }).id).single();
    expect((d as { mon_id: string }).mon_id).toBe("DOL");
    expect(Number((d as { mon_fx: number }).mon_fx)).toBe(1000);
  });

  it("flag apagado otra vez: la RPC se rechaza y la venta nueva sale en pesos", async () => {
    await setFlag("arca_moneda_extranjera", false);
    const r = await rpc(ctx.owner.client, "sale_set_invoice_currency", { p_sale_id: ctx.saleId, p_currency: "DOL", p_fx: 1000 });
    expect(r.error?.message).toMatch(/feature_disabled: arca_moneda_extranjera/);
    const { doc } = await sell(1000);
    expect(doc).toMatchObject({ mon_id: null });
  });
});
