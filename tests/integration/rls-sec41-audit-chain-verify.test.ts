// @vitest-environment node
// =============================================================================
// SEC-41: internal_audit_chain_verify (migración 20270208170000_sec41_audit_chain_verified).
//
// Botón "Verificar cadena" de la ficha del negocio: verifica la cadena del
// negocio (audit_chain_verify), la cruza con el ancla más reciente
// (audit_chain_verify_anchor) y deja un audit_chain_verified con el staff
// como actor. Guard: staff con internal_scope() o service_role.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos inmutables
// (audit_logs, audit_anchors).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { anchorDigest, anchorDocument } from "@/supabase/functions/_shared/auditAnchor";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `sec41-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type RpcResult = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

type Head = { tenant_key: string; last_seq: number; last_hash: string };
type Verified = {
  ok: boolean;
  tenant_id: string;
  chain: {
    ok: boolean;
    checked: number;
    head_seq: number | null;
    issues: Array<{ kind: string; seq?: number; row: unknown }>;
  };
  anchor: null | {
    anchor_date: string;
    digest: string;
    tenant_ok: boolean;
    head: { seq: number; hash: string } | null;
    issues: Array<{ kind: string; tenant?: string; seq?: number }>;
  };
};

const ctx = {} as {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  owner: SupabaseClient;
  staff: SupabaseClient;
  staffId: string;
  userIds: string[];
  headA: Head;
};

// Fechas después de las de rls-audit-anchor (2200 + ≤ 100.000 días): el ancla
// de esta suite es la más reciente aunque las dos corran en la misma base.
const base = Date.UTC(2700, 0, 1) + Math.floor(Math.random() * 10_000) * 10 * 86_400_000;
const day = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);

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

