// @vitest-environment node
// =============================================================================
// PRD-26 (ADR-337) · Recordatorios automáticos por email, contra la base
// (migración 20270219120000_prd26_recordatorios.sql):
//   · un turno a 24 h encola 1 email; correr el tick dos veces (o dos a la vez)
//     no duplica;
//   · un negocio sin la feature no encola; con el flag reminders_engine
//     apagado tampoco;
//   · sin email, con baja o sin consentimiento no se encola;
//   · cumpleaños de hoy (Argentina) desde la hora elegida;
//   · claim / mark: lo tomado no se vuelve a tomar y queda sent;
//   · link de baja (anon): marca la baja, audita, y el token inválido no;
//   · configuración: sólo dueño o encargado, con la feature, auditada; RLS.
// Nunca se manda un email: la Edge no corre acá (el cron no existe en CI) y el
// envío se simula con reminders_mark.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd26-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: User;
  cashier: User;
  ownerB: User;
  userIds: string[];
  flagId: string;
  ana: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

type LogRow = { id: string; customer_id: string; kind: string; ref_key: string; status: string; system_email_id: string | null };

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
  return { id, client };
}

async function addCustomer(tenant: string, name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { data, error } = await ctx.admin
    .from("customers")
    .insert({ tenant_id: tenant, name: `${name} ${STAMP}`, ...extra } as never)
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("customer");
  return (data as { id: string }).id;
}

async function addAppointment(tenant: string, customer: string, hoursFromNow: number): Promise<string> {
  const { data, error } = await ctx.admin
    .from("appointments")
    .insert({
      tenant_id: tenant,
      customer_id: customer,
      service_name: "Corte",
      starts_at: new Date(Date.now() + hoursFromNow * 3_600_000).toISOString(),
      duration_min: 30,
    } as never)
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("appointment");
  return (data as { id: string }).id;
}

async function setFlag(tenant: string, on: boolean) {
  const { error } = await ctx.admin
    .from("tenant_feature_flags")
    .upsert({ tenant_id: tenant, feature_flag_id: ctx.flagId, enabled: on } as never, { onConflict: "tenant_id,feature_flag_id" });
  if (error) throw error;
}

async function logOf(tenant: string): Promise<LogRow[]> {
  const { data, error } = await ctx.admin
    .from("reminder_log")
    .select("id, customer_id, kind, ref_key, status, system_email_id")
    .eq("tenant_id", tenant)
    .order("created_at");
  if (error) throw new Error(error.message);
  return (data ?? []) as LogRow[];
}

async function tick(): Promise<void> {
  const r = await rpc(ctx.admin, "reminders_tick", { p_limit: 500 });
  expect(r.error).toBeNull();
}

