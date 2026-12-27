// @vitest-environment node
// =============================================================================
// SEC-38 (ADR-214): secretos del PIN autenticador sellados con la clave de
// Vault `pin_secrets_kek`.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
//
// Escenario: negocio con la feature por addon (dueña, encargado, encargado
// "heredado" con secretos en claro como antes de SEC-38, y cajera).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { base32Decode, hotp, rotatingCode, totp, totpCounter } from "@/lib/security/otp";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `pv-test-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
/** 'NSP' + versión 0x01: el prefijo del sobre (ver la migración de SEC-38). */
const SEALED_PREFIX = "\\x4e535001";

type User = { id: string; email: string; client: SupabaseClient };
const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  owner: User;
  manager: User;
  legacy: User;
  cashier: User;
  userIds: string[];
};

async function makeUser(admin: SupabaseClient, email: string, tenantId: string, role: string): Promise<User> {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  await admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, email, client };
}

type RpcOut = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcOut>;
const obj = (r: RpcOut) => r.data as Record<string, unknown>;

const toHex = (b: Uint8Array) => `\\x${Buffer.from(b).toString("hex")}`;
const fromHex = (s: string) => new Uint8Array(Buffer.from(s.replace(/^\\x/, ""), "hex"));

type Raw = { rotating_secret: string | null; totp_secret: string | null; totp_pending_secret: string | null };
async function raw(userId: string): Promise<Raw> {
  const { data, error } = await ctx.admin
    .from("supervisor_pin_methods")
    .select("rotating_secret, totp_secret, totp_pending_secret")
    .eq("tenant_id", ctx.tenant)
    .eq("user_id", userId)
    .single();
  if (error || !data) throw error ?? new Error("sin fila");
  return data as Raw;
}

const cashOut = (supervisor: string, pin: string) =>
  rpc(ctx.cashier.client, "supervisor_authorize", {
    p_action: "cash_out",
    p_supervisor_id: supervisor,
    p_pin: pin,
    p_amount: 50,
    p_reason: "Pago a proveedor",
  }).then(obj);

const unlockAll = async () => {
  for (const u of [ctx.cashier, ctx.owner, ctx.manager, ctx.legacy]) {
    await rpc(ctx.owner.client, "supervisor_unlock", { p_user_id: u.id });
  }
};