async function makeTenant(label: string): Promise<string> {
  const { data, error } = await ctx.admin
    .from("tenants")
    .insert({ name: `${label} ${STAMP}`, slug: `${label.toLowerCase()}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("tenant");
  return (data as { id: string }).id;
}

async function seedAndSeal(tenant: string): Promise<Head> {
  const rows = [1, 2, 3].map((n) => ({ tenant_id: tenant, entity_type: "test", action: `sec41_${n}_${STAMP}`, after_data: { n } }));
  const { error } = await ctx.admin.from("audit_logs").insert(rows);
  if (error) throw error;
  const sealed = await rpc(ctx.admin, "audit_chain_seal", { p_tenant: tenant, p_limit: 1000 });
  if (sealed.error) throw new Error(sealed.error.message);
  const { data: h, error: hErr } = await ctx.admin
    .from("audit_chain_heads")
    .select("tenant_key, last_seq, last_hash")
    .eq("tenant_key", tenant)
    .single();
  if (hErr || !h) throw hErr ?? new Error("head");
  return h as Head;
}

async function insertAnchor(date: string, heads: Head[]) {
  const doc = anchorDocument(date, heads as never);
  const { digest } = await anchorDigest(doc);
  const { error } = await ctx.admin
    .from("audit_anchors")
    .insert({ anchor_date: date, digest, heads: doc.heads, destinations: { email: { ok: true }, storage: { ok: true } } });
  if (error) throw error;
  return digest;
}

describe.skipIf(!enabled)("SEC-41 · verificar cadena desde el panel interno", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.tenantA = await makeTenant("VerA");
    ctx.tenantB = await makeTenant("VerB");
    await makeUser(`owner-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, ctx.tenantA, "owner");
    ctx.owner = await signIn(`owner-${STAMP}@test.local`);
    ctx.staffId = await makeUser(`staff-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    ctx.staff = await signIn(`staff-${STAMP}@test.local`, { "x-ninja-scope": "internal" });
    ctx.headA = await seedAndSeal(ctx.tenantA);
    await seedAndSeal(ctx.tenantB);
  }, 90_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB]) {
      if (!t) continue;
      await ctx.admin.from("tenant_users").delete().eq("tenant_id", t);
      await ctx.admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await ctx.admin.from("users").delete().eq("id", id);
      await ctx.admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("el dueño y el staff sin scope interno no verifican", async () => {
    const asOwner = await rpc(ctx.owner, "internal_audit_chain_verify", { p_tenant: ctx.tenantA });
    expect(asOwner.error?.code).toBe("42501");
    const noScope = await signIn(`staff-${STAMP}@test.local`);
    const asStaff = await rpc(noScope, "internal_audit_chain_verify", { p_tenant: ctx.tenantA });
    expect(asStaff.error?.code).toBe("42501");
  });

  it("negocio inexistente", async () => {
    const r = await rpc(ctx.staff, "internal_audit_chain_verify", { p_tenant: "00000000-0000-0000-0000-0000000000aa" });
    expect(r.error?.message).toMatch(/tenant_not_found/);
  });

  it("cadena íntegra + ancla que coincide, y queda audit_chain_verified con el staff", async () => {
    const digest = await insertAnchor(day(0), [ctx.headA]);
    const r = await rpc(ctx.staff, "internal_audit_chain_verify", { p_tenant: ctx.tenantA });
    expect(r.error).toBeNull();
    const v = r.data as Verified;
    expect(v.ok).toBe(true);
    expect(v.tenant_id).toBe(ctx.tenantA);
    expect(v.chain.ok).toBe(true);
    expect(v.chain.checked).toBeGreaterThanOrEqual(3);
    expect(v.chain.issues).toEqual([]);
    expect(v.anchor).toMatchObject({
      anchor_date: day(0),
      digest,
      tenant_ok: true,
      head: { seq: ctx.headA.last_seq, hash: ctx.headA.last_hash },
      issues: [],
    });

    const { data: logs, error } = await ctx.admin
      .from("audit_logs")
      .select("actor_user_id, entity_type, entity_id, after_data")
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "audit_chain_verified");
    expect(error).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs![0]).toMatchObject({
      actor_user_id: ctx.staffId,
      entity_type: "audit_chain",
      entity_id: ctx.tenantA,
      after_data: { ok: true, chain_ok: true, anchor_date: day(0), anchor_ok: true, issues: 0 },
    });
  });

  it("negocio sin cabeza en el ancla: coincide sin head", async () => {
    const r = await rpc(ctx.staff, "internal_audit_chain_verify", { p_tenant: ctx.tenantB });
    expect(r.error).toBeNull();
    const v = r.data as Verified;
    expect(v.anchor?.head).toBeNull();
    expect(v.anchor?.tenant_ok).toBe(true);
  });

  it("ancla alterada: no coincide para el negocio", async () => {
    await insertAnchor(day(1), [{ ...ctx.headA, last_hash: "0".repeat(64) }]);
    const v = (await rpc(ctx.staff, "internal_audit_chain_verify", { p_tenant: ctx.tenantA })).data as Verified;
    expect(v.ok).toBe(false);
    expect(v.chain.ok).toBe(true);
    expect(v.anchor?.anchor_date).toBe(day(1));
    expect(v.anchor?.tenant_ok).toBe(false);
    expect(v.anchor?.issues.map((i) => i.kind)).toEqual(["anchor_mismatch"]);
    // El negocio B no está en esa ancla: sus problemas no se le cuentan.
    const vb = (await rpc(ctx.staff, "internal_audit_chain_verify", { p_tenant: ctx.tenantB })).data as Verified;
    expect(vb.anchor?.tenant_ok).toBe(true);
  });

  it("cabeza adelantada: tail_missing con la fila afectada (o null si no existe)", async () => {
    const { data: h } = await ctx.admin.from("audit_chain_heads").select("last_seq").eq("tenant_key", ctx.tenantB).single();
    const bumped = (h as { last_seq: number }).last_seq + 5;
    const upd = await ctx.admin.from("audit_chain_heads").update({ last_seq: bumped }).eq("tenant_key", ctx.tenantB);
    expect(upd.error).toBeNull();
    const v = (await rpc(ctx.staff, "internal_audit_chain_verify", { p_tenant: ctx.tenantB })).data as Verified;
    expect(v.ok).toBe(false);
    expect(v.chain.issues).toEqual([{ kind: "tail_missing", seq: bumped, row: null }]);
    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("after_data")
      .eq("tenant_id", ctx.tenantB)
      .eq("action", "audit_chain_verified")
      .order("created_at", { ascending: false })
      .limit(1);
    expect(logs![0]).toMatchObject({ after_data: { ok: false, chain_ok: false, issue_kinds: ["tail_missing"] } });
  });
});
