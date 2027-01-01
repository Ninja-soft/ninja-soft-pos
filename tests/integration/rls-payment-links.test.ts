// @vitest-environment node
// =============================================================================
// PAY-25 (ADR-300) · Links de pago reutilizables de Mercado Pago.
// Migración 20270212160000_pay25_links_reutilizables.
//
//   · Alta: dueño / encargado con links_pago + mercado_pago (RPC y trigger).
//   · Usos: cada pago aprobado es un intent hijo (uno por mp_payment_id aunque
//     el webhook llegue 5 veces en paralelo); al llegar a max_uses el link se
//     agota; un pago de más se registra igual, marcado, auditado y avisado.
//   · Vencimiento: un pago posterior a expires_at se marca link_expired; uno
//     aprobado antes del vencimiento (aviso tardío) no.
//   · Baja lógica: anular deja deleted_at; un pago posterior queda marcado.
//   · Deuda de ADR-297: el segundo pago de un link de un solo uso queda como
//     pago extra, una sola vez, con aviso al dueño.
//   · Nunca pagan una venta; RLS por negocio y por rol.
//
// Pagos de Mercado Pago SINTÉTICOS (ids inventados): no llama a MP.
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

const STAMP = `pay25-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  other: string;
  noPlan: string;
  userIds: string[];
  owner: SupabaseClient;
  cashier: SupabaseClient;
  stranger: SupabaseClient;
  noPlanOwner: SupabaseClient;
};

let seq = 0;
const payId = () => `5${Date.now()}${String(++seq).padStart(3, "0")}`;
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

async function makeTenant(name: string, addons: string[]): Promise<string> {
  const { data, error } = await ctx.admin
    .from("tenants")
    .insert({ name: `${name} ${STAMP}`, slug: `${name.toLowerCase()}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("tenant");
  const id = (data as { id: string }).id;
  if (addons.length) {
    const { error: aErr } = await ctx.admin
      .from("subscription_addons")
      .insert(addons.map((key) => ({ tenant_id: id, addon_key: key, status: "active", source: "granted" })));
    if (aErr) throw aErr;
  }
  return id;
}

