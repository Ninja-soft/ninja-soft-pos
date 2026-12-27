// @vitest-environment node
// =============================================================================
// ADR-213 (SEC-39): aviso al supervisor cuando se usa su PIN.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
//
// Escenario: negocio A (dueña con PIN fijo, encargado y cajero con su turno
// abierto en "Centro") y negocio B (otro dueño) para el aislamiento.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `pn-test-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PIN = "4829";

type User = { id: string; email: string; client: SupabaseClient };
const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  manager: User;
  cashier: User;
  ownerB: User;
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

type RpcOut = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcOut>;
const obj = (r: RpcOut) => r.data as Record<string, unknown>;

async function newTenant(admin: SupabaseClient, name: string) {
  const { data, error } = await admin
    .from("tenants")
    .insert({ name, slug: `${name.toLowerCase().replace(/\s+/g, "-")}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("tenant");
  return data.id as string;
}

type Notif = { id: string; target_tenant_id: string | null; target_user_id: string | null; type: string; title: string; body: string | null };

/** Notificaciones de seguridad de los dos negocios. */
async function securityNotifs(): Promise<Notif[]> {
  const { data, error } = await ctx.admin
    .from("notifications")
    .select("id, target_tenant_id, target_user_id, type, title, body")
    .in("target_tenant_id", [ctx.tenant, ctx.tenantB])
    .eq("type", "security");
  if (error) throw error;
  return (data ?? []) as Notif[];
}

/** Las notificaciones de seguridad que aparecieron después de `before`. */
async function newNotifs(before: Notif[]): Promise<Notif[]> {
  const seen = new Set(before.map((n) => n.id));
  return (await securityNotifs()).filter((n) => !seen.has(n.id));
}

const authorize = (u: User, supervisor: string, pin: string, amount = 500) =>
  rpc(u.client, "supervisor_authorize", {
    p_action: "cash_out",
    p_supervisor_id: supervisor,
    p_pin: pin,
    p_amount: amount,
    p_reason: "Pago a proveedor",
  });

async function unlockAll() {
  for (const id of [ctx.owner.id, ctx.manager.id, ctx.cashier.id]) {
    await rpc(ctx.owner.client, "supervisor_unlock", { p_user_id: id });
  }
}

describe.skipIf(!enabled)("ADR-213 · aviso de uso del PIN de supervisor", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    ctx.tenant = await newTenant(admin, `Pn A ${STAMP}`);
    ctx.tenantB = await newTenant(admin, `Pn B ${STAMP}`);
    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.manager = await makeUser(admin, `enc-${STAMP}@test.local`, ctx.tenant, "manager");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.manager.id, ctx.cashier.id, ctx.ownerB.id);

    for (const u of [ctx.owner, ctx.manager]) {
      const r = await rpc(u.client, "supervisor_set_pin", { p_pin: PIN });
      if (r.error) throw new Error(r.error.message);
    }
    // Pocos intentos para probar el bloqueo.
    const s = await rpc(ctx.owner.client, "security_settings_save", { p: { pin_max_attempts: 3 } });
    if (s.error) throw new Error(s.error.message);

    // El cajero trabaja en Centro con su turno abierto.
    const st = await ctx.owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    const reg = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: (st.data as unknown as { id: string }).id, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
    const sh = await rpc(ctx.cashier.client, "open_cash_shift", {
      p_register_id: (reg.data as unknown as { id: string }).id,
      p_opening_amount: 0,
    });
    if (sh.error) throw new Error(sh.error.message);
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenant, ctx.tenantB].filter(Boolean)) {
      await admin.from("notifications").delete().eq("target_tenant_id", t);
      await admin.from("supervisor_pin_notices").delete().eq("tenant_id", t);
      await admin.from("supervisor_notify_prefs").delete().eq("tenant_id", t);
      await admin.from("supervisor_pin_guard").delete().eq("tenant_id", t);
      await admin.from("supervisor_auth_tokens").delete().eq("tenant_id", t);
      await admin.from("account_supervisor_pins").delete().eq("tenant_id", t);
      await admin.from("security_settings").delete().eq("tenant_id", t);
      // audit_logs es inmutable (ADR-083): si el negocio no se puede borrar
      // por sus auditorías, queda (datos de prueba con sello único).
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("autorizar como cajero avisa sólo a ese supervisor, con acción, monto, cajero y sucursal", async () => {
    const before = await securityNotifs();
    const ok = obj(await authorize(ctx.cashier, ctx.owner.id, PIN, 1500));
    expect(ok).toMatchObject({ ok: true });

    const all = await newNotifs(before);
    expect(all).toHaveLength(1);
    expect(all[0]!).toMatchObject({ target_tenant_id: ctx.tenant, target_user_id: ctx.owner.id, type: "security" });
    expect(all[0]!.body).toContain("un retiro de caja por $ 1.500");
    expect(all[0]!.body).toContain(`cajero caj-${STAMP}`);
    expect(all[0]!.body).toContain("sucursal Centro");

    // Por RLS la ve la dueña; el encargado, el cajero y el otro negocio no.
    const mine = await ctx.owner.client.from("notifications").select("id").eq("id", all[0]!.id);
    expect(mine.data ?? []).toHaveLength(1);
    for (const u of [ctx.manager, ctx.cashier, ctx.ownerB]) {
      const other = await u.client.from("notifications").select("id").eq("id", all[0]!.id);
      expect(other.data ?? [], u.email).toHaveLength(0);
    }
  });

  it("el supervisor que se autoriza a sí mismo no recibe aviso", async () => {
    const before = await securityNotifs();
    expect(obj(await authorize(ctx.owner, ctx.owner.id, PIN))).toMatchObject({ ok: true });
    expect(await newNotifs(before)).toHaveLength(0);
  });

  it("bloqueo por intentos fallidos: un aviso de bloqueo para el supervisor", async () => {
    const before = await securityNotifs();
    for (let i = 0; i < 3; i++) {
      const r = obj(await authorize(ctx.cashier, ctx.manager.id, "9999"));
      expect(r.ok).toBe(false);
    }
    const all = await newNotifs(before);
    expect(all).toHaveLength(1);
    expect(all[0]!).toMatchObject({ target_tenant_id: ctx.tenant, target_user_id: ctx.manager.id });
    expect(all[0]!.title).toMatch(/bloqueado/);
    expect(all[0]!.body).toContain(`cajero caj-${STAMP}`);
    await unlockAll();
  });

  it("preferencia: campana apagada no avisa; mail prendido deja el mail pendiente para alerts_email", async () => {
    expect((await rpc(ctx.cashier.client, "supervisor_notify_prefs_save", { p_bell: false, p_email: true })).error?.message).toMatch(
      /forbidden/,
    );
    const def = obj(await rpc(ctx.owner.client, "supervisor_notify_prefs_get"));
    expect(def).toMatchObject({ bell: true, email: false, has_email: true });
    const saved = await rpc(ctx.owner.client, "supervisor_notify_prefs_save", { p_bell: false, p_email: true });
    expect(saved.error).toBeNull();
    expect(obj(saved)).toMatchObject({ bell: false, email: true });

    const before = await securityNotifs();
    expect(obj(await authorize(ctx.cashier, ctx.owner.id, PIN))).toMatchObject({ ok: true });
    expect(await newNotifs(before)).toHaveLength(0);

    const { data: notices } = await ctx.admin
      .from("supervisor_pin_notices")
      .select("id, supervisor_id, notification_id, email_status")
      .eq("tenant_id", ctx.tenant)
      .eq("email_status", "pending");
    expect(notices ?? []).toHaveLength(1);
    expect(notices![0]!).toMatchObject({ supervisor_id: ctx.owner.id, notification_id: null });

    // La cola que consume la Edge alerts_email lo trae con el mail de la dueña.
    const pending = (await rpc(ctx.admin, "alert_email_pending", { p_limit: 500 })).data as {
      event_id: string;
      kind: string;
      recipients: string[];
    }[];
    const ev = pending.find((e) => e.event_id === notices![0]!.id);
    expect(ev).toMatchObject({ kind: "pin_supervisor", recipients: [ctx.owner.email.toLowerCase()] });
    const marked = await rpc(ctx.admin, "alert_email_mark", { p_ids: [ev!.event_id], p_status: "skipped", p_error: "test" });
    expect(marked.data).toBe(1);

    await rpc(ctx.owner.client, "supervisor_notify_prefs_save", { p_bell: true, p_email: false });
  });

  it("nadie lee las preferencias ni los avisos por PostgREST; las internas no se exponen", async () => {
    for (const u of [ctx.owner, ctx.manager, ctx.cashier, ctx.ownerB]) {
      for (const table of ["supervisor_notify_prefs", "supervisor_pin_notices"]) {
        const { data, error } = await u.client.from(table).select("*");
        expect(error !== null || (data ?? []).length === 0, `${u.email} leyó ${table}`).toBe(true);
      }
    }
    const internal = await rpc(ctx.cashier.client, "_pin_notify", {
      p_tenant: ctx.tenant,
      p_kind: "used",
      p_supervisor: ctx.owner.id,
      p_requester: ctx.cashier.id,
      p_action: "cash_out",
      p_amount: 1,
      p_ref: null,
    });
    expect(internal.error).not.toBeNull();
    expect((await rpc(ctx.cashier.client, "alert_email_pending", { p_limit: 1 })).error).not.toBeNull();
  });
});
