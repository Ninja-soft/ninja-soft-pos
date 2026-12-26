// @vitest-environment node
// =============================================================================
// SEC-64 · Tope persistente de intentos de tarjeta en los checkouts propios
// (ADR-195). Migración 20270130100000_sec64_card_attempts.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(URL_ ?? "");
const enabled = Boolean(URL_ && ANON && SERVICE && isLocal);

const STAMP = `sec64-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const LIMITS = { p_intent_limit: 5, p_ip_limit: 20, p_ip_window_seconds: 3600 };
// Hashes de prueba (sha256 hex): uno por escenario para no mezclar cuentas.
const hex = (c: string) => c.repeat(64);

type RpcRes = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

describe.skipIf(!enabled)("SEC-64 · tope de intentos de tarjeta", () => {
  const ctx = {} as {
    admin: SupabaseClient;
    tenant: string;
    userId: string;
    owner: SupabaseClient;
    ids: Record<string, string>;
  };

  async function intent(key: string, provider: "getnet" | "payway") {
    const { data, error } = await ctx.admin
      .from("mp_payment_intents")
      .insert({ tenant_id: ctx.tenant, amount: 1500, provider_key: provider, status: "pending" })
      .select("id")
      .single();
    if (error || !data) throw error ?? new Error("intent");
    ctx.ids[key] = (data as { id: string }).id;
  }

  const begin = (id: string, provider: string, ip: string | null) =>
    rpc(ctx.admin, "_card_attempt_begin", { p_intent: id, p_provider: provider, p_ip_hash: ip, ...LIMITS });
  const finish = (attempt: string, outcome: string) =>
    rpc(ctx.admin, "_card_attempt_finish", { p_attempt: attempt, p_outcome: outcome, p_intent_limit: 5 });

  async function blockAudits(id: string) {
    const { data, error } = await ctx.admin
      .from("audit_logs")
      .select("tenant_id, action, after_data")
      .eq("entity_id", id)
      .eq("action", "card_attempts_intent_blocked");
    if (error) throw error;
    return data ?? [];
  }

  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.ids = {};
    const { data: t, error: tErr } = await ctx.admin
      .from("tenants")
      .insert({ name: `SEC-64 ${STAMP}`, slug: STAMP, status: "active" })
      .select("id")
      .single();
    if (tErr || !t) throw tErr ?? new Error("tenant");
    ctx.tenant = (t as { id: string }).id;
    const email = `owner-${STAMP}@test.local`;
    const { data: u, error: uErr } = await ctx.admin.auth.admin.createUser({
      email,
      password: PASSWORD,
      email_confirm: true,
      app_metadata: { current_tenant_id: ctx.tenant },
    });
    if (uErr) throw uErr;
    ctx.userId = u.user!.id;
    await ctx.admin.from("users").upsert({ id: ctx.userId, email, full_name: "owner" });
    await ctx.admin.from("tenant_users").insert({ tenant_id: ctx.tenant, user_id: ctx.userId, role: "owner", status: "active" });
    ctx.owner = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const { error: siErr } = await ctx.owner.auth.signInWithPassword({ email, password: PASSWORD });
    if (siErr) throw siErr;

    await intent("perIntent", "getnet");
    await intent("approved", "payway");
    for (let i = 0; i < 5; i++) await intent(`ip${i}`, "payway");
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("card_payment_attempts").delete().eq("tenant_id", ctx.tenant);
    await admin.from("audit_logs").delete().eq("tenant_id", ctx.tenant);
    await admin.from("mp_payment_intents").delete().eq("tenant_id", ctx.tenant);
    await admin.from("tenant_users").delete().eq("tenant_id", ctx.tenant);
    await admin.from("tenants").delete().eq("id", ctx.tenant);
    if (ctx.userId) {
      await admin.from("users").delete().eq("id", ctx.userId);
      await admin.auth.admin.deleteUser(ctx.userId);
    }
  });

  it("anon y authenticated: sin EXECUTE y sin leer la tabla", async () => {
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    for (const c of [anon, ctx.owner]) {
      const b = await rpc(c, "_card_attempt_begin", { p_intent: ctx.ids.perIntent, p_provider: "getnet", p_ip_hash: null, ...LIMITS });
      expect(b.error?.message).toMatch(/permission denied/);
      const f = await rpc(c, "_card_attempt_finish", { p_attempt: ctx.ids.perIntent, p_outcome: "approved", p_intent_limit: 5 });
      expect(f.error?.message).toMatch(/permission denied/);
      const { data, error } = await c.from("card_payment_attempts").select("id").limit(1);
      expect(error !== null || (data ?? []).length === 0).toBe(true);
    }
  });

  it("por cobro: 5 fallidos bloquean el link y se audita una sola vez", async () => {
    const id = ctx.ids.perIntent!;
    for (let i = 0; i < 5; i++) {
      const b = await begin(id, "getnet", hex(i % 2 ? "a" : "b"));
      expect(b.error).toBeNull();
      const d = b.data as { ok: boolean; attempt_id: string; remaining: number };
      expect(d.ok).toBe(true);
      expect(d.remaining).toBe(4 - i);
      const f = await finish(d.attempt_id, i % 2 ? "rejected" : "error");
      expect(f.error).toBeNull();
    }
    // El 5.º fallido ya auditó el bloqueo.
    expect(await blockAudits(id)).toHaveLength(1);
    const blocked = await begin(id, "getnet", hex("c"));
    expect(blocked.data).toMatchObject({ ok: false, scope: "intent", failures: 5, limit: 5 });
    await begin(id, "getnet", null);
    const audits = await blockAudits(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenant_id: ctx.tenant,
      after_data: { provider: "getnet", failures: 5, limit: 5 },
    });
  });

  it("el aprobado y lo que no es culpa de la tarjeta no cuentan; cerrar dos veces no cambia nada", async () => {
    const id = ctx.ids.approved!;
    for (const outcome of ["gateway", "review", "mismatch", "gateway", "review", "approved"]) {
      const b = await begin(id, "payway", hex("d"));
      const d = b.data as { ok: boolean; attempt_id: string };
      expect(d.ok).toBe(true);
      expect((await finish(d.attempt_id, outcome)).data).toMatchObject({ updated: true, failures: 0, blocked: false });
      expect((await finish(d.attempt_id, "rejected")).data).toEqual({ updated: false });
    }
    expect(await blockAudits(id)).toHaveLength(0);
  });

  it("por IP: 20 fallidos en la ventana, sumando cobros distintos, cortan la IP y no otras", async () => {
    const ip = hex("e");
    let n = 0;
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 4; j++) {
        const d = (await begin(ctx.ids[`ip${i}`]!, "payway", ip)).data as { ok: boolean; attempt_id: string };
        expect(d.ok).toBe(true);
        await finish(d.attempt_id, "rejected");
        n++;
      }
    }
    expect(n).toBe(20);
    const cut = await begin(ctx.ids.ip0!, "payway", ip);
    expect(cut.data).toMatchObject({ ok: false, scope: "ip", failures: 20, limit: 20 });
    // Otra IP sobre el mismo cobro (4 fallidos) todavía puede.
    const other = await begin(ctx.ids.ip0!, "payway", hex("f"));
    expect(other.data).toMatchObject({ ok: true, remaining: 0 });
  });

  it("argumentos inválidos: error y nada escrito", async () => {
    const id = ctx.ids.approved!;
    const badProvider = await rpc(ctx.admin, "_card_attempt_begin", { p_intent: id, p_provider: "mercadopago", p_ip_hash: null, ...LIMITS });
    expect(badProvider.error?.message).toMatch(/card_attempt_invalid_args/);
    const wrongProvider = await begin(id, "getnet", null);
    expect(wrongProvider.error?.message).toMatch(/card_attempt_intent_not_found/);
    const rawIp = await begin(id, "payway", "200.1.2.3");
    expect(rawIp.error?.message).toMatch(/card_attempt_invalid_ip_hash/);
    const badLimits = await rpc(ctx.admin, "_card_attempt_begin", {
      p_intent: id,
      p_provider: "payway",
      p_ip_hash: null,
      p_intent_limit: 0,
      p_ip_limit: 20,
      p_ip_window_seconds: 3600,
    });
    expect(badLimits.error?.message).toMatch(/card_attempt_invalid_limits/);
    const badOutcome = await finish(id, "pending");
    expect(badOutcome.error?.message).toMatch(/card_attempt_invalid_args/);
  });
});
