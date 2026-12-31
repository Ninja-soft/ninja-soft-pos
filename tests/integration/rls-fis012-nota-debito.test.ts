// @vitest-environment node
// =============================================================================
// FIS-012 (ADR-288): nota de débito del negocio (arca_enqueue_debit_note,
// migración 20270211100000).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos. No llama a
// ARCA: el worker se simula con las RPC de service_role.
//
// Escenario (negocio A con facturación en homologación):
//   · Venta de $10.000 (21 %) facturada B. Antes del CAE: la ND se rechaza.
//   · Con la factura aprobada: el cajero no puede (forbidden, sin escribir);
//     el dueño hace una ND de $1.210 → ND B (tipo 7) pendiente, asociada a la
//     factura, con su punto de venta, motivo y auditoría. La foto del worker
//     trae la factura asociada y arca_claim la toma. Misma clave → la misma
//     ND; otra clave → otra ND de la misma factura. Validaciones de motivo e
//     importe. El reproceso deja la ND como ND. La venta ya no se anula.
// Negocio B (otro dueño) no ve la ND ni puede hacerla. Negocio C sin
// facturacion_afip en el plan → feature_not_in_plan.
// FIS-012b (migración 20270211140000): sin el flag `arca_debit_notes` del
// negocio (apagado por defecto) → feature_disabled sin escribir; con el
// override prendido funciona; apagado otra vez → feature_disabled.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `fis012-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type RpcRes = { data: unknown; error: { message: string; code?: string; details?: string } | null };
type DebitRes = { ok: boolean; duplicate: boolean; id: string; status: string; cbte_tipo: number; letter: string; amount: number };

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  tenantC: string;
  owner: User;
  cashier: User;
  ownerB: User;
  ownerC: User;
  userIds: string[];
  storeId: string;
  productId: string;
  saleId: string;
  invoiceId: string;
  debit: DebitRes;
  debit2: DebitRes;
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

