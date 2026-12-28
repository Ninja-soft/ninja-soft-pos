// @vitest-environment node
// =============================================================================
// OPS-32 · ops_health_summary() (ADR-220). Migración
// 20270203140000_ops32_ops_health_summary.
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

const STAMP = `ops32-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const KEYS = [
  "crons_failed_1h",
  "crons_stale",
  "crons_runs_1h",
  "arca_dead_letter",
  "webhook_errors_1h",
  "offline_pending_24h",
  "computed_at",
];

type RpcRes = { data: unknown; error: { message: string; code?: string } | null };
const call = (c: SupabaseClient) => c.rpc("ops_health_summary" as never) as unknown as Promise<RpcRes>;

describe.skipIf(!enabled)("OPS-32 · ops_health_summary", () => {
  const ctx = {} as { admin: SupabaseClient; users: string[]; events: string[] };

  async function signInNew(email: string, appMeta: Record<string, unknown>, headers?: Record<string, string>) {
    const { data, error } = await ctx.admin.auth.admin.createUser({
      email,
      password: PASSWORD,
      email_confirm: true,
      app_metadata: appMeta,
    });
    if (error) throw error;
    ctx.users.push(data.user!.id);
    await ctx.admin.from("users").upsert({ id: data.user!.id, email, full_name: email.split("@")[0] });
    const client = createClient(URL_!, ANON!, {
      auth: { persistSession: false },
      ...(headers ? { global: { headers } } : {}),
    });
    const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
    if (sErr) throw sErr;
    return client;
  }

  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.users = [];
    ctx.events = [];
  });

  afterAll(async () => {
    if (ctx.events.length) await ctx.admin.from("webhook_events").delete().in("id", ctx.events);
    for (const id of ctx.users) await ctx.admin.auth.admin.deleteUser(id);
  });

  it("service_role la ejecuta y devuelve sólo conteos", async () => {
    const { data: ev, error: evErr } = await ctx.admin
      .from("webhook_events")
      .insert({ provider: `test-${STAMP}`, function_name: "ops32_test", status: "error", error: "x" })
      .select("id")
      .single();
    if (evErr || !ev) throw evErr ?? new Error("evento");
    ctx.events.push((ev as { id: string }).id);

    const { data, error } = await call(ctx.admin);
    expect(error).toBeNull();
    const r = data as Record<string, unknown>;
    expect(Object.keys(r).sort()).toEqual([...KEYS].sort());
    expect(r.webhook_errors_1h).toBeGreaterThanOrEqual(1);
    for (const k of ["arca_dead_letter", "offline_pending_24h"]) expect(typeof r[k]).toBe("number");
    // Sin datos de negocio: ningún uuid ni nombre en la respuesta.
    expect(JSON.stringify(r)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(JSON.stringify(r)).not.toContain(STAMP);
  });

  it("anon no la puede ejecutar", async () => {
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const { data, error } = await call(anon);
    expect(error).not.toBeNull();
    expect(data).toBeNull();
  });

  it("authenticated (dueño o staff interno con scope) no la puede ejecutar", async () => {
    const user = await signInNew(`user-${STAMP}@test.local`, {});
    const staff = await signInNew(
      `staff-${STAMP}@test.local`,
      { is_internal: true, internal_level: "admin" },
      { "x-ninja-scope": "internal" },
    );
    for (const c of [user, staff]) {
      const { data, error } = await call(c);
      expect(error).not.toBeNull();
      expect(data).toBeNull();
    }
  });
});
