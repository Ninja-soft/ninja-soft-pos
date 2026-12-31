// @vitest-environment node
// =============================================================================
// Facturación electrónica ARCA (ADR-072, migraciones 20261101100000 a
// 20261101100200): secretos ilegibles, RLS por negocio y rol, gating por plan,
// encolado por trigger sin frenar la venta, checklist de producción, cola con
// dead-letter, contingencia CAEA y aislamiento del staff interno.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos. No llama a
// ARCA: la Edge no interviene (el worker se simula con las RPC de service_role).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `arca-test-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  cashier: User;
  ownerB: User;
  userIds: string[];
  storeId: string;
  productId: string;
  docId: string;
  saleId: string;
};
const ctx = {} as Ctx;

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

describe.skipIf(!enabled)("facturación ARCA · RLS, gating, cola y contingencia", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: t, error } = await admin
      .from("tenants")
      .insert([
        { name: `Arca A ${STAMP}`, slug: `aa-${STAMP}`, status: "active" },
        { name: `Arca B ${STAMP}`, slug: `ab-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (error || !t) throw error ?? new Error("tenants");
    const rows = t as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `aa-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `ab-${STAMP}`)!.id;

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

    const { data: prod, error: pErr } = await ctx.owner.client
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Prod ${STAMP}`, price: 121, tax_rate_code: "21" } as never)
      .select("id")
      .single();
    if (pErr || !prod) throw pErr ?? new Error("product");
    ctx.productId = (prod as { id: string }).id;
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

  it("certificados, tickets y plataforma: ilegibles para todos por PostgREST", async () => {
    await rpc(ctx.admin, "arca_certificate_store", {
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
    for (const table of ["arca_certificates", "arca_tickets", "arca_platform", "arca_platform_tickets"]) {
      const r = await ctx.owner.client.from(table as never).select("*");
      expect(r.error !== null || (r.data ?? []).length === 0, table).toBe(true);
    }
    const ins = await ctx.owner.client
      .from("arca_certificates" as never)
      .insert({ tenant_id: ctx.tenant, environment: "produccion", key_enc: "v1:x", cert_pem: "-----BEGIN CERTIFICATE-----x" } as never);
    expect(ins.error).not.toBeNull();
    const cfg = await rpc(ctx.owner.client, "arca_config_get");
    expect(cfg.error).toBeNull();
    const certs = (cfg.data as { certificates: Record<string, unknown>[] }).certificates;
    expect(certs).toHaveLength(1);
    expect(certs[0]).not.toHaveProperty("key_enc");
    expect(certs[0]).not.toHaveProperty("cert_pem");
  });

  it("configuración: dueño sí; cajero no; negocio sin plan no; delegado no disponible", async () => {
    const caj = await rpc(ctx.cashier.client, "arca_config_get");
    expect(caj.error?.message).toMatch(/forbidden/);
    const cajSave = await rpc(ctx.cashier.client, "arca_settings_save", { p: { enabled: true } });
    expect(cajSave.error?.message).toMatch(/forbidden/);
    const b = await rpc(ctx.ownerB.client, "arca_settings_save", { p: { enabled: true } });
    expect(b.error?.message).toMatch(/feature_not_in_plan: facturacion_afip/);
    const del = await rpc(ctx.owner.client, "arca_settings_save", { p: { auth_mode: "delegado" } });
    expect(del.error?.message).toMatch(/platform_not_configured/);
    const ok = await rpc(ctx.owner.client, "arca_settings_save", { p: { enabled: true } });
    expect(ok.error).toBeNull();
    expect(ok.data).toMatchObject({ enabled: true, auth_mode: "propio", environment: "homologacion" });
    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("tenant_id", ctx.tenant)
      .in("action", ["arca_settings_updated", "arca_certificate_uploaded"]);
    expect((logs ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("la venta se completa y la factura B queda en la cola, visible para el cajero y no para otro negocio", async () => {
    const r = await rpc(ctx.cashier.client, "create_sale", {
      p_items: [{ product_id: ctx.productId, quantity: 1, unit_price: 121, discount: 0 }],
      p_payments: [{ method: "cash", amount: 121 }],
    });
    expect(r.error).toBeNull();
    ctx.saleId = (r.data as { sale_id: string }).sale_id;
    const { data: docs } = await ctx.cashier.client
      .from("fiscal_documents" as never)
      .select("id, status, cbte_tipo, pto_vta, origin, environment")
      .eq("sale_id", ctx.saleId);
    expect(docs).toEqual([expect.objectContaining({ status: "pendiente", cbte_tipo: 6, pto_vta: 3, origin: "sale", environment: "homologacion" })]);
    ctx.docId = (docs as { id: string }[])[0]!.id;
    const other = await ctx.ownerB.client.from("fiscal_documents" as never).select("id").eq("sale_id", ctx.saleId);
    expect(other.data ?? []).toHaveLength(0);
    const direct = await ctx.owner.client
      .from("fiscal_documents" as never)
      .update({ status: "aprobado", cae: "12345678901234" } as never)
      .eq("id", ctx.docId)
      .select("id");
    expect(direct.error !== null || (direct.data ?? []).length === 0).toBe(true);
    const st = await rpc(ctx.cashier.client, "arca_status");
    expect(st.data).toMatchObject({ enabled: true, contingency: false, pending: 1 });
  });

  it("worker: toma con lease, número antes de mandar, aprobado con CAE; dead-letter tras agotar reintentos", async () => {
    const claim = await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_limit: 5 });
    expect(claim.data).toEqual([expect.objectContaining({ id: ctx.docId, recovering: false })]);
    const again = await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_limit: 5 });
    expect(again.data).toEqual([]);
    const caj = await rpc(ctx.cashier.client, "arca_claim", { p_tenant: ctx.tenant });
    expect(caj.error).not.toBeNull();
    // FIS-001: la foto trae el momento real de la venta offline.
    const soldAt = "2026-10-12T22:15:00+00:00";
    await ctx.admin.from("sales").update({ offline_sold_at: soldAt } as never).eq("id", ctx.saleId);
    const snap = await rpc(ctx.admin, "arca_snapshot", { p_doc: ctx.docId });
    expect(new Date(String((snap.data as { sale: { offline_sold_at: string } }).sale.offline_sold_at)).toISOString()).toBe(
      new Date(soldAt).toISOString(),
    );
    // FIS-001: evento fecha_ajustada, idempotente y sólo para service_role.
    const evP = { action: "fecha_ajustada", error_code: "ventana_arca", error_msg: "Venta del 2026-10-05; comprobante con fecha 2026-10-08." };
    expect((await rpc(ctx.admin, "arca_log_event", { p_doc: ctx.docId, p: evP })).data).toBe(true);
    expect((await rpc(ctx.admin, "arca_log_event", { p_doc: ctx.docId, p: evP })).data).toBe(false);
    expect((await rpc(ctx.admin, "arca_log_event", { p_doc: ctx.docId, p: { ...evP, action: "FECAESolicitar" } })).error).not.toBeNull();
    expect((await rpc(ctx.owner.client, "arca_log_event", { p_doc: ctx.docId, p: evP })).error).not.toBeNull();
    const { data: evs } = await ctx.owner.client
      .from("fiscal_document_events" as never)
      .select("action, outcome, error_code")
      .eq("document_id", ctx.docId)
      .eq("action", "fecha_ajustada");
    expect(evs).toEqual([{ action: "fecha_ajustada", outcome: "ok", error_code: "ventana_arca" }]);
    await rpc(ctx.admin, "arca_mark_sending", { p_doc: ctx.docId, p: { cbte_nro: 12, cbte_fch: "2026-10-13", concepto: 1, doc_tipo: 99, doc_nro: "0" } });
    const ok = await rpc(ctx.admin, "arca_apply_result", {
      p_doc: ctx.docId,
      p: { outcome: "aprobado", cbte_nro: 12, cbte_fch: "2026-10-13", cae: "76412345678901", cae_vto: "2026-10-23", qr_url: "https://www.afip.gob.ar/fe/qr/?p=e30=" },
    });
    expect(ok.data).toMatchObject({ status: "aprobado" });
    const { data: doc } = await ctx.cashier.client.from("fiscal_documents" as never).select("status, cae, cbte_nro").eq("id", ctx.docId).single();
    expect(doc).toMatchObject({ status: "aprobado", cae: "76412345678901", cbte_nro: 12 });

    // FIS-003 (ADR-244): reenvío con CAE. Producción, flag, envío provisorio previo e idempotencia cae:{doc}.
    const enq = () => rpc(ctx.admin, "arca_cae_email_enqueue", { p_doc: ctx.docId });
    expect((await enq()).data).toMatchObject({ queued: false, reason: "homologacion" });
    await ctx.admin.from("fiscal_documents" as never).update({ environment: "produccion" } as never).eq("id", ctx.docId);
    expect((await enq()).data).toMatchObject({ queued: false, reason: "flag_apagado" });
    expect((await rpc(ctx.cashier.client, "arca_settings_save", { p: { email_on_cae: true } })).error).not.toBeNull();
    const flagOn = await rpc(ctx.owner.client, "arca_settings_save", { p: { email_on_cae: true } });
    expect(flagOn.error).toBeNull();
    expect(flagOn.data).toMatchObject({ email_on_cae: true });
    expect((await enq()).data).toMatchObject({ queued: false, reason: "sin_envio_previo" });
    await ctx.admin
      .from("sales")
      .update({ receipt_email_to: "Cliente@Test.local", receipt_emailed_at: "2020-01-01T00:00:00Z" } as never)
      .eq("id", ctx.saleId);
    expect((await enq()).data).toMatchObject({
      queued: true,
      to: "cliente@test.local",
      idempotency_key: `cae:${ctx.docId}`,
      cae: "76412345678901",
      cbte_nro: 12,
    });
    expect((await enq()).data).toMatchObject({ queued: false, reason: "duplicado" });
    expect((await rpc(ctx.owner.client, "arca_cae_email_enqueue", { p_doc: ctx.docId })).error).not.toBeNull();
    const { data: queued } = await ctx.admin
      .from("system_emails")
      .select("recipient, kind, status")
      .eq("tenant_id", ctx.tenant)
      .eq("kind", "receipt");
    expect(queued).toEqual([{ recipient: "cliente@test.local", kind: "receipt", status: "pending" }]);
    const { data: caeEv } = await ctx.admin
      .from("fiscal_document_events" as never)
      .select("outcome, error_code")
      .eq("document_id", ctx.docId)
      .eq("action", "email_cae");
    expect(caeEv).toEqual([{ outcome: "encolado", error_code: `cae:${ctx.docId}` }]);
    await ctx.admin.from("fiscal_documents" as never).update({ environment: "homologacion" } as never).eq("id", ctx.docId);
    await rpc(ctx.owner.client, "arca_settings_save", { p: { email_on_cae: false } });

    // Devolución → NC pendiente; se agotan los reintentos → dead-letter.
    const { data: ret } = await ctx.admin
      .from("sale_returns")
      .insert({ tenant_id: ctx.tenant, sale_id: ctx.saleId, number: 1, refund_method: "cash", total: 60.5 })
      .select("id")
      .single();
    expect(ret).toBeTruthy();
    const { data: nc } = await ctx.admin.from("fiscal_documents").select("id, status, cbte_tipo, assoc_document_id").eq("return_id", (ret as { id: string }).id).single();
    expect(nc).toMatchObject({ status: "pendiente", cbte_tipo: 8, assoc_document_id: ctx.docId });
    await ctx.admin.from("fiscal_documents").update({ status: "enviando", attempts: 10 }).eq("id", (nc as { id: string }).id);
    const dead = await rpc(ctx.admin, "arca_apply_result", { p_doc: (nc as { id: string }).id, p: { outcome: "reintentar", error_code: "sin_respuesta", error_msg: "timeout" } });
    expect(dead.data).toMatchObject({ status: "requiere_accion", dead_letter: true });
    const retry = await rpc(ctx.owner.client, "arca_document_retry", { p_id: (nc as { id: string }).id });
    expect(retry.data).toMatchObject({ status: "pendiente" });
    const cajRetry = await rpc(ctx.cashier.client, "arca_document_retry", { p_id: (nc as { id: string }).id });
    expect(cajRetry.error?.message).toMatch(/forbidden/);
  });

  it("FIS-001: last_fch cuenta los de la serie con número esperando resultado", async () => {
    const sale = async () => {
      const r = await rpc(ctx.cashier.client, "create_sale", {
        p_items: [{ product_id: ctx.productId, quantity: 1, unit_price: 121, discount: 0 }],
        p_payments: [{ method: "cash", amount: 121 }],
      });
      expect(r.error).toBeNull();
      const { data } = await ctx.admin.from("fiscal_documents").select("id").eq("sale_id", (r.data as { sale_id: string }).sale_id).single();
      return (data as { id: string }).id;
    };
    const lastFch = async (id: string) =>
      (((await rpc(ctx.admin, "arca_snapshot", { p_doc: id })).data as { last_fch: string | null }).last_fch);
    const a = await sale();
    const b = await sale();
    // La factura B aprobada del test anterior es del 2026-10-13.
    expect(await lastFch(b)).toBe("2026-10-13");
    // A sale con número y fecha posteriores; el pedido de CAE queda incierto
    // (reintentar con keep_number → pendiente con número).
    await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_ids: [a] });
    await rpc(ctx.admin, "arca_mark_sending", { p_doc: a, p: { cbte_nro: 50, cbte_fch: "2026-10-20", concepto: 1, doc_tipo: 99, doc_nro: "0" } });
    const res = await rpc(ctx.admin, "arca_apply_result", { p_doc: a, p: { outcome: "reintentar", error_code: "sin_respuesta", error_msg: "timeout", keep_number: true } });
    expect(res.data).toMatchObject({ status: "pendiente" });
    expect(await lastFch(b)).toBe("2026-10-20");
    // El propio comprobante no se acota con su número anterior.
    expect(await lastFch(a)).toBe("2026-10-13");
    // Cancelado ya no cuenta.
    await ctx.admin.from("fiscal_documents").update({ status: "cancelado" } as never).eq("id", a);
    expect(await lastFch(b)).toBe("2026-10-13");
    await ctx.admin.from("fiscal_documents").update({ status: "cancelado" } as never).eq("id", b);
  });

  it("FIS-008: nro_taken cuando el número incierto ya lo aprobó otro de la serie", async () => {
    const sale = async () => {
      const r = await rpc(ctx.cashier.client, "create_sale", {
        p_items: [{ product_id: ctx.productId, quantity: 1, unit_price: 121, discount: 0 }],
        p_payments: [{ method: "cash", amount: 121 }],
      });
      expect(r.error).toBeNull();
      const { data } = await ctx.admin.from("fiscal_documents").select("id").eq("sale_id", (r.data as { sale_id: string }).sale_id).single();
      return (data as { id: string }).id;
    };
    const taken = async (id: string) => ((await rpc(ctx.admin, "arca_snapshot", { p_doc: id })).data as { nro_taken: boolean }).nro_taken;
    const a = await sale();
    const b = await sale();
    expect(await taken(a)).toBe(false);
    // A pide el 60 y queda incierta (timeout sin CAE).
    await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_ids: [a] });
    await rpc(ctx.admin, "arca_mark_sending", { p_doc: a, p: { cbte_nro: 60, cbte_fch: "2026-10-13", concepto: 1, doc_tipo: 99, doc_nro: "0" } });
    await rpc(ctx.admin, "arca_apply_result", { p_doc: a, p: { outcome: "reintentar", error_code: "sin_respuesta", error_msg: "timeout", keep_number: true } });
    expect(await taken(a)).toBe(false);
    // B sale antes del reintento de A con el mismo 60 y queda aprobada.
    await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_ids: [b] });
    await rpc(ctx.admin, "arca_mark_sending", { p_doc: b, p: { cbte_nro: 60, cbte_fch: "2026-10-13", concepto: 1, doc_tipo: 99, doc_nro: "0" } });
    const ok = await rpc(ctx.admin, "arca_apply_result", {
      p_doc: b,
      p: { outcome: "aprobado", cbte_nro: 60, cbte_fch: "2026-10-13", cae: "76412345670060", cae_vto: "2026-10-23", qr_url: "https://www.afip.gob.ar/fe/qr/?p=e30=" },
    });
    expect(ok.data).toMatchObject({ status: "aprobado" });
    expect(await taken(a)).toBe(true);
    expect(await taken(b)).toBe(false);
    await ctx.admin.from("fiscal_documents").update({ status: "cancelado" } as never).in("id", [a, b]);
  });

  it("FIS-071: barrido del reenvío con CAE (lease, backoff, tope, CAEA y guarda contra send_receipt_email)", async () => {
    const past = () => new Date(Date.now() - 1000).toISOString();
    const claim = () => rpc(ctx.admin, "arca_cae_email_claim", { p_limit: 5 });
    const finish = (email: string, attempt: number, ok: boolean, error: string | null = null) =>
      rpc(ctx.admin, "arca_cae_email_finish", { p_email: email, p_attempt: attempt, p_ok: ok, p_error: error, p_subject: ok ? "Asunto final" : null });
    type Mail = { status: string; attempts: number; next_attempt_at: string | null; error_message: string | null; subject: string };
    const mail = async (id: string) =>
      (await ctx.admin.from("system_emails").select("status, attempts, next_attempt_at, error_message, subject").eq("id", id).single()).data as Mail;
    const outcomes = async (doc: string) =>
      (
        ((await ctx.admin.from("fiscal_document_events" as never).select("outcome, created_at").eq("document_id", doc).eq("action", "email_cae").order("created_at"))
          .data ?? []) as { outcome: string }[]
      ).map((e) => e.outcome);
    const queuedId = async (doc: string) =>
      (
        (
          await ctx.admin
            .from("fiscal_document_events" as never)
            .select("error_msg")
            .eq("document_id", doc)
            .eq("action", "email_cae")
            .eq("outcome", "encolado")
            .maybeSingle()
        ).data as { error_msg: string } | null
      )?.error_msg ?? null;

    // Sólo service_role.
    expect((await rpc(ctx.owner.client, "arca_cae_email_claim", {})).error).not.toBeNull();
    expect((await rpc(ctx.owner.client, "arca_cae_email_finish", { p_email: ctx.docId, p_attempt: 1, p_ok: true })).error).not.toBeNull();

    await ctx.admin.from("fiscal_documents" as never).update({ environment: "produccion" } as never).eq("id", ctx.docId);
    expect((await rpc(ctx.owner.client, "arca_settings_save", { p: { email_on_cae: true } })).error).toBeNull();
    const m1 = (await queuedId(ctx.docId))!;
    expect(m1).toBeTruthy();

    // Gap 2: el 'pending' que dejó FIS-003 (la Edge nunca lo cerró) se toma con lease.
    expect((await rpc(ctx.admin, "arca_any_due")).data).toBe(true);
    const c1 = await claim();
    expect(c1.error).toBeNull();
    expect(c1.data).toEqual([
      expect.objectContaining({ email_id: m1, attempt: 1, document_id: ctx.docId, emission_type: "CAE", to: "cliente@test.local", cae: "76412345678901" }),
    ]);
    expect((await claim()).data).toEqual([]);
    // La Edge muere: vencido el lease se retoma (intento 2) y el cierre del intento viejo no pisa.
    await ctx.admin.from("system_emails").update({ next_attempt_at: past() }).eq("id", m1);
    expect((await claim()).data).toEqual([expect.objectContaining({ email_id: m1, attempt: 2 })]);
    expect((await finish(m1, 1, true)).data).toMatchObject({ ok: false, reason: "lease_perdido" });

    // Gap 1: falla → 'failed' con backoff; no se toma antes de tiempo; después sale.
    expect((await finish(m1, 2, false, "smtp 421")).data).toMatchObject({ ok: true, status: "failed", final: false });
    const f = await mail(m1);
    expect(f).toMatchObject({ status: "failed", attempts: 2, error_message: "smtp 421" });
    expect(new Date(String(f.next_attempt_at)).getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect((await claim()).data).toEqual([]);
    await ctx.admin.from("system_emails").update({ next_attempt_at: past() }).eq("id", m1);
    expect((await claim()).data).toEqual([expect.objectContaining({ email_id: m1, attempt: 3 })]);
    expect((await finish(m1, 3, true)).data).toMatchObject({ ok: true, status: "sent", final: true });
    expect(await mail(m1)).toMatchObject({ status: "sent", attempts: 3, next_attempt_at: null, subject: "Asunto final" });
    expect((await finish(m1, 3, true)).data).toMatchObject({ ok: false, reason: "lease_perdido" });
    expect((await claim()).data).toEqual([]);
    expect(await outcomes(ctx.docId)).toEqual(["encolado", "fallido", "enviado"]);
    const { data: aud } = await ctx.admin.from("audit_logs").select("action").eq("entity_id", ctx.saleId).like("action", "receipt_cae_email%");
    expect(aud).toEqual([{ action: "receipt_cae_emailed" }]);

    // Tope: un lease vencido que ya gastó los 5 intentos queda 'failed' definitivo.
    await ctx.admin.from("system_emails").update({ status: "pending", attempts: 5, next_attempt_at: past() }).eq("id", m1);
    expect((await claim()).data).toEqual([]);
    expect(await mail(m1)).toMatchObject({ status: "failed", attempts: 5, next_attempt_at: null, error_message: "lease_vencido" });
    expect((await claim()).data).toEqual([]);

    // Gaps 3 y 4: comprobante CAEA aprobado mientras send_receipt_email mandaba el provisorio.
    const r = await rpc(ctx.cashier.client, "create_sale", {
      p_items: [{ product_id: ctx.productId, quantity: 1, unit_price: 121, discount: 0 }],
      p_payments: [{ method: "cash", amount: 121 }],
    });
    expect(r.error).toBeNull();
    const sale2 = (r.data as { sale_id: string }).sale_id;
    const { data: d2 } = await ctx.admin.from("fiscal_documents").select("id").eq("sale_id", sale2).single();
    const doc2 = (d2 as { id: string }).id;
    await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_ids: [doc2] });
    await rpc(ctx.admin, "arca_mark_sending", { p_doc: doc2, p: { cbte_nro: 70, cbte_fch: "2026-10-13", concepto: 1, doc_tipo: 99, doc_nro: "0" } });
    const ap = await rpc(ctx.admin, "arca_apply_result", {
      p_doc: doc2,
      p: { outcome: "aprobado", cbte_nro: 70, cbte_fch: "2026-10-13", cae: "31423456780070", cae_vto: "2026-10-31", qr_url: "https://www.afip.gob.ar/fe/qr/?p=e30=" },
    });
    expect(ap.data).toMatchObject({ status: "aprobado" });
    await ctx.admin.from("fiscal_documents" as never).update({ environment: "produccion", emission_type: "CAEA" } as never).eq("id", doc2);
    // Al aprobar, el provisorio todavía no estaba grabado: el encolado no lo ve.
    expect((await rpc(ctx.admin, "arca_cae_email_enqueue", { p_doc: doc2 })).data).toMatchObject({ queued: false, reason: "sin_envio_previo" });
    const { data: dd } = await ctx.admin.from("fiscal_documents").select("approved_at").eq("id", doc2).single();
    const approvedAt = new Date(String((dd as { approved_at: string }).approved_at)).getTime();
    // send_receipt_email grabó al terminar la hora en que EMPEZÓ (antes del CAE)
    // y hay otro envío en curso al mismo cliente (su fila 'pending' de bitácora).
    await ctx.admin
      .from("sales")
      .update({ receipt_email_to: "otro@test.local", receipt_emailed_at: new Date(approvedAt - 5000).toISOString() } as never)
      .eq("id", sale2);
    const { data: inflight } = await ctx.admin
      .from("system_emails")
      .insert({ tenant_id: ctx.tenant, recipient: "otro@test.local", subject: "Tu comprobante", kind: "receipt", status: "pending" })
      .select("id")
      .single();
    const inflightId = (inflight as { id: string }).id;
    // El barrido lo encola (misma idempotencia) pero espera al envío en curso.
    expect((await rpc(ctx.admin, "arca_any_due")).data).toBe(true);
    expect((await claim()).data).toEqual([]);
    const m2 = (await queuedId(doc2))!;
    expect(m2).toBeTruthy();
    const w = await mail(m2);
    expect(w).toMatchObject({ status: "pending", attempts: 0 });
    expect(new Date(String(w.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
    // El envío en curso era otro provisorio: termina sin tocar el sello → el reenvío CAEA sale.
    await ctx.admin.from("system_emails").update({ status: "sent" }).eq("id", inflightId);
    await ctx.admin.from("system_emails").update({ next_attempt_at: past() }).eq("id", m2);
    expect((await claim()).data).toEqual([
      expect.objectContaining({ email_id: m2, attempt: 1, document_id: doc2, emission_type: "CAEA", cae: "31423456780070", to: "otro@test.local" }),
    ]);
    expect((await finish(m2, 1, false, "timeout")).data).toMatchObject({ ok: true, status: "failed" });
    // Mientras espera el reintento, el cajero le manda el comprobante YA con CAE:
    // el reintento se omite (no le llegan dos).
    await ctx.admin.from("sales").update({ receipt_emailed_at: new Date().toISOString() } as never).eq("id", sale2);
    await ctx.admin.from("system_emails").update({ next_attempt_at: past() }).eq("id", m2);
    expect((await claim()).data).toEqual([]);
    expect(await mail(m2)).toMatchObject({ status: "failed", next_attempt_at: null, error_message: "omitido: enviado_con_cae" });
    expect(await outcomes(doc2)).toEqual(["encolado", "fallido", "omitido"]);
    expect((await claim()).data).toEqual([]);

    await ctx.admin.from("fiscal_documents" as never).update({ environment: "homologacion" } as never).eq("id", ctx.docId);
    await ctx.admin.from("fiscal_documents" as never).update({ status: "cancelado", environment: "homologacion" } as never).eq("id", doc2);
    await rpc(ctx.owner.client, "arca_settings_save", { p: { email_on_cae: false } });
  });

  it("producción bloqueada sin checklist; contingencia CAEA con punto de venta exclusivo", async () => {
    const prod = await rpc(ctx.owner.client, "arca_set_environment", { p_environment: "produccion", p_reason: "test" });
    expect(prod.error?.message).toMatch(/checklist_incomplete/);
    const inUse = await rpc(ctx.owner.client, "arca_settings_save", { p: { caea_enabled: true, caea_pto_vta: 3 } });
    expect(inUse.error?.message).toMatch(/caea_pto_vta_in_use/);
    const on = await rpc(ctx.owner.client, "arca_settings_save", { p: { caea_enabled: true, caea_pto_vta: 90 } });
    expect(on.error).toBeNull();
    const tasks = await rpc(ctx.admin, "arca_caea_tasks", { p_tenant: ctx.tenant });
    expect((tasks.data as { request: unknown[] }).request.length).toBeGreaterThan(0);

    const today = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
    const d = Number(today.slice(8, 10));
    await rpc(ctx.admin, "arca_caea_store", {
      p_tenant: ctx.tenant,
      p_env: "homologacion",
      p: {
        periodo: Number(today.slice(0, 4) + today.slice(5, 7)),
        orden: d <= 15 ? 1 : 2,
        caea: "31423456789012",
        fch_vig_desde: today,
        fch_vig_hasta: today,
        fch_tope_inf: today,
      },
    });
    const r = await rpc(ctx.cashier.client, "create_sale", {
      p_items: [{ product_id: ctx.productId, quantity: 1, unit_price: 121, discount: 0 }],
      p_payments: [{ method: "cash", amount: 121 }],
    });
    const saleId = (r.data as { sale_id: string }).sale_id;
    const { data: doc } = await ctx.admin.from("fiscal_documents").select("id").eq("sale_id", saleId).single();
    const id = (doc as { id: string }).id;
    await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_ids: [id] });
    const issued = await rpc(ctx.admin, "arca_caea_issue", { p_doc: id, p: { error_code: "sin_respuesta" } });
    expect(issued.data).toMatchObject({ caea: "31423456789012", pto_vta: 90, cbte_nro: 1 });
    const st = await rpc(ctx.cashier.client, "arca_status");
    expect(st.data).toMatchObject({ contingency: true });
    const inf = await rpc(ctx.admin, "arca_caea_inform_result", { p_doc: id, p: { outcome: "rechazado", error_code: "1504", error_msg: "x" } });
    expect(inf.data).toMatchObject({ status: "requiere_accion", inform_status: "rechazado" });
  });

  it("staff interno: sin fugas de is_internal en policies", async () => {
    const { data: leaks, error } = await ctx.admin.rpc("rls_internal_scope_leaks" as never);
    expect(error).toBeNull();
    expect(leaks ?? []).toHaveLength(0);
  });
});