async function makeUser(email: string, tenantId: string, role: string) {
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

async function createLink(opts: { amount?: number | null; maxUses?: number | null; expiresAt?: string; title?: string } = {}): Promise<string> {
  const res = await rpc(ctx.owner, "payment_link_create", {
    p_title: opts.title ?? `Seña ${STAMP}`,
    p_amount: opts.amount === undefined ? 2500 : opts.amount,
    p_max_uses: opts.maxUses ?? null,
    p_expires_at: opts.expiresAt ?? inDays(30),
    p_store_id: null,
  });
  if (res.error) throw new Error(res.error.message);
  return (res.data as { id: string }).id;
}

// Lo que hace mp_webhook (?link) después de verificar el pago con el token del negocio.
const record = (link: string, pid: string, amount = 2500, paidAt: string | null = null) =>
  rpc(ctx.admin, "_payment_link_record", { p_link: link, p_mp_payment_id: pid, p_amount: amount, p_paid_at: paidAt, p_env: "prod" });

type LinkRow = { status: string; uses_count: number; paid_total: number; deleted_at: string | null };
async function readLink(id: string): Promise<LinkRow> {
  const { data } = await ctx.admin.from("payment_links").select("status, uses_count, paid_total, deleted_at").eq("id", id).single();
  const r = data as unknown as LinkRow;
  return { ...r, paid_total: Number(r.paid_total) };
}

type Child = { id: string; mp_payment_id: string; review_reason: string | null; status: string; purpose: string };
async function childrenOf(link: string): Promise<Child[]> {
  const { data } = await ctx.admin
    .from("mp_payment_intents")
    .select("id, mp_payment_id, review_reason, status, purpose")
    .eq("link_id" as never, link as never)
    .order("created_at", { ascending: true });
  return (data ?? []) as unknown as Child[];
}

async function auditCount(entityId: string, action: string): Promise<number> {
  const { data } = await ctx.admin.from("audit_logs").select("id").eq("entity_id", entityId).eq("action", action);
  return (data ?? []).length;
}

async function reviewNotifications(): Promise<number> {
  const { data } = await ctx.admin
    .from("notifications")
    .select("id")
    .eq("target_tenant_id", ctx.tenant)
    .eq("action_url", "/links-de-pago");
  return (data ?? []).length;
}

describe.skipIf(!enabled)("PAY-25 · links de pago reutilizables", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.tenant = await makeTenant("Links", ["links_pago", "mercado_pago"]);
    ctx.other = await makeTenant("Otros", ["links_pago", "mercado_pago"]);
    ctx.noPlan = await makeTenant("Sinlinks", ["mercado_pago"]);

    ctx.owner = (await makeUser(`owner-${STAMP}@test.local`, ctx.tenant, "owner")).client;
    ctx.cashier = (await makeUser(`cajero-${STAMP}@test.local`, ctx.tenant, "cashier")).client;
    ctx.stranger = (await makeUser(`otro-${STAMP}@test.local`, ctx.other, "owner")).client;
    ctx.noPlanOwner = (await makeUser(`sinplan-${STAMP}@test.local`, ctx.noPlan, "owner")).client;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    const tenants = [ctx.tenant, ctx.other, ctx.noPlan].filter(Boolean);
    await admin.from("mp_payment_intents").delete().in("tenant_id", tenants);
    await admin.from("payment_links" as never).delete().in("tenant_id", tenants);
    await admin.from("notifications").delete().in("target_tenant_id", tenants);
    await admin.from("subscription_addons").delete().in("tenant_id", tenants);
    await admin.from("tenants").delete().in("id", tenants);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  });

  it("alta: dueño con el plan; cajero, negocio sin links_pago y datos inválidos no", async () => {
    const id = await createLink();
    expect(await auditCount(id, "payment_link_created")).toBe(1);

    const byCashier = await rpc(ctx.cashier, "payment_link_create", {
      p_title: "x", p_amount: 10, p_max_uses: null, p_expires_at: inDays(5), p_store_id: null,
    });
    expect(byCashier.error?.message).toMatch(/forbidden/);

    const noPlan = await rpc(ctx.noPlanOwner, "payment_link_create", {
      p_title: "x", p_amount: 10, p_max_uses: null, p_expires_at: inDays(5), p_store_id: null,
    });
    expect(noPlan.error?.message).toMatch(/feature_not_in_plan: links_pago/);
    // El trigger también lo exige (service_role saltea la RPC).
    const direct = await ctx.admin
      .from("payment_links" as never)
      .insert({ tenant_id: ctx.noPlan, title: "x", amount: 10, expires_at: inDays(5) } as never);
    expect(direct.error?.message).toMatch(/feature_not_in_plan: links_pago/);

    for (const bad of [
      { p_expires_at: new Date(Date.now() - 60_000).toISOString() },
      { p_expires_at: inDays(400) },
      { p_amount: 0 },
      { p_max_uses: 0 },
      { p_title: "  " },
    ]) {
      const r = await rpc(ctx.owner, "payment_link_create", {
        p_title: "Ok", p_amount: 10, p_max_uses: null, p_expires_at: inDays(5), p_store_id: null, ...bad,
      });
      expect(r.error?.message).toMatch(/invalid_(expiry|amount|max_uses|title)/);
    }

    // El dueño no escribe links por el Data API.
    const ins = await ctx.owner.from("payment_links" as never).insert({ tenant_id: ctx.tenant, title: "x", expires_at: inDays(5) } as never);
    expect(ins.error).not.toBeNull();
  });

  it("usos: 5 avisos en paralelo del mismo pago dejan 1 intent; al tope el link se agota y un pago de más se marca", async () => {
    const id = await createLink({ maxUses: 2 });
    const first = payId();
    await Promise.all(Array.from({ length: 5 }, () => record(id, first)));
    expect(await childrenOf(id)).toHaveLength(1);
    expect(await readLink(id)).toMatchObject({ status: "active", uses_count: 1, paid_total: 2500 });

    const again = await record(id, first);
    expect((again.data as { duplicate?: boolean }).duplicate).toBe(true);

    await record(id, payId());
    expect(await readLink(id)).toMatchObject({ status: "exhausted", uses_count: 2, paid_total: 5000 });
    expect(await auditCount(id, "payment_link_exhausted")).toBe(1);

    const before = await reviewNotifications();
    const extra = payId();
    const r = await record(id, extra);
    expect(r.data).toMatchObject({ ok: true, duplicate: false, review_reason: "link_exhausted" });
    const kids = await childrenOf(id);
    expect(kids).toHaveLength(3);
    expect(kids.map((k) => k.review_reason)).toEqual([null, null, "link_exhausted"]);
    expect(kids.every((k) => k.status === "approved" && k.purpose === "payment_link")).toBe(true);
    expect(await readLink(id)).toMatchObject({ status: "exhausted", uses_count: 3, paid_total: 7500 });
    expect(await auditCount(id, "payment_link_paid")).toBe(3);
    expect(await auditCount(kids[2]!.id, "payment_link_extra_payment")).toBe(1);
    expect(await reviewNotifications()).toBe(before + 1);
  });

  it("monto fijo exacto; monto abierto acepta lo que pagó el cliente", async () => {
    const fixed = await createLink({ amount: 1000 });
    const bad = await record(fixed, payId(), 999);
    expect(bad.data).toMatchObject({ ok: false, error: "amount_mismatch" });
    expect(await childrenOf(fixed)).toHaveLength(0);

    const open = await createLink({ amount: null });
    await record(open, payId(), 123.45);
    await record(open, payId(), 9000);
    expect(await readLink(open)).toMatchObject({ uses_count: 2, paid_total: 9123.45, status: "active" });
  });

  it("vencimiento: pago aprobado después de expires_at se marca; uno aprobado antes (aviso tardío) no", async () => {
    const id = await createLink();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    const { error } = await ctx.admin.from("payment_links" as never).update({ expires_at: past } as never).eq("id", id);
    expect(error).toBeNull();

    await record(id, payId(), 2500, new Date(Date.now() - 2 * 3_600_000).toISOString());
    await record(id, payId());
    expect((await childrenOf(id)).map((k) => k.review_reason)).toEqual([null, "link_expired"]);
  });

  it("baja lógica: sólo dueño o encargado; un pago posterior igual se registra, marcado", async () => {
    const id = await createLink();
    expect((await rpc(ctx.cashier, "payment_link_cancel", { p_link: id })).error?.message).toMatch(/forbidden/);
    expect((await rpc(ctx.stranger, "payment_link_cancel", { p_link: id })).error?.message).toMatch(/payment_link_not_found/);
    expect((await rpc(ctx.owner, "payment_link_cancel", { p_link: id })).error).toBeNull();
    expect((await rpc(ctx.owner, "payment_link_cancel", { p_link: id })).error?.message).toMatch(/payment_link_not_found/);
    const row = await readLink(id);
    expect(row.status).toBe("cancelled");
    expect(row.deleted_at).not.toBeNull();
    expect(await auditCount(id, "payment_link_cancelled")).toBe(1);

    await record(id, payId());
    expect((await childrenOf(id)).map((k) => k.review_reason)).toEqual(["link_cancelled"]);
    expect((await readLink(id)).status).toBe("cancelled");
    // Un anulado no revive.
    const revive = await ctx.admin.from("payment_links" as never).update({ status: "active", deleted_at: null } as never).eq("id", id);
    expect(revive.error?.message).toMatch(/payment_link_cancelled/);
  });

  it("un pago de link nunca paga una venta y no cambia de link", async () => {
    const id = await createLink();
    await record(id, payId());
    const kid = (await childrenOf(id))[0]!;
    const sale = await ctx.admin.from("mp_payment_intents").update({ sale_id: crypto.randomUUID() }).eq("id", kid.id);
    expect(sale.error?.message).toMatch(/qr_already_charged/);
    const other = await createLink();
    const move = await ctx.admin.from("mp_payment_intents").update({ link_id: other } as never).eq("id", kid.id);
    expect(move.error?.message).toMatch(/account_link_immutable/);
  });

  it("deuda de ADR-297: el segundo pago de un link de un solo uso queda una vez como pago extra, con aviso", async () => {
    const { data: ins, error } = await ctx.admin
      .from("mp_payment_intents")
      .insert({ tenant_id: ctx.tenant, amount: 800, provider_key: "mercadopago" })
      .select("id")
      .single();
    if (error || !ins) throw error ?? new Error("intent");
    const intent = (ins as { id: string }).id;
    const first = payId();
    await ctx.admin.from("mp_payment_intents").update({ status: "approved", mp_payment_id: first }).eq("id", intent).neq("status", "approved");

    const dup = await rpc(ctx.admin, "_mp_intent_extra_payment", { p_intent: intent, p_mp_payment_id: first, p_amount: 800 });
    expect(dup.data).toMatchObject({ ok: true, duplicate: true });

    const before = await reviewNotifications();
    const second = payId();
    await Promise.all(
      Array.from({ length: 5 }, () => rpc(ctx.admin, "_mp_intent_extra_payment", { p_intent: intent, p_mp_payment_id: second, p_amount: 800 })),
    );
    const { data: extras } = await ctx.admin
      .from("mp_payment_intents")
      .select("id, status, amount, review_reason, sale_id")
      .eq("parent_intent_id" as never, intent as never);
    expect(extras ?? []).toHaveLength(1);
    const extra = (extras as unknown as { id: string; status: string; amount: number; review_reason: string; sale_id: string | null }[])[0]!;
    expect(extra).toMatchObject({ status: "approved", review_reason: "duplicate_payment", sale_id: null });
    expect(Number(extra.amount)).toBe(800);
    expect(await auditCount(extra.id, "mp_extra_payment_recorded")).toBe(1);
    expect(await reviewNotifications()).toBe(before + 1);

    // El dueño lo marca como revisado (el cajero no; dos veces no).
    expect((await rpc(ctx.cashier, "mp_payment_review_resolve", { p_intent: extra.id })).error?.message).toMatch(/forbidden/);
    expect((await rpc(ctx.stranger, "mp_payment_review_resolve", { p_intent: extra.id })).error?.message).toMatch(/review_not_found/);
    expect((await rpc(ctx.owner, "mp_payment_review_resolve", { p_intent: extra.id })).error).toBeNull();
    expect((await rpc(ctx.owner, "mp_payment_review_resolve", { p_intent: extra.id })).error?.message).toMatch(/review_not_found/);
    expect(await auditCount(extra.id, "mp_payment_review_resolved")).toBe(1);
  });

  it("RLS: dueño ve sus links; cajero y otro negocio no; las funciones internas cerradas", async () => {
    const mine = await ctx.owner.from("payment_links" as never).select("id");
    expect(((mine.data ?? []) as unknown[]).length).toBeGreaterThan(0);
    const cashier = await ctx.cashier.from("payment_links" as never).select("id");
    expect(cashier.data ?? []).toHaveLength(0);
    const theirs = await ctx.stranger.from("payment_links" as never).select("id").eq("tenant_id", ctx.tenant);
    expect(theirs.data ?? []).toHaveLength(0);

    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    for (const c of [anon, ctx.owner]) {
      const rec = await rpc(c, "_payment_link_record", { p_link: crypto.randomUUID(), p_mp_payment_id: "1", p_amount: 1 });
      expect(rec.error).not.toBeNull();
      const ex = await rpc(c, "_mp_intent_extra_payment", { p_intent: crypto.randomUUID(), p_mp_payment_id: "1", p_amount: 1 });
      expect(ex.error).not.toBeNull();
    }
    const anonCreate = await rpc(anon, "payment_link_create", { p_title: "x", p_amount: 1, p_max_uses: null, p_expires_at: inDays(2) });
    expect(anonCreate.error).not.toBeNull();
  });

  it("los guardarraíles de RLS siguen en cero", async () => {
    for (const fn of ["rls_internal_scope_leaks", "rls_bare_current_tenant_policies", "rls_policies_without_initplan"]) {
      const { data, error } = await ctx.admin.rpc(fn as never);
      expect(error, fn).toBeNull();
      expect(data, fn).toEqual([]);
    }
  });
});
