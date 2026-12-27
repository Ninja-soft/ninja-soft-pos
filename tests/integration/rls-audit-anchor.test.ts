// @vitest-environment node
// =============================================================================
// SEC-40 · ADR-207: ancla diaria de la cadena de auditoría
// (migración 20270201200000_sec40_audit_anchors).
//
// Siembra filas de auditoría de un negocio, las sella, arma un ancla con sus
// cabezas (el digest lo calcula el mismo código de la Edge y se cruza con
// audit_anchor_canonical del SQL) y verifica con audit_chain_verify_anchor:
// ok, ancla alterada (hash, digest, seq que no existe), guard de acceso,
// tabla sin acceso para el cliente e inmutabilidad de la fila.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos (audit_logs y
// audit_anchors son inmutables y quedan en la base local).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { anchorDigest, anchorDocument, sha256Hex } from "@/supabase/functions/_shared/auditAnchor";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `anchor-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type RpcResult = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

type Verify = {
  ok: boolean;
  digest?: string;
  checked?: number;
  error?: string;
  issues: Array<{ kind: string; tenant?: string; seq?: number }>;
};

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  owner: SupabaseClient;
  staffInternal: SupabaseClient;
  userIds: string[];
  head: { tenant_key: string; last_seq: number; last_hash: string };
};

// Fechas únicas por corrida (anchor_date es unique y las filas no se borran).
const base = Date.UTC(2200, 0, 1) + Math.floor(Math.random() * 10_000) * 10 * 86_400_000;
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

async function makeUser(email: string, appMeta: Record<string, unknown>, role?: string): Promise<string> {
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: appMeta,
  });
  if (error) throw error;
  const id = data.user!.id;
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  if (role) {
    const { error: tuErr } = await ctx.admin
      .from("tenant_users")
      .insert({ tenant_id: ctx.tenant, user_id: id, role, status: "active" });
    if (tuErr) throw tuErr;
  }
  ctx.userIds.push(id);
  return id;
}

async function insertAnchor(date: string, heads: unknown[], digestOverride?: string) {
  const doc = anchorDocument(date, heads as never);
  const { digest } = await anchorDigest(doc);
  const { data, error } = await ctx.admin
    .from("audit_anchors")
    .insert({ anchor_date: date, digest: digestOverride ?? digest, heads: doc.heads, destinations: {} })
    .select("id")
    .single();
  if (error) throw error;
  return { id: (data as { id: string }).id, digest, doc };
}

