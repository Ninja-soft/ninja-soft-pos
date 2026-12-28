// @vitest-environment node
// =============================================================================
// FIS-055 (H133 · ADR-237): botón de arrepentimiento (migración
// 20270204160000_fis055_boton_arrepentimiento).
//   · anon no lee ni escribe platform_withdrawal_requests: sólo crea pedidos
//     por public_withdrawal_request (código, email encolado, honeypot, tope por
//     email).
//   · El dueño dentro de los 10 días: pedido received y la baja programada;
//     repetirlo devuelve el mismo. Fuera de término: rechazado con motivo.
//     El cajero no puede.
//   · Staff: soporte sin Cobranzas no opera; aprobar cancela la suscripción y
//     congela el reintegro; un pedido fuera de término no se aprueba y uno en
//     término no se rechaza por plazo.
//   · Reintegro idempotente: un solo movimiento de reintegro, saldo en 0 y NC
//     pendiente; repetirlo no duplica nada.
//   · audit_logs de cada paso y rls_internal_scope_leaks() = 0.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos. El ledger y
// audit_logs son inmutables: el cleanup es best effort.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `arr-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const CODE_RE = /^ARR-\d{6}-[0-9A-F]{6}$/;

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

type Req = { id: string; code: string; status: string; tenant_id: string | null; refund_amount_cents: number | null; resolution_note: string | null };

const ctx = {} as {
  admin: SupabaseClient;
  anon: SupabaseClient;
  tenantA: string;
  tenantB: string;
  ownerBEmail: string;
  userIds: string[];
  ownerA: SupabaseClient;
  cashierA: SupabaseClient;
  ownerB: SupabaseClient;
  support: SupabaseClient;
  superAdmin: SupabaseClient;
  requestA: string;
};

async function signIn(email: string, internalScope: boolean): Promise<SupabaseClient> {
  const client = createClient(URL_!, ANON!, {
    auth: { persistSession: false },
    ...(internalScope ? { global: { headers: { "x-ninja-scope": "internal" } } } : {}),
  });
  const { error } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (error) throw error;
  return client;
}

async function makeUser(email: string, appMeta: Record<string, unknown>, membership?: { tenantId: string; role: string }): Promise<string> {
  const { data, error } = await ctx.admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true, app_metadata: appMeta });
  if (error) throw error;
  const id = data.user!.id;
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const level = appMeta.internal_level as string | undefined;
  if (level) await ctx.admin.from("users").update({ internal_level: level }).eq("id", id);
  if (membership) {
    await ctx.admin.from("tenant_users").insert({ tenant_id: membership.tenantId, user_id: id, role: membership.role, status: "active" });
  }
  ctx.userIds.push(id);
  return id;
}

async function makeTenant(slug: string, subscriptionAgeDays: number): Promise<string> {
  const { data: t, error } = await ctx.admin
    .from("tenants")
    .insert({ name: `Arrepentimiento ${slug}`, slug, status: "active", industry: "kiosco" })
    .select("id")
    .single();
  if (error) throw error;
  const id = (t as { id: string }).id;
  const { data: plan } = await ctx.admin.from("plans").select("id").eq("key", "start").is("tenant_id", null).single();
  const created = new Date(Date.now() - subscriptionAgeDays * 86_400_000);
  await ctx.admin.from("subscriptions").insert({
    tenant_id: id,
    plan_id: plan!.id,
    status: "active",
    billing_cycle: "monthly",
    created_at: created.toISOString(),
    current_period_start: created.toISOString(),
    current_period_end: new Date(created.getTime() + 30 * 86_400_000).toISOString(),
  });
  return id;
}