describe.skipIf(!enabled)("PRD-26 · recordatorios automáticos por email", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const t = await admin
      .from("tenants")
      .insert([
        { name: `PRD26 ${STAMP}`, slug: `r-${STAMP}`, status: "active" },
        { name: `PRD26 B ${STAMP}`, slug: `rb-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (t.error || !t.data) throw t.error ?? new Error("tenants");
    const rows = t.data as { id: string; slug: string }[];
    ctx.tenant = rows.find((x) => x.slug === `r-${STAMP}`)!.id;
    ctx.tenantB = rows.find((x) => x.slug === `rb-${STAMP}`)!.id;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.ownerB.id);

    const flag = await admin.from("feature_flags").select("id").eq("key", "reminders_engine").single();
    if (flag.error || !flag.data) throw flag.error ?? new Error("flag");
    ctx.flagId = (flag.data as { id: string }).id;

    // Los dos negocios tienen email propio y el flag prendido; sólo A tiene la feature.
    for (const tenant of [ctx.tenant, ctx.tenantB]) {
      const smtp = await admin
        .from("tenant_email_smtp")
        .insert({ tenant_id: tenant, host: "smtp.invalid", from_email: "hola@negocio.test", from_name: "Negocio" } as never);
      if (smtp.error) throw smtp.error;
      await setFlag(tenant, true);
    }

    ctx.ana = await addCustomer(ctx.tenant, "Ana", { email: "Ana@Cliente.test" });
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    await admin.from("system_emails").delete().in("tenant_id", [ctx.tenant, ctx.tenantB]);
    await admin.from("subscription_addons").delete().in("tenant_id", [ctx.tenant, ctx.tenantB]);
    await admin.from("tenants").delete().in("id", [ctx.tenant, ctx.tenantB]);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("feature OPTIONAL del grupo clientes y flag apagado por defecto", async () => {
    const { data } = await ctx.admin.from("features").select("grupo, is_basic").eq("key", "recordatorios_auto").single();
    expect(data).toMatchObject({ grupo: "clientes", is_basic: false });
    const { data: f } = await ctx.admin.from("feature_flags").select("default_enabled").eq("key", "reminders_engine").single();
    expect(f).toMatchObject({ default_enabled: false });
  });

  it("configuración: sin la feature no se guarda; el cajero no puede; el dueño sí (auditado)", async () => {
    const noFeat = await rpc(ctx.owner.client, "reminder_settings_save", { p: { enabled: true } });
    expect(noFeat.error?.message).toMatch(/feature_not_in_plan: recordatorios_auto/);

    const add = await ctx.admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: "recordatorios_auto", status: "active", source: "granted" } as never);
    expect(add.error).toBeNull();

    const caj = await rpc(ctx.cashier.client, "reminder_settings_save", { p: { enabled: true } });
    expect(caj.error?.message).toMatch(/forbidden/);

    const bad = await rpc(ctx.owner.client, "reminder_settings_save", { p: { appointment_hours_before: 0 } });
    expect(bad.error?.message).toMatch(/out_of_range/);
    const badTpl = await rpc(ctx.owner.client, "reminder_settings_save", { p: { templates: { otro: { subject: "a", body: "b" } } } });
    expect(badTpl.error?.message).toMatch(/invalid_templates/);

    const ok = await rpc(ctx.owner.client, "reminder_settings_save", {
      p: { enabled: true, appointment_hours_before: 24, send_hour: 0, birthdays_enabled: true },
    });
    expect(ok.error).toBeNull();
    expect(ok.data).toMatchObject({ enabled: true, appointment_hours_before: 24, send_hour: 0 });

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("tenant_id", ctx.tenant)
      .eq("entity_type", "reminder_settings");
    expect((audit ?? []).map((a) => (a as { action: string }).action)).toContain("reminder_settings_created");
  });

  it("un turno a 24 h encola 1 email; correr dos veces (y dos a la vez) no duplica", async () => {
    await addAppointment(ctx.tenant, ctx.ana, 23.5);
    await tick();
    let log = await logOf(ctx.tenant);
    expect(log.filter((l) => l.kind === "appointment")).toHaveLength(1);
    expect(log[0]).toMatchObject({ customer_id: ctx.ana, status: "queued" });

    const { data: mail } = await ctx.admin
      .from("system_emails")
      .select("kind, status, recipient, subject, html_content")
      .eq("id", log[0]!.system_email_id!)
      .single();
    expect(mail).toMatchObject({ kind: "reminder_appointment", status: "pending", recipient: "ana@cliente.test" });
    expect(String((mail as { html_content: string }).html_content)).toMatch(/\/baja\/[0-9a-f]{64}/);

    await tick();
    await Promise.all([tick(), tick()]);
    log = await logOf(ctx.tenant);
    expect(log.filter((l) => l.kind === "appointment")).toHaveLength(1);
    const { count } = await ctx.admin
      .from("system_emails")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenant)
      .eq("kind", "reminder_appointment");
    expect(count).toBe(1);
  });

  it("sin email, con baja o con el turno lejos / cancelado no se encola", async () => {
    const sinEmail = await addCustomer(ctx.tenant, "Beto");
    const baja = await addCustomer(ctx.tenant, "Caro", { email: "caro@cliente.test", reminders_opt_out: true });
    const lejos = await addCustomer(ctx.tenant, "Dino", { email: "dino@cliente.test" });
    const malo = await addCustomer(ctx.tenant, "Eva", { email: "no-es-un-email" });
    await addAppointment(ctx.tenant, sinEmail, 20);
    await addAppointment(ctx.tenant, baja, 20);
    await addAppointment(ctx.tenant, lejos, 48);
    await addAppointment(ctx.tenant, malo, 20);
    await tick();
    const ids = (await logOf(ctx.tenant)).map((l) => l.customer_id);
    for (const c of [sinEmail, baja, lejos, malo]) expect(ids).not.toContain(c);
  });

  it("un negocio sin la feature no encola (aunque tenga flag, email y configuración)", async () => {
    const cust = await addCustomer(ctx.tenantB, "Fede", { email: "fede@cliente.test" });
    const s = await ctx.admin.from("reminder_settings").insert({ tenant_id: ctx.tenantB, enabled: true } as never);
    expect(s.error).toBeNull();
    await addAppointment(ctx.tenantB, cust, 20);
    await tick();
    expect(await logOf(ctx.tenantB)).toEqual([]);
  });

  it("con el flag reminders_engine apagado no encola; al prenderlo sí", async () => {
    const gabi = await addCustomer(ctx.tenant, "Gabi", { email: "gabi@cliente.test" });
    await addAppointment(ctx.tenant, gabi, 10);
    await setFlag(ctx.tenant, false);
    try {
      await tick();
      expect((await logOf(ctx.tenant)).map((l) => l.customer_id)).not.toContain(gabi);
    } finally {
      await setFlag(ctx.tenant, true);
    }
    await tick();
    expect((await logOf(ctx.tenant)).map((l) => l.customer_id)).toContain(gabi);
  });

  it("cumpleaños de hoy (Argentina) desde la hora elegida, uno por año", async () => {
    const ar = new Date(Date.now() - 3 * 3_600_000);
    const mm = String(ar.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(ar.getUTCDate()).padStart(2, "0");
    if (`${mm}-${dd}` === "02-29") return; // el 29/2 lo cubre la regla del 28/2
    const hugo = await addCustomer(ctx.tenant, "Hugo", { email: "hugo@cliente.test", birth_date: `1990-${mm}-${dd}` });
    await tick();
    await tick();
    const rows = (await logOf(ctx.tenant)).filter((l) => l.customer_id === hugo);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "birthday", ref_key: `birthday:${ar.getUTCFullYear()}` });
  });

  it("claim + mark: lo tomado no se vuelve a tomar y queda sent en el log y en system_emails", async () => {
    type Claimed = { log_id: string; tenant_id: string; recipient: string; html: string };
    const mine = (rows: Claimed[]) => rows.filter((r) => r.tenant_id === ctx.tenant);
    const first = await rpc(ctx.admin, "reminders_claim", { p_limit: 200 });
    expect(first.error).toBeNull();
    const claimed = mine((first.data ?? []) as Claimed[]);
    expect(claimed.length).toBeGreaterThanOrEqual(1);
    expect(claimed.every((c) => c.html.includes("/baja/"))).toBe(true);

    const again = await rpc(ctx.admin, "reminders_claim", { p_limit: 200 });
    expect(mine((again.data ?? []) as Claimed[])).toEqual([]);

    for (const c of claimed) {
      const m = await rpc(ctx.admin, "reminders_mark", { p_id: c.log_id, p_status: "sent", p_error: null });
      expect(m.data).toBe(true);
    }
    // Marcar dos veces no cambia nada (sólo desde 'sending').
    const twice = await rpc(ctx.admin, "reminders_mark", { p_id: claimed[0]!.log_id, p_status: "failed", p_error: "x" });
    expect(twice.data).toBe(false);

    const log = await logOf(ctx.tenant);
    const anaRow = log.find((l) => l.customer_id === ctx.ana)!;
    expect(anaRow.status).toBe("sent");
    const { data: mail } = await ctx.admin.from("system_emails").select("status").eq("id", anaRow.system_email_id!).single();
    expect(mail).toMatchObject({ status: "sent" });

    await tick();
    expect((await logOf(ctx.tenant)).filter((l) => l.customer_id === ctx.ana)).toHaveLength(1);
  });

  it("link de baja (anon): marca la baja una vez y audita; token inválido no", async () => {
    const anaRow = (await logOf(ctx.tenant)).find((l) => l.customer_id === ctx.ana)!;
    const { data: mail } = await ctx.admin.from("system_emails").select("html_content").eq("id", anaRow.system_email_id!).single();
    const token = String((mail as { html_content: string }).html_content).match(/\/baja\/([0-9a-f]{64})/)![1]!;

    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const bad = await rpc(anon, "reminders_unsubscribe", { p_token: "f".repeat(64) });
    expect(bad.data).toMatchObject({ ok: false, reason: "invalid" });

    const ok = await rpc(anon, "reminders_unsubscribe", { p_token: token });
    expect(ok.error).toBeNull();
    expect(ok.data).toMatchObject({ ok: true, business: `PRD26 ${STAMP}`, already: false });
    const { data: c } = await ctx.admin.from("customers").select("reminders_opt_out, reminders_opt_out_at").eq("id", ctx.ana).single();
    expect(c).toMatchObject({ reminders_opt_out: true });
    expect((c as { reminders_opt_out_at: string | null }).reminders_opt_out_at).not.toBeNull();

    const again = await rpc(anon, "reminders_unsubscribe", { p_token: token });
    expect(again.data).toMatchObject({ ok: true, already: true });

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("entity_id", ctx.ana)
      .eq("action", "reminders_opt_out");
    expect(audit ?? []).toHaveLength(1);

    // Dado de baja, un turno nuevo no encola.
    await addAppointment(ctx.tenant, ctx.ana, 12);
    await tick();
    expect((await logOf(ctx.tenant)).filter((l) => l.customer_id === ctx.ana)).toHaveLength(1);
  });

  it("RLS: el negocio lee su log y su configuración; el otro negocio y anon no; nadie escribe por el Data API", async () => {
    const own = await ctx.cashier.client.from("reminder_log").select("id").eq("tenant_id", ctx.tenant);
    expect((own.data ?? []).length).toBeGreaterThan(0);
    const cfg = await ctx.cashier.client.from("reminder_settings").select("enabled").eq("tenant_id", ctx.tenant);
    expect(cfg.data).toEqual([{ enabled: true }]);

    const other = await ctx.ownerB.client.from("reminder_log").select("id").eq("tenant_id", ctx.tenant);
    expect(other.data ?? []).toEqual([]);
    const otherCfg = await ctx.ownerB.client.from("reminder_settings").select("tenant_id").eq("tenant_id", ctx.tenant);
    expect(otherCfg.data ?? []).toEqual([]);

    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    for (const tbl of ["reminder_log", "reminder_settings"]) {
      const { data } = await anon.from(tbl).select("*").limit(1);
      expect(data ?? []).toEqual([]);
    }
    const w = await ctx.owner.client.from("reminder_settings").update({ daily_cap: 5 } as never).eq("tenant_id", ctx.tenant);
    expect(w.error).not.toBeNull();

    for (const fn of ["reminders_tick", "reminders_claim"]) {
      const r = await rpc(ctx.owner.client, fn, { p_limit: 1 });
      expect(r.error, fn).not.toBeNull();
    }
  });
});
