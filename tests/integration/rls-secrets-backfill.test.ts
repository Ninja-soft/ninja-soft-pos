// @vitest-environment node
// =============================================================================
// SEC-37 · ADR-248: RPC del backfill de secretos sellados
// (migración 20270206100000_sec37_secrets_backfill).
//
//   * secrets_backfill_set: CAS por sha256 (sella, no re-sella, no pisa un
//     valor que cambió), rechaza valores sin enc:v1:, claves jsonb no
//     sensibles, tablas fuera de lista e internal_cron.
//   * secrets_backfill_backup: copia en backup_secrets_<yyyymmdd> y no la pisa
//     al re-correr el mismo día.
//   * anon y authenticated no pueden ejecutar ninguna de las dos.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { open, seal } from "@/supabase/functions/_shared/secretBox";
import { sha256Hex } from "@/supabase/functions/_shared/secretsBackfill";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `sec37-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
// Clave de prueba (sólo tests): 0x00..0x1f.
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
// Sufijo de backup lejos de cualquier fecha real (la base local es efímera).
const SUFFIX = `2${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;

type RpcResult = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

const ctx = {} as {
  admin: SupabaseClient;
  owner: SupabaseClient;
  anon: SupabaseClient;
  tenant: string;
  paymentId: string;
  userIds: string[];
};

const set = (c: SupabaseClient, a: Record<string, unknown>) => rpc(c, "secrets_backfill_set", a);

describe.skipIf(!enabled)("SEC-37 · RPC del backfill de secretos", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const { data: t, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `Backfill ${STAMP}`, slug: `bf-${STAMP}`, status: "active" })
      .select("id")
      .single();
    if (error || !t) throw error ?? new Error("tenant");
    ctx.tenant = (t as { id: string }).id;

    const email = `owner-${STAMP}@test.local`;
    const { data: u, error: uErr } = await ctx.admin.auth.admin.createUser({
      email,
      password: PASSWORD,
      email_confirm: true,
      app_metadata: { current_tenant_id: ctx.tenant },
    });
    if (uErr) throw uErr;
    ctx.userIds.push(u.user!.id);
    await ctx.admin.from("users").upsert({ id: u.user!.id, email, full_name: "owner" });
    await ctx.admin.from("tenant_users").insert({ tenant_id: ctx.tenant, user_id: u.user!.id, role: "owner", status: "active" });
    ctx.owner = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const { error: sErr } = await ctx.owner.auth.signInWithPassword({ email, password: PASSWORD });
    if (sErr) throw sErr;

    const { error: smtpErr } = await ctx.admin
      .from("tenant_email_smtp")
      .upsert({ tenant_id: ctx.tenant, host: "smtp.test.local", password: "smtp-pass-1", resend_api_key: "" });
    if (smtpErr) throw smtpErr;

    const { data: ps, error: psErr } = await ctx.admin
      .from("payment_secrets")
      .insert({ tenant_id: ctx.tenant, provider_key: "mercadopago", secrets: { access_token: "APP_USR-at", mp_user_id: "42" } })
      .select("id")
      .single();
    if (psErr || !ps) throw psErr ?? new Error("payment_secrets");
    ctx.paymentId = (ps as { id: string }).id;
  }, 90_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    await ctx.admin.from("payment_secrets").delete().eq("tenant_id", ctx.tenant);
    await ctx.admin.from("tenant_email_smtp").delete().eq("tenant_id", ctx.tenant);
    await ctx.admin.from("tenant_users").delete().eq("tenant_id", ctx.tenant);
    await ctx.admin.from("tenants").delete().eq("id", ctx.tenant);
    for (const id of ctx.userIds) {
      await ctx.admin.from("users").delete().eq("id", id);
      await ctx.admin.auth.admin.deleteUser(id);
    }
  });

  it("anon y authenticated no ejecutan las RPC", async () => {
    for (const c of [ctx.anon, ctx.owner]) {
      const b = await rpc(c, "secrets_backfill_backup", { p_suffix: SUFFIX });
      expect(b.error, "backup").not.toBeNull();
      const s = await set(c, {
        p_table: "tenant_email_smtp",
        p_pk: { tenant_id: ctx.tenant },
        p_column: "password",
        p_field: null,
        p_old_sha256: await sha256Hex("smtp-pass-1"),
        p_new: await seal("smtp-pass-1", KEY),
      });
      expect(s.error, "set").not.toBeNull();
    }
    const { data } = await ctx.admin.from("tenant_email_smtp").select("password").eq("tenant_id", ctx.tenant).single();
    expect((data as { password: string }).password).toBe("smtp-pass-1");
  });

  it("backup: crea la copia y no la pisa al re-correr", async () => {
    const first = await rpc(ctx.admin, "secrets_backfill_backup", { p_suffix: SUFFIX });
    expect(first.error).toBeNull();
    const d1 = first.data as { schema: string; tables: Record<string, { rows: number; created: boolean }> };
    expect(d1.schema).toBe(`backup_secrets_${SUFFIX}`);
    expect(Object.keys(d1.tables).sort()).toEqual(
      ["delivery_channel_secrets", "ml_tokens", "nubceo_credentials", "payment_secrets", "platform_secrets", "shipping_secrets", "tenant_email_smtp"],
    );
    expect(d1.tables.tenant_email_smtp?.created).toBe(true);
    expect(d1.tables.tenant_email_smtp?.rows).toBeGreaterThan(0);

    const again = await rpc(ctx.admin, "secrets_backfill_backup", { p_suffix: SUFFIX });
    expect(again.error).toBeNull();
    expect(Object.values((again.data as typeof d1).tables).every((t) => t.created === false)).toBe(true);

    const bad = await rpc(ctx.admin, "secrets_backfill_backup", { p_suffix: "x; drop table y" });
    expect(bad.error?.message).toMatch(/invalid_backup_suffix/);
  });

  it("text: sella con CAS y no re-sella ni pisa un valor distinto", async () => {
    const args = {
      p_table: "tenant_email_smtp",
      p_pk: { tenant_id: ctx.tenant },
      p_column: "password",
      p_field: null,
      p_old_sha256: await sha256Hex("otro-valor"),
      p_new: await seal("smtp-pass-1", KEY),
    };
    // Hash de otro valor: no escribe.
    expect((await set(ctx.admin, args)).data).toBe(false);
    // Hash correcto: escribe.
    const ok = await set(ctx.admin, { ...args, p_old_sha256: await sha256Hex("smtp-pass-1") });
    expect(ok.error).toBeNull();
    expect(ok.data).toBe(true);
    const { data } = await ctx.admin.from("tenant_email_smtp").select("password").eq("tenant_id", ctx.tenant).single();
    const stored = (data as { password: string }).password;
    expect(await open(stored, KEY)).toBe("smtp-pass-1");
    // Re-correr: ya está sellado, no escribe.
    expect((await set(ctx.admin, { ...args, p_old_sha256: await sha256Hex("smtp-pass-1") })).data).toBe(false);
  });

  it("jsonb: sella una clave sensible y deja el resto igual", async () => {
    const r = await set(ctx.admin, {
      p_table: "payment_secrets",
      p_pk: { id: ctx.paymentId },
      p_column: "secrets",
      p_field: "access_token",
      p_old_sha256: await sha256Hex("APP_USR-at"),
      p_new: await seal("APP_USR-at", KEY),
    });
    expect(r.error).toBeNull();
    expect(r.data).toBe(true);
    const { data } = await ctx.admin.from("payment_secrets").select("secrets").eq("id", ctx.paymentId).single();
    const s = (data as { secrets: Record<string, string> }).secrets;
    expect(s.mp_user_id).toBe("42");
    expect(await open(String(s.access_token), KEY)).toBe("APP_USR-at");
  });

  it("rechaza valor sin enc:v1, clave no sensible, objetivo fuera de lista e internal_cron", async () => {
    const h = await sha256Hex("42");
    const plain = await set(ctx.admin, {
      p_table: "payment_secrets", p_pk: { id: ctx.paymentId }, p_column: "secrets", p_field: "mp_user_id", p_old_sha256: h, p_new: "42",
    });
    expect(plain.error?.message).toMatch(/not_sealed/);
    const field = await set(ctx.admin, {
      p_table: "payment_secrets", p_pk: { id: ctx.paymentId }, p_column: "secrets", p_field: "mp_user_id", p_old_sha256: h, p_new: await seal("42", KEY),
    });
    expect(field.error?.message).toMatch(/field_not_allowed/);
    const other = await set(ctx.admin, {
      p_table: "email_providers", p_pk: { id: ctx.paymentId }, p_column: "api_key", p_field: null, p_old_sha256: h, p_new: await seal("x", KEY),
    });
    expect(other.error?.message).toMatch(/target_not_allowed/);

    const { data: before } = await ctx.admin.from("platform_secrets").select("secrets").eq("key", "internal_cron").maybeSingle();
    const tok = (before as { secrets?: Record<string, unknown> } | null)?.secrets?.token;
    const cron = await set(ctx.admin, {
      p_table: "platform_secrets",
      p_pk: { key: "internal_cron" },
      p_column: "secrets",
      p_field: "token",
      p_old_sha256: await sha256Hex(typeof tok === "string" ? tok : ""),
      p_new: await seal("x", KEY),
    });
    expect(cron.error).toBeNull();
    expect(cron.data).toBe(false);
    const { data: after } = await ctx.admin.from("platform_secrets").select("secrets").eq("key", "internal_cron").maybeSingle();
    expect(after).toEqual(before);
  });
});
