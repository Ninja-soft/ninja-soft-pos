// @vitest-environment node
// =============================================================================
// OPS-37: internal_cron_status (migración 20270208210000_ops37_internal_cron_status).
//
// Panel de crons del panel interno: una fila por job de pg_cron con la última
// corrida y los fallos de 1 h / 24 h / 7 d. Guard: staff con internal_scope()
// o service_role; el resto, 42501.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// La base local tiene los jobs que crean las migraciones: se pide ≥ 1 y la
// forma de cada fila, no un número fijo.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `ops37-${Math.random().toString(36).slice(2, 8)}`;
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

function expectShape(r: Row) {
  expect(typeof r.jobid).toBe("number");
  expect(typeof r.jobname === "string" || r.jobname === null).toBe(true);
  expect(typeof r.schedule).toBe("string");
  expect(typeof r.active).toBe("boolean");
  expect(["http", "sql"]).toContain(r.kind);
  for (const k of ["last_start", "last_end", "last_status", "last_message"]) {
    expect(k in r).toBe(true);
    expect(r[k] === null || typeof r[k] === "string").toBe(true);
  }
  if (typeof r.last_message === "string") expect(r.last_message.length).toBeLessThanOrEqual(300);
  for (const k of ["failures_1h", "failures_24h", "failures_7d", "runs_7d"]) {
    expect(Number.isInteger(r[k])).toBe(true);
    expect(r[k] as number).toBeGreaterThanOrEqual(0);
  }
  expect(r.failures_1h as number).toBeLessThanOrEqual(r.failures_24h as number);
  expect(r.failures_24h as number).toBeLessThanOrEqual(r.failures_7d as number);
  expect(r.failures_7d as number).toBeLessThanOrEqual(r.runs_7d as number);
}

describe.skipIf(!enabled)("OPS-37 · estado de los crons en el panel interno", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const { data, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `Cron ${STAMP}`, slug: `cron-${STAMP}`, status: "active" })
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
    if (ctx.tenant) {
      await ctx.admin.from("tenant_users").delete().eq("tenant_id", ctx.tenant);
      await ctx.admin.from("tenants").delete().eq("id", ctx.tenant);
    }
    for (const id of ctx.userIds) {
      await ctx.admin.from("users").delete().eq("id", id);
      await ctx.admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("anon, el dueño y el staff sin scope interno: 42501", async () => {
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const asAnon = await rpc(anon, "internal_cron_status");
    expect(asAnon.error).not.toBeNull();
    expect(asAnon.data ?? null).toBeNull();

    const asOwner = await rpc(ctx.owner, "internal_cron_status");
    expect(asOwner.error?.code).toBe("42501");

    const noScope = await signIn(`staff-${STAMP}@test.local`);
    const asStaff = await rpc(noScope, "internal_cron_status");
    expect(asStaff.error?.code).toBe("42501");
  });

  it("el staff con scope interno ve los jobs con la forma esperada", async () => {
    const r = await rpc(ctx.staff, "internal_cron_status");
    expect(r.error).toBeNull();
    const rows = r.data as Row[];
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    rows.forEach(expectShape);
    // Los jobs que llaman a una Edge salen como http.
    const http = rows.filter((x) => x.kind === "http");
    const sql = rows.filter((x) => x.kind === "sql");
    expect(http.length + sql.length).toBe(rows.length);
    // cron-history-retention (OPS-33) es SQL puro.
    const retention = rows.find((x) => x.jobname === "cron-history-retention");
    if (retention) expect(retention.kind).toBe("sql");
  });

  it("service_role también lee", async () => {
    const r = await rpc(ctx.admin, "internal_cron_status");
    expect(r.error).toBeNull();
    expect((r.data as Row[]).length).toBeGreaterThanOrEqual(1);
  });
});