async function newTenant(name: string, addons: string[]) {
  const { data, error } = await ctx.admin
    .from("tenants")
    .insert({ name, slug: `${name.toLowerCase().replace(/\s+/g, "-")}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("tenant");
  const id = (data as { id: string }).id;
  if (addons.length) {
    const { error: aErr } = await ctx.admin
      .from("subscription_addons")
      .insert(addons.map((k) => ({ tenant_id: id, addon_key: k, status: "active", source: "granted" })) as never);
    if (aErr) throw aErr;
  }
  return id;
}

// FIS-012b: override del negocio, como internal_set_flag desde el panel interno.
async function setDebitFlag(tenantId: string, enabled: boolean) {
  const { data: ff, error } = await ctx.admin.from("feature_flags").select("id").eq("key", "arca_debit_notes").single();
  if (error || !ff) throw error ?? new Error("flag arca_debit_notes sin sembrar");
  const { error: uErr } = await ctx.admin
    .from("tenant_feature_flags")
    .upsert({ tenant_id: tenantId, feature_flag_id: (ff as { id: string }).id, enabled }, { onConflict: "tenant_id,feature_flag_id" });
  if (uErr) throw uErr;
}

async function debitCount() {
  const { count } = await ctx.admin
    .from("fiscal_documents")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", ctx.tenant)
    .eq("origin", "debit");
  return count ?? 0;
}

describe.skipIf(!enabled)("FIS-012 · nota de débito del negocio", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.tenant = await newTenant(`ND A ${STAMP}`, ["facturacion_afip"]);
    ctx.tenantB = await newTenant(`ND B ${STAMP}`, ["facturacion_afip"]);
    ctx.tenantC = await newTenant(`ND C ${STAMP}`, []);
    ctx.owner = await makeUser(`owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(`caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.ownerB = await makeUser(`ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.ownerC = await makeUser(`ownerc-${STAMP}@test.local`, ctx.tenantC, "owner");

    const tax = await rpc(ctx.owner.client, "tax_settings_save", { p: { iva_condition: "responsable_inscripto", cuit: "30-50000000-3" } });
    if (tax.error) throw new Error(tax.error.message);

    const { data: store, error: sErr } = await ctx.owner.client
      .from("stores")
      .insert({ name: "Centro", afip_pos_number: 3 } as never)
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

    const { data: prod, error: pErr } = await ctx.admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Prod ${STAMP}`, price: 10000, tax_rate_code: "21", stock: 10 } as never)
      .select("id")
      .single();
    if (pErr || !prod) throw pErr ?? new Error("product");
    ctx.productId = (prod as { id: string }).id;

    // ARCA prendido en homologación (sin llamar a ARCA).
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
    if (!admin) return;
    for (const t of [ctx.tenant, ctx.tenantB, ctx.tenantC].filter(Boolean)) {
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      await admin.from("tenant_feature_flags").delete().eq("tenant_id", t);
      await admin.from("audit_logs").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("venta de $10.000 facturada B; sin CAE todavía la ND se rechaza", async () => {
    const r = await rpc(ctx.cashier.client, "create_sale", {
      p_items: [{ product_id: ctx.productId, quantity: 1, unit_price: 10000, discount: 0 }],
      p_payments: [{ method: "cash", amount: 10000 }],
    });
    expect(r.error).toBeNull();
    ctx.saleId = (r.data as { sale_id: string }).sale_id;
    const { data: docs } = await ctx.admin.from("fiscal_documents").select("id, origin, cbte_tipo").eq("sale_id", ctx.saleId);
    expect(docs).toEqual([expect.objectContaining({ origin: "sale", cbte_tipo: 6 })]);
    ctx.invoiceId = (docs as { id: string }[])[0]!.id;

    // FIS-012b: el flag viene apagado (default del catálogo, sin override).
    const { data: flag } = await ctx.admin.from("feature_flags").select("default_enabled").eq("key", "arca_debit_notes").single();
    expect(flag).toEqual({ default_enabled: false });
    const off = await rpc(ctx.owner.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 100,
      p_reason: "Interés: mora",
    });
    expect(off.error?.message).toMatch(/feature_disabled: arca_debit_notes/);
    expect(await debitCount()).toBe(0);
    await setDebitFlag(ctx.tenant, true);
    await setDebitFlag(ctx.tenantB, true);

    const early = await rpc(ctx.owner.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 100,
      p_reason: "Interés: mora",
    });
    expect(early.error?.message).toMatch(/invoice_not_approved/);

    await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_ids: [ctx.invoiceId] });
    await rpc(ctx.admin, "arca_mark_sending", {
      p_doc: ctx.invoiceId,
      p: { cbte_nro: 21, cbte_fch: "2026-12-28", concepto: 1, doc_tipo: 99, doc_nro: "0" },
    });
    const ok = await rpc(ctx.admin, "arca_apply_result", {
      p_doc: ctx.invoiceId,
      p: { outcome: "aprobado", cbte_nro: 21, cbte_fch: "2026-12-28", cae: "76412345678901", cae_vto: "2027-01-07" },
    });
    expect(ok.data).toMatchObject({ status: "aprobado" });
  });

  it("un cajero sin permiso recibe forbidden y no escribe nada", async () => {
    const r = await rpc(ctx.cashier.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 1210,
      p_reason: "Interés: mora",
    });
    expect(r.error?.message).toMatch(/forbidden/);
    expect(await debitCount()).toBe(0);
  });

  it("el dueño hace una ND B de $1.210: pendiente, tipo 7, asociada a la factura y auditada", async () => {
    const r = await rpc(ctx.owner.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 1210,
      p_reason: "Interés: pago fuera de término",
      p_idempotency_key: `k1-${STAMP}`,
    });
    expect(r.error).toBeNull();
    ctx.debit = r.data as DebitRes;
    expect(ctx.debit).toMatchObject({ ok: true, duplicate: false, status: "pendiente", cbte_tipo: 7, letter: "B" });
    expect(Number(ctx.debit.amount)).toBe(1210);

    const { data: doc } = await ctx.admin
      .from("fiscal_documents")
      .select("origin, sale_id, assoc_document_id, cbte_letter, cbte_tipo, pto_vta, environment, imp_total, status, debit_reason, concepto")
      .eq("id", ctx.debit.id)
      .single();
    expect(doc).toMatchObject({
      origin: "debit",
      sale_id: ctx.saleId,
      assoc_document_id: ctx.invoiceId,
      cbte_letter: "B",
      cbte_tipo: 7,
      pto_vta: 3,
      environment: "homologacion",
      status: "pendiente",
      debit_reason: "Interés: pago fuera de término",
      concepto: 1,
    });
    expect(Number((doc as { imp_total: number }).imp_total)).toBe(1210);

    // La foto del worker: la ND con su importe, la venta entera y la factura asociada.
    const snap = (await rpc(ctx.admin, "arca_snapshot", { p_doc: ctx.debit.id })).data as {
      document: { origin: string; imp_total: number; cbte_tipo: number };
      sale: { total: number };
      assoc: { cbte_tipo: number; pto_vta: number; cbte_nro: number } | null;
    };
    expect(snap.document).toMatchObject({ origin: "debit", cbte_tipo: 7 });
    expect(Number(snap.sale.total)).toBe(10000);
    expect(snap.assoc).toMatchObject({ cbte_tipo: 6, pto_vta: 3, cbte_nro: 21 });

    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("action, entity_id, reason")
      .eq("tenant_id", ctx.tenant)
      .eq("action", "arca_debit_note_enqueued");
    expect(logs).toEqual([{ action: "arca_debit_note_enqueued", entity_id: ctx.debit.id, reason: "Interés: pago fuera de término" }]);
  });

  it("la ve el negocio (RLS de la venta) y no otro negocio", async () => {
    const mine = await ctx.owner.client.from("fiscal_documents" as never).select("id").eq("id", ctx.debit.id);
    expect(mine.data ?? []).toHaveLength(1);
    const other = await ctx.ownerB.client.from("fiscal_documents" as never).select("id").eq("id", ctx.debit.id);
    expect(other.data ?? []).toHaveLength(0);
  });

  it("idempotente por clave; otra clave hace otra ND de la misma factura", async () => {
    const again = await rpc(ctx.owner.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 1210,
      p_reason: "Interés: pago fuera de término",
      p_idempotency_key: `k1-${STAMP}`,
    });
    expect(again.error).toBeNull();
    expect(again.data).toMatchObject({ duplicate: true, id: ctx.debit.id });
    expect(await debitCount()).toBe(1);

    const second = await rpc(ctx.owner.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 50.5,
      p_reason: "Recargo: pago con tarjeta",
      p_idempotency_key: `k2-${STAMP}`,
    });
    expect(second.error).toBeNull();
    ctx.debit2 = second.data as DebitRes;
    expect(ctx.debit2.id).not.toBe(ctx.debit.id);
    expect(await debitCount()).toBe(2);
  });

  it("valida motivo e importe", async () => {
    const noReason = await rpc(ctx.owner.client, "arca_enqueue_debit_note", { p_sale_id: ctx.saleId, p_amount: 10, p_reason: " " });
    expect(noReason.error?.message).toMatch(/reason_required/);
    const zero = await rpc(ctx.owner.client, "arca_enqueue_debit_note", { p_sale_id: ctx.saleId, p_amount: 0, p_reason: "Interés" });
    expect(zero.error?.message).toMatch(/invalid_amount/);
    expect(await debitCount()).toBe(2);
  });

  it("la cola la toma recién con la factura aprobada (arca_claim)", async () => {
    const r = await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_ids: [ctx.debit.id] });
    expect(r.error).toBeNull();
    expect((r.data as { id: string }[]).map((x) => x.id)).toEqual([ctx.debit.id]);
  });

  it("el reproceso de una ND sin número la deja como ND (tipo 7)", async () => {
    const rej = await rpc(ctx.admin, "arca_apply_result", {
      p_doc: ctx.debit2.id,
      p: { outcome: "requiere_accion", error_code: "600", error_msg: "prueba" },
    });
    expect(rej.error).toBeNull();
    const retry = await rpc(ctx.owner.client, "arca_document_retry", { p_id: ctx.debit2.id });
    expect(retry.error).toBeNull();
    const { data } = await ctx.admin.from("fiscal_documents").select("cbte_tipo, origin").eq("id", ctx.debit2.id).single();
    expect(data).toEqual({ cbte_tipo: 7, origin: "debit" });
  });

  it("una venta con ND no se anula", async () => {
    const v = await rpc(ctx.owner.client, "void_sale", { p_sale_id: ctx.saleId, p_reason: "Prueba de anulación" });
    expect(`${v.error?.message ?? ""} ${v.error?.details ?? ""}`).toMatch(/sale_has_debit_notes/);
    const { data } = await ctx.admin.from("sales").select("status").eq("id", ctx.saleId).single();
    expect((data as { status: string }).status).toBe("completed");
  });

  it("FIS-012b: con el flag apagado otra vez se rechaza sin escribir", async () => {
    await setDebitFlag(ctx.tenant, false);
    const r = await rpc(ctx.owner.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 10,
      p_reason: "Interés: mora",
      p_idempotency_key: `k3-${STAMP}`,
    });
    expect(r.error?.message).toMatch(/feature_disabled: arca_debit_notes/);
    expect(await debitCount()).toBe(2);
  });

  it("otro negocio no la puede hacer sobre esta venta; sin el plan, feature_not_in_plan", async () => {
    const b = await rpc(ctx.ownerB.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 100,
      p_reason: "Interés: mora",
    });
    expect(b.error?.message).toMatch(/sale_not_found/);
    const c = await rpc(ctx.ownerC.client, "arca_enqueue_debit_note", {
      p_sale_id: ctx.saleId,
      p_amount: 100,
      p_reason: "Interés: mora",
    });
    expect(c.error?.message).toMatch(/feature_not_in_plan/);
    expect(await debitCount()).toBe(2);
  });
});