describe.skipIf(!enabled)("SEC-38 · secretos del PIN sellados con Vault", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: t, error: tErr } = await admin
      .from("tenants")
      .insert({ name: `Pin Vault ${STAMP}`, slug: `pin-vault-${STAMP}`, status: "active" })
      .select("id")
      .single();
    if (tErr || !t) throw tErr ?? new Error("tenant");
    ctx.tenant = t.id as string;
    const { error: addonErr } = await admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: "pin_autenticador", status: "active", source: "granted" });
    if (addonErr) throw addonErr;
    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.manager = await makeUser(admin, `enc-${STAMP}@test.local`, ctx.tenant, "manager");
    ctx.legacy = await makeUser(admin, `leg-${STAMP}@test.local`, ctx.tenant, "manager");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.userIds.push(ctx.owner.id, ctx.manager.id, ctx.legacy.id, ctx.cashier.id);

    const policy = await rpc(ctx.owner.client, "security_settings_get");
    const base = (obj(policy).pin_policy ?? {}) as Record<string, unknown>;
    const r = await rpc(ctx.owner.client, "security_settings_save", {
      p: {
        pin_rotation_hours: 12,
        pin_policy: { ...base, cash_out: { enabled: true, threshold: 0 } },
      },
    });
    if (r.error) throw new Error(r.error.message);
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    const t = ctx.tenant;
    await admin.from("supervisor_pin_notices").delete().eq("tenant_id", t);
    await admin.from("notifications").delete().eq("target_tenant_id", t);
    await admin.from("supervisor_one_time_pins").delete().eq("tenant_id", t);
    await admin.from("supervisor_pin_methods").delete().eq("tenant_id", t);
    await admin.from("supervisor_pin_guard").delete().eq("tenant_id", t);
    await admin.from("supervisor_auth_tokens").delete().eq("tenant_id", t);
    await admin.from("security_settings").delete().eq("tenant_id", t);
    await admin.from("subscription_addons").delete().eq("tenant_id", t);
    await admin.from("audit_logs").delete().eq("tenant_id", t);
    await admin.from("tenants").delete().eq("id", t);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("rotativo: se guarda sellado y sigue autorizando", async () => {
    const en = await rpc(ctx.manager.client, "supervisor_rotating_enable", { p_regenerate: false });
    expect(en.error).toBeNull();
    const r = await raw(ctx.manager.id);
    expect(r.rotating_secret?.startsWith(SEALED_PREFIX)).toBe(true);
    const sealed = fromHex(r.rotating_secret!);
    expect(sealed.length).toBeGreaterThan(36);

    const code = String(obj(await rpc(ctx.manager.client, "supervisor_rotating_code")).code);
    expect(code).toMatch(/^[0-9]{6}$/);
    // El sobre crudo no sirve como secreto.
    const now = Math.floor(Date.now() / 1000);
    expect(await rotatingCode(sealed, now, 12)).not.toBe(code);
    expect(await cashOut(ctx.manager.id, code)).toMatchObject({ ok: true, mode: "rotating" });
    await unlockAll();
  });

  it("TOTP: pendiente y confirmado sellados; el valor crudo no es un secreto TOTP válido", async () => {
    const enroll = obj(await rpc(ctx.owner.client, "supervisor_totp_begin", { p_step: 30 }));
    const secret = base32Decode(String(enroll.secret_base32));
    expect(secret.length).toBe(20);
    const pending = await raw(ctx.owner.id);
    expect(pending.totp_pending_secret?.startsWith(SEALED_PREFIX)).toBe(true);

    const now = Math.floor(Date.now() / 1000);
    const conf = await rpc(ctx.owner.client, "supervisor_totp_confirm", { p_code: await totp(secret, now) });
    expect(conf.error).toBeNull();
    const r = await raw(ctx.owner.id);
    expect(r.totp_pending_secret).toBeNull();
    expect(r.totp_secret?.startsWith(SEALED_PREFIX)).toBe(true);
    const sealed = fromHex(r.totp_secret!);
    expect(Buffer.from(sealed).equals(Buffer.from(secret))).toBe(false);

    // Los códigos del valor crudo no son los del secreto real...
    const next = await totp(secret, now + 30);
    const ctr = totpCounter(now + 30, 30);
    const fromRaw = await hotp(sealed, ctr, "sha1", 6);
    expect(fromRaw).not.toBe(next);
    // ...y no autorizan; el código real sí.
    expect((await cashOut(ctx.owner.id, fromRaw)).ok).toBe(false);
    expect(await cashOut(ctx.owner.id, next)).toMatchObject({ ok: true, mode: "totp" });
    await unlockAll();
  });

  it("filas heredadas en claro siguen andando y el backfill las sella (idempotente)", async () => {
    const totpSecret = new Uint8Array(randomBytes(20));
    const rotSecret = new Uint8Array(randomBytes(32));
    const { error } = await ctx.admin.from("supervisor_pin_methods").upsert(
      {
        tenant_id: ctx.tenant,
        user_id: ctx.legacy.id,
        rotating_secret: toHex(rotSecret),
        rotating_set_at: new Date().toISOString(),
        totp_secret: toHex(totpSecret),
        totp_step: 30,
        totp_confirmed_at: new Date().toISOString(),
      },
      { onConflict: "tenant_id,user_id" },
    );
    expect(error).toBeNull();
    const before = await raw(ctx.legacy.id);
    expect(before.totp_secret).toBe(toHex(totpSecret));
    expect(before.rotating_secret).toBe(toHex(rotSecret));

    // Heredado: el rotativo que calcula el servidor es el del secreto en claro.
    const now = Math.floor(Date.now() / 1000);
    const rot = String(obj(await rpc(ctx.legacy.client, "supervisor_rotating_code")).code);
    expect(rot).toBe(await rotatingCode(rotSecret, now, 12));
    expect(await cashOut(ctx.legacy.id, await totp(totpSecret, now))).toMatchObject({ ok: true, mode: "totp" });
    expect(await cashOut(ctx.legacy.id, rot)).toMatchObject({ ok: true, mode: "rotating" });
    await unlockAll();

    // Backfill: sella sólo lo que estaba en claro.
    const bf = await rpc(ctx.admin, "_pin_secrets_backfill");
    expect(bf.error).toBeNull();
    expect(Number(bf.data)).toBeGreaterThanOrEqual(1);
    const after = await raw(ctx.legacy.id);
    expect(after.totp_secret?.startsWith(SEALED_PREFIX)).toBe(true);
    expect(after.rotating_secret?.startsWith(SEALED_PREFIX)).toBe(true);

    // Idempotente: una segunda corrida no toca lo sellado.
    expect((await rpc(ctx.admin, "_pin_secrets_backfill")).error).toBeNull();
    expect(await raw(ctx.legacy.id)).toEqual(after);

    // Sellado, sigue autorizando con los mismos secretos.
    const rot2 = String(obj(await rpc(ctx.legacy.client, "supervisor_rotating_code")).code);
    expect(rot2).toBe(rot);
    expect(await cashOut(ctx.legacy.id, await totp(totpSecret, now + 30))).toMatchObject({ ok: true, mode: "totp" });
    expect(await cashOut(ctx.legacy.id, rot2)).toMatchObject({ ok: true, mode: "rotating" });
    await unlockAll();
  });

  it("nadie de afuera ejecuta los helpers ni el backfill", async () => {
    for (const u of [ctx.owner, ctx.cashier]) {
      for (const [fn, args] of [
        ["_pin_kek", {}],
        ["_pin_open", { p: "\\x00" }],
        ["_pin_seal", { p: "\\x00" }],
        ["_pin_is_sealed", { p: "\\x00" }],
        ["_pin_secrets_backfill", {}],
      ] as const) {
        expect((await rpc(u.client, fn, args)).error, `${u.email} ejecutó ${fn}`).not.toBeNull();
      }
    }
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    expect((await rpc(anon, "_pin_kek")).error).not.toBeNull();
  });
});
