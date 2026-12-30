// @vitest-environment node
// =============================================================================
// OPS-38: ops_job_runs + ops_job_run_record + internal_job_runs_last
// (migración 20270208230000_ops38_job_runs, ADR-268).
//
// withJobLog (supabase/functions/_shared/jobLog.ts) registra con service_role
// lo que contesta cada Edge en las corridas del cron. La tabla no tiene
// policies (sin Data API); el staff lee por internal_job_runs_last() con
// internal_scope(). Corre contra un Supabase LOCAL con las migraciones
// aplicadas; sin las variables la suite se salta.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `ops38-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type RpcResult = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

type Row = Record<string, unknown>;

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  owner: SupabaseClient;
  staff: SupabaseClient;
  userIds: string[];
};

async function signIn(email: string, headers?: Record<string, string>): Promise<SupabaseClient> {
  const client = createClient(URL_!, ANON!, {
    auth: { persistSession: false },
    ...(headers ? { global: { headers } } : {}),
  });
  const { error } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (error) throw error;
  return client;
}

async function makeUser(email: string, appMeta: Record<string, unknown>, tenant?: string, role?: string): Promise<string> {
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: appMeta,
  });
  if (error) throw error;
  const id = data.user!.id;
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  if (tenant && role) {
    const { error: tuErr } = await ctx.admin
      .from("tenant_users")
      .insert({ tenant_id: tenant, user_id: id, role, status: "active" });
    if (tuErr) throw tuErr;
  }
  ctx.userIds.push(id);
  return id;
}

describe.skipIf(!enabled)("OPS-38 · resultado de las corridas de cron de las Edge", () => {
  const JOB = `job-${STAMP}`;

  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const { data, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `Jobs ${STAMP}`, slug: `jobs-${STAMP}`, status: "active" })
      .select("id")
      .single();
    if (error || !data) throw error ?? new Error("tenant");
    ctx.tenant = (data as { id: string }).id;
    await makeUser(`owner-${STAMP}@test.local`, { current_tenant_id: ctx.tenant }, ctx.tenant, "owner");
    ctx.owner = await signIn(`owner-${STAMP}@test.local`);
    await makeUser(`staff-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    ctx.staff = await signIn(`staff-${STAMP}@test.local`, { "x-ninja-scope": "internal" });
  }, 90_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    await ctx.admin.from("ops_job_runs").delete().eq("job_name", JOB);
    await ctx.admin.from("ops_incidents").delete().eq("source", "edge").eq("key", `job:${JOB}`);
    if (ctx.tenant) {
      await ctx.admin.from("tenant_users").delete().eq("tenant_id", ctx.tenant);
      await ctx.admin.from("tenants").delete().eq("id", ctx.tenant);
    }
    for (const id of ctx.userIds) {
      await ctx.admin.from("users").delete().eq("id", id);
      await ctx.admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  const record = (c: SupabaseClient, over: Record<string, unknown> = {}) =>
    rpc(c, "ops_job_run_record", {
      p_job_name: JOB,
      p_started_at: new Date().toISOString(),
      p_duration_ms: 120,
      p_status: "ok",
      p_http_status: 200,
      p_processed: 3,
      p_failed: 0,
      p_error: null,
      ...over,
    });

  it("sólo service_role registra; la tabla no se lee por el Data API", async () => {
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    expect((await record(anon)).error).not.toBeNull();
    expect((await record(ctx.owner)).error).not.toBeNull();
    expect((await record(ctx.staff)).error).not.toBeNull();

    const read = await ctx.staff.from("ops_job_runs").select("id").limit(1);
    expect(read.error).not.toBeNull();
  });

  it("internal_job_runs_last: 42501 para anon, dueño y staff sin scope", async () => {
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const asAnon = await rpc(anon, "internal_job_runs_last");
    expect(asAnon.error).not.toBeNull();
    expect((await rpc(ctx.owner, "internal_job_runs_last")).error?.code).toBe("42501");
    const noScope = await signIn(`staff-${STAMP}@test.local`);
    expect((await rpc(noScope, "internal_job_runs_last")).error?.code).toBe("42501");
  });

  it("registra, aplica la retención de 14 días y el staff ve la última corrida", async () => {
    const old = await ctx.admin.from("ops_job_runs").insert({
      job_name: JOB,
      started_at: new Date(Date.now() - 15 * 86_400_000).toISOString(),
      duration_ms: 1,
      status: "ok",
    });
    expect(old.error).toBeNull();

    expect((await record(ctx.admin, { p_status: "failed", p_failed: 2 })).error).toBeNull();
    const { data: rows } = await ctx.admin.from("ops_job_runs").select("status, started_at").eq("job_name", JOB);
    expect((rows as Row[]).length).toBe(1);

    const r = await rpc(ctx.staff, "internal_job_runs_last");
    expect(r.error).toBeNull();
    const mine = (r.data as Row[]).find((x) => x.job_name === JOB);
    expect(mine).toMatchObject({ status: "failed", processed: 3, failed: 2, http_status: 200, errors_24h: 1, runs_24h: 1 });
  });

  it("una corrida ok resuelve el incidente edge/job:<name>", async () => {
    const up = await rpc(ctx.admin, "ops_incident_upsert", {
      p_source: "edge",
      p_key: `job:${JOB}`,
      p_severity: "high",
      p_sample: "test",
    });
    expect(up.error).toBeNull();
    expect((await record(ctx.admin)).error).toBeNull();
    const { data } = await ctx.admin
      .from("ops_incidents")
      .select("resolved_at")
      .eq("source", "edge")
      .eq("key", `job:${JOB}`);
    expect((data as Row[]).length).toBeGreaterThanOrEqual(1);
    expect((data as Row[]).every((x) => x.resolved_at !== null)).toBe(true);
  });

  it("valida job y status", async () => {
    expect((await record(ctx.admin, { p_job_name: " " })).error?.code).toBe("22023");
    expect((await record(ctx.admin, { p_status: "raro" })).error?.code).toBe("22023");
  });
});
