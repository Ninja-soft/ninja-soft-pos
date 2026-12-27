// @vitest-environment node
// =============================================================================
// SEC-32 · Bloqueo por intentos fallidos de mp_token_broker (ADR-200).
// Migración 20270131100000_sec32_broker_lockout.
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

const STAMP = `sec32-${Math.random().toString(36).slice(2, 8)}`;
const ARGS = { p_max_failures: 10, p_lock_seconds: 900 };

type RpcRes = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

type FailRes = { ok: boolean; locked?: boolean; locked_now?: boolean; failed_attempts?: number; locked_until?: string | null; reason?: string };

describe.skipIf(!enabled)("SEC-32 · bloqueo de claves del broker", () => {
  const ctx = {} as { admin: SupabaseClient; tenant: string; key: string };

  const fail = async (key: string) => {
    const r = await rpc(ctx.admin, "_mp_token_broker_register_failure", { p_key: key, ...ARGS });
    if (r.error) throw new Error(r.error.message);
    return r.data as FailRes;
  };
  const row = async () => {
    const { data, error } = await ctx.admin
      .from("mp_token_broker_keys")
      .select("failed_attempts, locked_until")
      .eq("id", ctx.key)
      .single();
    if (error) throw error;
    return data as { failed_attempts: number; locked_until: string | null };
  };

  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    const { data: t, error: tErr } = await ctx.admin
      .from("tenants")
      .insert({ name: `SEC-32 ${STAMP}`, slug: STAMP, status: "active" })
      .select("id")
      .single();
    if (tErr || !t) throw tErr ?? new Error("tenant");
    ctx.tenant = (t as { id: string }).id;
    const { data: k, error: kErr } = await ctx.admin
      .from("mp_token_broker_keys")
      .insert({ tenant_id: ctx.tenant, label: "sec32", key_hash: "a".repeat(64), key_prefix: "nsmp_aaaa", allowed_ips: ["10.0.0.1"] })
      .select("id")
      .single();
    if (kErr || !k) throw kErr ?? new Error("key");
    ctx.key = (k as { id: string }).id;
  });

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("audit_logs").delete().eq("tenant_id", ctx.tenant);
    await admin.from("mp_token_broker_keys").delete().eq("tenant_id", ctx.tenant);
    await admin.from("tenants").delete().eq("id", ctx.tenant);
  });

  it("columnas nuevas con default 0 / null", async () => {
    expect(await row()).toEqual({ failed_attempts: 0, locked_until: null });
  });

  it("bloquea al 10º fallo, no suma mientras está bloqueada y audita una vez", async () => {
    for (let i = 1; i < 10; i++) {
      const r = await fail(ctx.key);
      expect(r).toMatchObject({ ok: true, locked: false, failed_attempts: i });
    }
    const tenth = await fail(ctx.key);
    expect(tenth).toMatchObject({ ok: true, locked: true, locked_now: true, failed_attempts: 10 });
    const until = Date.parse(tenth.locked_until ?? "");
    expect(until - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(until - Date.now()).toBeLessThanOrEqual(15 * 60_000 + 5_000);

    const again = await fail(ctx.key);
    expect(again).toMatchObject({ locked: true, locked_now: false, failed_attempts: 10 });
    expect(Date.parse(again.locked_until ?? "")).toBe(until);

    const { data: audits } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("entity_id", ctx.key)
      .eq("action", "mp_token_broker_locked");
    expect(audits ?? []).toHaveLength(1);
  });

  it("vencido el bloqueo, el contador arranca de nuevo", async () => {
    await ctx.admin
      .from("mp_token_broker_keys")
      .update({ locked_until: new Date(Date.now() - 1000).toISOString() })
      .eq("id", ctx.key);
    expect(await fail(ctx.key)).toMatchObject({ locked: false, failed_attempts: 1 });
    expect((await row()).locked_until).toBeNull();
  });

  it("clave inexistente: not_found sin escribir nada", async () => {
    expect(await fail("00000000-0000-0000-0000-000000000000")).toEqual({ ok: false, reason: "not_found" });
  });

  it("límites fuera de rango: 22023", async () => {
    const r = await rpc(ctx.admin, "_mp_token_broker_register_failure", { p_key: ctx.key, p_max_failures: 0, p_lock_seconds: 900 });
    expect(r.error?.code).toBe("22023");
  });

  it("anon: sin EXECUTE y sin leer la tabla", async () => {
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const r = await rpc(anon, "_mp_token_broker_register_failure", { p_key: ctx.key, ...ARGS });
    expect(r.error?.message).toMatch(/permission denied/);
    const t = await anon.from("mp_token_broker_keys").select("id").limit(1);
    expect(t.error?.message ?? "").toMatch(/permission denied/);
  });
});