describe.skipIf(!enabled)("FIS-055 · botón de arrepentimiento", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.tenantA = await makeTenant(`${STAMP}-a`, 0);
    ctx.tenantB = await makeTenant(`${STAMP}-b`, 20);
    ctx.ownerBEmail = `owner-b-${STAMP}@test.local`;

    await makeUser(`owner-a-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, { tenantId: ctx.tenantA, role: "owner" });
    await makeUser(`cashier-a-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, { tenantId: ctx.tenantA, role: "cashier" });
    await makeUser(ctx.ownerBEmail, { current_tenant_id: ctx.tenantB }, { tenantId: ctx.tenantB, role: "owner" });
    await makeUser(`support-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    await makeUser(`super-${STAMP}@test.local`, { is_internal: true, internal_level: "super_admin" });

    ctx.ownerA = await signIn(`owner-a-${STAMP}@test.local`, false);
    ctx.cashierA = await signIn(`cashier-a-${STAMP}@test.local`, false);
    ctx.ownerB = await signIn(ctx.ownerBEmail, false);
    ctx.support = await signIn(`support-${STAMP}@test.local`, true);
    ctx.superAdmin = await signIn(`super-${STAMP}@test.local`, true);

    // Pago del primer período del negocio A (entra al ledger por el trigger).
    await ctx.admin.from("billing_records").insert({
      tenant_id: ctx.tenantA,
      amount: 1000,
      medium: "mp",
      period_start: new Date().toISOString().slice(0, 10),
      receipt_ref: `mp-${STAMP}`,
    });
  }, 180_000);

  afterAll(async () => {
    const safe = async (p: PromiseLike<unknown>) => {
      try {
        await p;
      } catch {
        /* best effort */
      }
    };
    if (!ctx.admin) return;
    for (const id of ctx.userIds) {
      await safe(ctx.admin.from("tenant_users").delete().eq("user_id", id));
      await safe(ctx.admin.auth.admin.deleteUser(id));
    }
  }, 120_000);

  it("anon no lee ni inserta la tabla directo", async () => {
    const read = await ctx.anon.from("platform_withdrawal_requests" as never).select("id");
    expect(read.error !== null || (read.data ?? []).length === 0).toBe(true);
    const ins = await ctx.anon
      .from("platform_withdrawal_requests" as never)
      .insert({ code: "ARR-000000-AAAAAA", source: "public", email: `x-${STAMP}@test.local` } as never);
    expect(ins.error).not.toBeNull();
    // Un dueño tampoco la lee.
    const owner = await ctx.ownerA.from("platform_withdrawal_requests" as never).select("id");
    expect(owner.error !== null || (owner.data ?? []).length === 0).toBe(true);
  });

  it("anon crea el pedido por la RPC: código, email encolado y tope por email", async () => {
    const email = `publico-${STAMP}@test.local`;
    const r = await rpc(ctx.anon, "public_withdrawal_request", { p_email: email, p_doc: "20-12345678-9", p_name: "Persona", p_reason: null, p_website: null });
    expect(r.error).toBeNull();
    const code = (r.data as { code: string }).code;
    expect(code).toMatch(CODE_RE);

    const { data: row } = await ctx.admin.from("platform_withdrawal_requests").select("status, tenant_id, doc_number, source").eq("code", code).single();
    expect(row).toMatchObject({ status: "received", tenant_id: null, doc_number: "20123456789", source: "public" });
    const { data: mails } = await ctx.admin.from("system_emails").select("subject").eq("recipient", email);
    expect((mails ?? []).some((m) => String((m as { subject: string }).subject).includes(code))).toBe(true);

    // Mismo email y documento: el mismo pedido, sin email nuevo.
    const again = await rpc(ctx.anon, "public_withdrawal_request", { p_email: email, p_doc: "20123456789" });
    expect((again.data as { code: string }).code).toBe(code);

    // Tope: 3 por email cada 10 minutos.
    const third = await rpc(ctx.anon, "public_withdrawal_request", { p_email: email, p_doc: "30123456" });
    expect(third.error).toBeNull();
    const fourth = await rpc(ctx.anon, "public_withdrawal_request", { p_email: email, p_doc: "30123457" });
    expect(fourth.error?.message).toMatch(/rate_limited/);
  });

  it("honeypot y validación", async () => {
    const bot = await rpc(ctx.anon, "public_withdrawal_request", { p_email: `bot-${STAMP}@test.local`, p_doc: "12345678", p_website: "http://spam" });
    expect(bot.error).toBeNull();
    expect((bot.data as { code: string | null }).code).toBeNull();
    const { data } = await ctx.admin.from("platform_withdrawal_requests").select("id").eq("email", `bot-${STAMP}@test.local`);
    expect(data ?? []).toHaveLength(0);
    const badDoc = await rpc(ctx.anon, "public_withdrawal_request", { p_email: `doc-${STAMP}@test.local`, p_doc: "12" });
    expect(badDoc.error?.message).toMatch(/invalid_doc/);
    const badMail = await rpc(ctx.anon, "public_withdrawal_request", { p_email: "no-es-un-email", p_doc: "12345678" });
    expect(badMail.error?.message).toMatch(/invalid_email/);
  });

  it("el cajero no puede pedir el arrepentimiento del negocio", async () => {
    const r = await rpc(ctx.cashierA, "owner_withdraw_subscription", { p_reason: null });
    expect(r.error?.message).toMatch(/forbidden/);
    const s = await rpc(ctx.cashierA, "my_withdrawal_status");
    expect(s.data).toBeNull();
  });

  it("dueño dentro de los 10 días: pedido recibido y baja programada; repetir devuelve el mismo", async () => {
    const before = await rpc(ctx.ownerA, "my_withdrawal_status");
    expect(before.error).toBeNull();
    expect(before.data).toMatchObject({ eligible: true, request: null });

    const r = await rpc(ctx.ownerA, "owner_withdraw_subscription", { p_reason: "No era lo que buscaba" });
    expect(r.error).toBeNull();
    const out = r.data as { code: string; status: string; existing: boolean };
    expect(out.status).toBe("received");
    expect(out.code).toMatch(CODE_RE);
    expect(out.existing).toBe(false);

    const { data: sub } = await ctx.admin.from("subscriptions").select("cancel_at_period_end").eq("tenant_id", ctx.tenantA).single();
    expect((sub as { cancel_at_period_end: boolean }).cancel_at_period_end).toBe(true);

    const again = await rpc(ctx.ownerA, "owner_withdraw_subscription", { p_reason: null });
    expect(again.data).toMatchObject({ code: out.code, existing: true });

    const { data: row } = await ctx.admin.from("platform_withdrawal_requests").select("id").eq("code", out.code).single();
    ctx.requestA = (row as { id: string }).id;
  });

  it("dueño fuera de término: rechazado con motivo", async () => {
    const r = await rpc(ctx.ownerB, "owner_withdraw_subscription", { p_reason: null });
    expect(r.error).toBeNull();
    const out = r.data as { status: string; resolution_note: string };
    expect(out.status).toBe("rejected_out_of_term");
    expect(out.resolution_note).toMatch(/Fuera de término/);
    const s = await rpc(ctx.ownerB, "my_withdrawal_status");
    expect(s.data).toMatchObject({ eligible: false, in_term: false });
  });

  it("staff: soporte sin Cobranzas no opera; un pedido fuera de término no se aprueba", async () => {
    const denied = await rpc(ctx.support, "internal_withdrawal_resolve", { p_request: ctx.requestA, p_action: "approve" });
    expect(denied.error?.message).toMatch(/forbidden/);
    const ownerDenied = await rpc(ctx.ownerA, "internal_withdrawal_requests", { p_status: null });
    expect(ownerDenied.error?.message).toMatch(/forbidden/);
    // Datos personales: soporte sin Cobranzas tampoco ve la bandeja ni la tabla.
    const supportList = await rpc(ctx.support, "internal_withdrawal_requests", { p_status: null });
    expect(supportList.error?.message).toMatch(/forbidden/);
    const supportRead = await ctx.support.from("platform_withdrawal_requests" as never).select("id");
    expect(supportRead.error !== null || (supportRead.data ?? []).length === 0).toBe(true);
    const staffList = await rpc(ctx.superAdmin, "internal_withdrawal_requests", { p_status: "received" });
    expect(staffList.error).toBeNull();
    expect((staffList.data as Req[]).some((r) => r.id === ctx.requestA)).toBe(true);

    // Pedido público del dueño de B: se vincula solo a su negocio.
    const pub = await rpc(ctx.anon, "public_withdrawal_request", { p_email: ctx.ownerBEmail, p_doc: "27111222" });
    expect(pub.error).toBeNull();
    const { data: row } = await ctx.admin
      .from("platform_withdrawal_requests")
      .select("id, tenant_id")
      .eq("code", (pub.data as { code: string }).code)
      .single();
    const reqB = row as { id: string; tenant_id: string };
    expect(reqB.tenant_id).toBe(ctx.tenantB);

    const approve = await rpc(ctx.superAdmin, "internal_withdrawal_resolve", { p_request: reqB.id, p_action: "approve" });
    expect(approve.error?.message).toMatch(/out_of_term/);
    const reject = await rpc(ctx.superAdmin, "internal_withdrawal_resolve", { p_request: reqB.id, p_action: "reject_out_of_term" });
    expect(reject.error).toBeNull();
    expect((reject.data as Req).status).toBe("rejected_out_of_term");
  });

  it("un pedido en término no se rechaza por plazo; aprobarlo cancela la suscripción ya", async () => {
    const noContract = await rpc(ctx.superAdmin, "internal_withdrawal_resolve", {
      p_request: ctx.requestA,
      p_action: "reject_no_contract",
      p_note: "Prueba del rechazo",
    });
    expect(noContract.error?.message).toMatch(/owner_request_has_contract/);
    const reject = await rpc(ctx.superAdmin, "internal_withdrawal_resolve", { p_request: ctx.requestA, p_action: "reject_out_of_term" });
    expect(reject.error?.message).toMatch(/in_term/);

    const r = await rpc(ctx.superAdmin, "internal_withdrawal_resolve", { p_request: ctx.requestA, p_action: "approve", p_note: "Dentro del plazo" });
    expect(r.error).toBeNull();
    const req = r.data as Req;
    expect(req.status).toBe("approved");
    expect(req.refund_amount_cents ?? 0).toBeGreaterThan(0);

    const { data: sub } = await ctx.admin.from("subscriptions").select("status").eq("tenant_id", ctx.tenantA).single();
    expect((sub as { status: string }).status).toBe("cancelled");

    // Repetir la aprobación devuelve el pedido sin tocar nada.
    const again = await rpc(ctx.superAdmin, "internal_withdrawal_resolve", { p_request: ctx.requestA, p_action: "approve" });
    expect(again.error).toBeNull();
    expect((again.data as Req).status).toBe("approved");
  });

  it("reintegro idempotente: un solo movimiento, saldo en 0 y NC pendiente", async () => {
    const noRef = await rpc(ctx.superAdmin, "internal_withdrawal_mark_refunded", { p_request: ctx.requestA, p_method: "transfer", p_reference: "" });
    expect(noRef.error?.message).toMatch(/reference_required/);

    const first = await rpc(ctx.superAdmin, "internal_withdrawal_mark_refunded", {
      p_request: ctx.requestA,
      p_method: "transfer",
      p_reference: "TRF-ARR-1",
    });
    expect(first.error).toBeNull();
    expect((first.data as Req).status).toBe("refunded");

    const second = await rpc(ctx.superAdmin, "internal_withdrawal_mark_refunded", {
      p_request: ctx.requestA,
      p_method: "transfer",
      p_reference: "TRF-ARR-2",
    });
    expect(second.error).toBeNull();
    expect((second.data as Req).status).toBe("refunded");

    const { data: refunds } = await ctx.admin.from("platform_ledger").select("id").eq("tenant_id", ctx.tenantA).eq("kind", "refund");
    expect(refunds ?? []).toHaveLength(1);
    const { data: all } = await ctx.admin.from("platform_ledger").select("amount_cents").eq("tenant_id", ctx.tenantA);
    const balance = ((all ?? []) as { amount_cents: number }[]).reduce((s, m) => s + Number(m.amount_cents), 0);
    expect(balance).toBe(0);
    const { data: pays } = await ctx.admin.from("platform_payments").select("status").eq("tenant_id", ctx.tenantA);
    expect(((pays ?? []) as { status: string }[]).every((p) => p.status === "refunded")).toBe(true);
    const { data: charges } = await ctx.admin.from("platform_charges").select("id, status").eq("tenant_id", ctx.tenantA);
    const voided = ((charges ?? []) as { id: string; status: string }[]).filter((c) => c.status === "voided");
    const { data: nc } = await ctx.admin
      .from("platform_fiscal_pending")
      .select("id")
      .eq("tenant_id", ctx.tenantA)
      .eq("concept", "withdrawal")
      .eq("kind", "credit_note");
    expect((nc ?? []).length).toBe(voided.length);
  });

  it("audit_logs de cada paso", async () => {
    const { data } = await ctx.admin.from("audit_logs").select("action").eq("entity_id", ctx.requestA);
    const actions = new Set(((data ?? []) as { action: string }[]).map((a) => a.action));
    for (const a of ["withdrawal_requested", "withdrawal_approved", "withdrawal_refunded"]) expect(actions.has(a), a).toBe(true);
    const { data: sched } = await ctx.admin
      .from("audit_logs")
      .select("id")
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "withdrawal_cancel_scheduled");
    expect((sched ?? []).length).toBeGreaterThan(0);
    const { data: rej } = await ctx.admin.from("audit_logs").select("id").eq("tenant_id", ctx.tenantB).eq("action", "withdrawal_rejected");
    expect((rej ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("rls_internal_scope_leaks() sigue en 0", async () => {
    const { data, error } = await ctx.admin.rpc("rls_internal_scope_leaks" as never);
    expect(error).toBeNull();
    expect(data ?? []).toHaveLength(0);
  });
});