describe.skipIf(!enabled)("SEC-40 · ancla de la cadena de auditoría", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const { data: t, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `Ancla ${STAMP}`, slug: `anc-${STAMP}`, status: "active" })
      .select("id")
      .single();
    if (error || !t) throw error ?? new Error("tenant");
    ctx.tenant = (t as { id: string }).id;

    await makeUser(`owner-${STAMP}@test.local`, { current_tenant_id: ctx.tenant }, "owner");
    ctx.owner = await signIn(`owner-${STAMP}@test.local`);
    await makeUser(`staff-${STAMP}@test.local`, { is_internal: true, internal_level: "admin" });
    ctx.staffInternal = await signIn(`staff-${STAMP}@test.local`, { "x-ninja-scope": "internal" });

    const rows = [1, 2, 3].map((n) => ({
      tenant_id: ctx.tenant,
      entity_type: "test",
      action: `anchor_${n}_${STAMP}`,
      after_data: { n },
    }));
    const { error: aErr } = await ctx.admin.from("audit_logs").insert(rows);
    if (aErr) throw aErr;
    const sealed = await rpc(ctx.admin, "audit_chain_seal", { p_tenant: ctx.tenant, p_limit: 1000 });
    if (sealed.error) throw new Error(sealed.error.message);

    const { data: h, error: hErr } = await ctx.admin
      .from("audit_chain_heads")
      .select("tenant_key, last_seq, last_hash")
      .eq("tenant_key", ctx.tenant)
      .single();
    if (hErr || !h) throw hErr ?? new Error("head");
    ctx.head = h as typeof ctx.head;
  }, 90_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    await ctx.admin.from("tenant_users").delete().eq("tenant_id", ctx.tenant);
    await ctx.admin.from("tenants").delete().eq("id", ctx.tenant);
    for (const id of ctx.userIds) {
      await ctx.admin.from("users").delete().eq("id", id);
      await ctx.admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("el JSON canónico del SQL es el mismo que el de la Edge", async () => {
    const doc = anchorDocument(day(0), [ctx.head, { tenant_key: "00000000-0000-0000-0000-000000000000", last_seq: 5, last_hash: "ab" }]);
    const { canonical, digest } = await anchorDigest(doc);
    const sql = await rpc(ctx.admin, "audit_anchor_canonical", { p_date: day(0), p_heads: doc.heads });
    expect(sql.error).toBeNull();
    expect(sql.data).toBe(canonical);
    expect(await sha256Hex(sql.data as string)).toBe(digest);
  });

  it("ancla sembrada: verifica ok (service_role y staff con scope)", async () => {
    const { digest } = await insertAnchor(day(1), [ctx.head]);
    const ver = await rpc(ctx.admin, "audit_chain_verify_anchor", { p_date: day(1) });
    expect(ver.error).toBeNull();
    expect(ver.data).toMatchObject({ ok: true, digest, checked: 1, issues: [] });

    // Más actividad después del ancla: lo anclado no cambió, sigue ok.
    await ctx.admin.from("audit_logs").insert({ tenant_id: ctx.tenant, entity_type: "test", action: `anchor_after_${STAMP}` });
    await rpc(ctx.admin, "audit_chain_seal", { p_tenant: ctx.tenant, p_limit: 1000 });
    const again = await rpc(ctx.staffInternal, "audit_chain_verify_anchor", { p_date: day(1) });
    expect(again.error).toBeNull();
    expect((again.data as Verify).ok).toBe(true);
  });

  it("ancla alterada: hash distinto, seq inexistente y digest que no cierra", async () => {
    const tampered = { ...ctx.head, last_hash: "0".repeat(64) };
    await insertAnchor(day(2), [tampered]);
    const v1 = (await rpc(ctx.admin, "audit_chain_verify_anchor", { p_date: day(2) })).data as Verify;
    expect(v1.ok).toBe(false);
    expect(v1.issues.map((i) => i.kind)).toEqual(["anchor_mismatch"]);

    const ahead = { ...ctx.head, last_seq: ctx.head.last_seq + 10_000 };
    await insertAnchor(day(3), [ahead]);
    const v2 = (await rpc(ctx.admin, "audit_chain_verify_anchor", { p_date: day(3) })).data as Verify;
    expect(v2.ok).toBe(false);
    expect(v2.issues.map((i) => i.kind).sort()).toEqual(["anchor_missing", "head_regressed"]);

    await insertAnchor(day(4), [ctx.head], "f".repeat(64));
    const v3 = (await rpc(ctx.admin, "audit_chain_verify_anchor", { p_date: day(4) })).data as Verify;
    expect(v3.ok).toBe(false);
    expect(v3.issues.map((i) => i.kind)).toEqual(["digest_mismatch"]);
  });

  it("fecha sin ancla", async () => {
    const v = await rpc(ctx.admin, "audit_chain_verify_anchor", { p_date: day(-1) });
    expect(v.error).toBeNull();
    expect(v.data).toMatchObject({ ok: false, error: "anchor_not_found" });
  });

  it("el dueño no verifica ni lee anclas; el staff sin scope tampoco", async () => {
    const v = await rpc(ctx.owner, "audit_chain_verify_anchor", { p_date: day(1) });
    expect(v.error?.code).toBe("42501");
    const { data } = await ctx.owner.from("audit_anchors").select("id");
    expect(data ?? []).toEqual([]);
    const canon = await rpc(ctx.owner, "audit_anchor_canonical", { p_date: day(1), p_heads: [] });
    expect(canon.error).not.toBeNull();

    const staffNoScope = await signIn(`staff-${STAMP}@test.local`);
    const v2 = await rpc(staffNoScope, "audit_chain_verify_anchor", { p_date: day(1) });
    expect(v2.error?.code).toBe("42501");
  });

  it("la fila del ancla no se edita ni se borra (salvo destinations)", async () => {
    const { id } = await insertAnchor(day(5), [ctx.head]);
    const upd = await ctx.admin.from("audit_anchors").update({ digest: "a".repeat(64) }).eq("id", id);
    expect(upd.error?.message).toMatch(/audit_anchors_immutable/);
    const del = await ctx.admin.from("audit_anchors").delete().eq("id", id);
    expect(del.error?.message).toMatch(/audit_anchors_immutable/);
    const dest = await ctx.admin
      .from("audit_anchors")
      .update({ destinations: { email: { ok: true, status: "sent", at: new Date().toISOString() } } })
      .eq("id", id);
    expect(dest.error).toBeNull();
    const dup = await ctx.admin.from("audit_anchors").insert({ anchor_date: day(5), digest: "b".repeat(64), heads: [] });
    expect(dup.error?.code).toBe("23505");
  });
});
