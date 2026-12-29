// @vitest-environment node
// =============================================================================
// Alertas por email al staff ante incidentes (OPS-36, ADR-230):
// ops_alerts_run(), ops_incident_ack(), ops_alert_settings_get/save.
//
// Dos partes:
//   · psql contra DB_URL (lo exporta `supabase status -o env` en el job `rls`):
//     destinatarios, deduplicación, throttle por clave, tormenta y resumen
//     diario. Todo dentro de transacciones que terminan en ROLLBACK, con el
//     advisory lock del job tomado (el job real de CI sale con 'locked') y
//     p_now fijo en 2030 (no choca con avisos reales de la base).
//   · supabase-js con las variables de tests/integration/rls.test.ts:
//     reconocer y elegir destinatarios sólo desde el panel interno, support
//     sólo lectura, audit_logs.
// Sin las variables se saltan. NUNCA apuntar DB_URL ni SUPABASE_TEST_URL a
// producción. No manda emails: sólo mira la cola system_emails.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const DB_URL = process.env.DB_URL;
const isLocal = (() => {
  try {
    return ["127.0.0.1", "localhost", "host.docker.internal"].includes(new URL(DB_URL ?? "").hostname);
  } catch {
    return false;
  }
})();
const hasPsql = (() => {
  try {
    execFileSync("psql", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const sqlEnabled = Boolean(DB_URL && isLocal && hasPsql);

/** Corre SQL y devuelve las líneas `clave=valor` como objeto. */
function run(sql: string): Record<string, string> {
  const out = execFileSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    encoding: "utf8",
    input: sql,
  });
  const res: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const m = line.trim().match(/^([a-z0-9_]+)=(.*)$/);
    if (m) res[m[1]!] = m[2]!;
  }
  return res;
}

const SUPER = "00000000-0000-4000-8000-0000000036a1";
const ADMIN = "00000000-0000-4000-8000-0000000036a2";
const OWNER = "00000000-0000-4000-8000-0000000036a3";
const T0 = "'2030-01-15 15:00:00+00'::timestamptz"; // 12:00 en Argentina

// Lock del job, staff de prueba (un super_admin, un admin y un usuario de
// negocio) y los incidentes abiertos de la base reconocidos (sólo en la
// transacción) para que no se mezclen.
const PRELUDE = `
begin;
select pg_advisory_xact_lock(hashtext('ops36_ops_alerts'));
update public.ops_incidents set acknowledged_at = now() where resolved_at is null and acknowledged_at is null;
insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
                        raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
values ('00000000-0000-0000-0000-000000000000', '${SUPER}', 'authenticated', 'authenticated', 'ops36-super@test.local', '', now(), '{}', '{}', now(), now()),
       ('00000000-0000-0000-0000-000000000000', '${ADMIN}', 'authenticated', 'authenticated', 'ops36-admin@test.local', '', now(), '{}', '{}', now(), now()),
       ('00000000-0000-0000-0000-000000000000', '${OWNER}', 'authenticated', 'authenticated', 'ops36-owner@test.local', '', now(), '{}', '{}', now(), now());
insert into public.users (id, email) values
  ('${SUPER}', 'ops36-super@test.local'), ('${ADMIN}', 'ops36-admin@test.local'), ('${OWNER}', 'ops36-owner@test.local')
on conflict (id) do nothing;
update public.users set is_internal = true, internal_level = 'super_admin' where id = '${SUPER}';
update public.users set is_internal = true, internal_level = 'admin' where id = '${ADMIN}';
update public.ops_alert_settings set recipient_user_ids = '{}' where id = 1;
`;
const mails = (who: string, like: string) =>
  `(select count(*) from public.system_emails where recipient = 'ops36-${who}@test.local' and subject like '${like}')`;
const at = (min: number) => `${T0} + interval '${min} minutes'`;

describe("OPS-36 · entorno", () => {
  it("en CI corre contra la base local (no se saltea en silencio)", () => {
    if (process.env.CI && process.env.SUPABASE_TEST_URL)
      expect(sqlEnabled, `DB_URL=${DB_URL ? "sí" : "no"} local=${isLocal} psql=${hasPsql}`).toBe(true);
  });
});

describe.skipIf(!sqlEnabled)("OPS-36 · alertas", () => {
  it("un critical encola 1 email por destinatario (super_admin por defecto) y no se repite", () => {
    const r = run(`${PRELUDE}
select public.ops_incident_upsert('edge', 'ops-test', 'critical', 'boom <b>x</b> ana@x.com');
select 'r1=' || (public.ops_alerts_run(${at(0)}) ->> 'critical');
select 'super1=' || ${mails("super", "%ops-test%")};
select 'admin1=' || ${mails("admin", "%ops-test%")};
select 'owner1=' || ${mails("owner", "%ops-test%")};
select 'esc=' || (html_content like '%boom &lt;b&gt;x&lt;/b&gt; [email]%' and html_content not like '%<b>x</b>%')
  from public.system_emails where recipient = 'ops36-super@test.local' and subject like '%ops-test%';
select 'queue=' || kind || '|' || status from public.system_emails
 where recipient = 'ops36-super@test.local' and subject like '%ops-test%';
-- 10 minutos después: el mismo incidente no vuelve a avisar.
select 'r2=' || (public.ops_alerts_run(${at(10)}) ->> 'critical');
select 'super2=' || ${mails("super", "%ops-test%")};
-- Se resuelve y reabre (fila nueva) dentro de la hora: throttle por clave.
update public.ops_incidents set resolved_at = now() where source = 'edge' and key = 'ops-test' and resolved_at is null;
select public.ops_incident_upsert('edge', 'ops-test', 'critical', 'otra vez');
select 'r3=' || (public.ops_alerts_run(${at(20)}) ->> 'critical');
select 'r4=' || (public.ops_alerts_run(${at(61)}) ->> 'critical');
select 'super3=' || ${mails("super", "%ops-test%")};
-- Reconocido: no avisa más.
update public.ops_incidents set resolved_at = now() where source = 'edge' and key = 'ops-test' and resolved_at is null;
select public.ops_incident_upsert('edge', 'ops-test', 'critical', 'tercera');
update public.ops_incidents set acknowledged_at = now() where source = 'edge' and key = 'ops-test' and resolved_at is null;
select 'r5=' || (public.ops_alerts_run(${at(200)}) ->> 'critical');
rollback;
`);
    expect(r.r1).toBe("1");
    expect(r.super1).toBe("1");
    expect(r.admin1).toBe("0");
    expect(r.owner1).toBe("0");
    expect(r.esc).toBe("true");
    expect(r.queue).toBe("system|pending");
    expect(r.r2).toBe("0");
    expect(r.super2).toBe("1");
    expect(r.r3).toBe("0");
    expect(r.r4).toBe("1");
    expect(r.super3).toBe("2");
    expect(r.r5).toBe("0");
  });

  it("escalar de high a critical borra el reconocimiento y avisa", () => {
    const r = run(`${PRELUDE}
select public.ops_incident_upsert('webhook', 'ops36-prov', 'high', 'x');
update public.ops_incidents set acknowledged_at = now() where source = 'webhook' and key = 'ops36-prov';
select 'r1=' || (public.ops_alerts_run(${at(0)}) ->> 'critical');
select public.ops_incident_upsert('webhook', 'ops36-prov', 'critical', 'y', null, 10);
select 'r2=' || (public.ops_alerts_run(${at(5)}) ->> 'critical');
select 'super=' || ${mails("super", "%ops36-prov%")};
rollback;
`);
    expect(r.r1).toBe("0");
    expect(r.r2).toBe("1");
    expect(r.super).toBe("1");
  });

  it("destinatarios elegidos: sólo staff interno; si no queda ninguno, los super_admin", () => {
    const r = run(`${PRELUDE}
update public.ops_alert_settings set recipient_user_ids = array['${ADMIN}'::uuid] where id = 1;
select 'who1=' || string_agg(email, ',' order by email) from public._ops_alert_recipients() where email like 'ops36-%';
-- Un usuario de negocio (o que dejó de ser staff) nunca recibe: vuelve al respaldo.
update public.ops_alert_settings set recipient_user_ids = array['${OWNER}'::uuid] where id = 1;
select 'who2=' || string_agg(email, ',' order by email) from public._ops_alert_recipients() where email like 'ops36-%';
update public.ops_alert_settings set recipient_user_ids = array['${ADMIN}'::uuid] where id = 1;
update public.users set is_internal = false where id = '${ADMIN}';
select 'who3=' || string_agg(email, ',' order by email) from public._ops_alert_recipients() where email like 'ops36-%';
-- Con ban, tampoco.
update auth.users set banned_until = now() + interval '1 day' where id = '${SUPER}';
select 'who4=' || count(*) from public._ops_alert_recipients() where email like 'ops36-%';
rollback;
`);
    expect(r.who1).toBe("ops36-admin@test.local");
    expect(r.who2).toBe("ops36-super@test.local");
    expect(r.who3).toBe("ops36-super@test.local");
    expect(r.who4).toBe("0");
  });

  it("más de 3 críticos a la vez van en un solo digest", () => {
    const r = run(`${PRELUDE}
select public.ops_incident_upsert('cron', 'ops36-storm-' || g, 'critical', 'x') from generate_series(1, 4) g;
select 'r=' || (public.ops_alerts_run(${at(0)}) ->> 'storm');
select 'digest=' || ${mails("super", "4 incidentes críticos%")};
select 'single=' || ${mails("super", "Incidente crítico:%")};
select 'rows=' || count(*) from public.ops_incident_alerts where key like 'ops36-storm-%' and kind = 'storm';
select 'r2=' || (public.ops_alerts_run(${at(5)}) ->> 'emails');
rollback;
`);
    expect(r.r).toBe("4");
    expect(r.digest).toBe("1");
    expect(r.single).toBe("0");
    expect(r.rows).toBe("4");
    expect(r.r2).toBe("0");
  });

  it("resumen diario de los high a las 9:00 de Argentina, una vez por día", () => {
    const r = run(`${PRELUDE}
select public.ops_incident_upsert('arca', 'ops36-dead', 'high', 'x');
-- 08:55 AR: todavía no.
select 'r1=' || (public.ops_alerts_run('2030-01-15 11:55:00+00') ->> 'daily_high');
-- 09:02 AR: sale.
select 'r2=' || (public.ops_alerts_run('2030-01-15 12:02:00+00') ->> 'daily_high');
select 'r3=' || (public.ops_alerts_run('2030-01-15 12:07:00+00') ->> 'daily_high');
select 'mail=' || ${mails("super", "Resumen diario:%")};
-- Al día siguiente, de nuevo.
select 'r4=' || (public.ops_alerts_run('2030-01-16 12:02:00+00') ->> 'daily_high');
rollback;
`);
    expect(Number(r.r1)).toBe(0);
    expect(Number(r.r2)).toBeGreaterThanOrEqual(1);
    expect(r.r3).toBe("0");
    expect(r.mail).toBe("1");
    expect(Number(r.r4)).toBeGreaterThanOrEqual(1);
  });

  it("permisos, plantillas y job programado cada 5 minutos", () => {
    const r = run(`
select 'run_auth=' || has_function_privilege('authenticated', 'public.ops_alerts_run(timestamptz)', 'EXECUTE');
select 'run_svc=' || has_function_privilege('service_role', 'public.ops_alerts_run(timestamptz)', 'EXECUTE');
select 'rcpt_auth=' || has_function_privilege('authenticated', 'public._ops_alert_recipients()', 'EXECUTE');
select 'ack_anon=' || has_function_privilege('anon', 'public.ops_incident_ack(uuid)', 'EXECUTE');
select 'ack_auth=' || has_function_privilege('authenticated', 'public.ops_incident_ack(uuid)', 'EXECUTE');
select 'settings=' || has_table_privilege('authenticated', 'public.ops_alert_settings', 'SELECT');
select 'alerts=' || has_table_privilege('authenticated', 'public.ops_incident_alerts', 'SELECT');
select 'tpl=' || count(*) from public.system_email_templates where key in ('ops_incident_alert', 'ops_incident_digest');
select 'jobs=' || count(*) from cron.job where jobname = 'ops-alerts';
select 'schedule=' || schedule from cron.job where jobname = 'ops-alerts';
select 'command=' || command from cron.job where jobname = 'ops-alerts';
`);
    expect(r.run_auth).toBe("false");
    expect(r.run_svc).toBe("true");
    expect(r.rcpt_auth).toBe("false");
    expect(r.ack_anon).toBe("false");
    expect(r.ack_auth).toBe("true");
    expect(r.settings).toBe("false");
    expect(r.alerts).toBe("false");
    expect(r.tpl).toBe("2");
    expect(r.jobs).toBe("1");
    expect(r.schedule).toBe("2-57/5 * * * *");
    expect(r.command).toBe("select public.ops_alerts_run()");
  });
});

// ---------------------------------------------------------------------------
// Reconocer y destinatarios desde el panel (RLS / guards)
// ---------------------------------------------------------------------------
const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const rlsEnabled = Boolean(URL_ && ANON && SERVICE);
const STAMP = `ops36-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

describe.skipIf(!rlsEnabled)("OPS-36 · /internal/ops: reconocer y destinatarios", () => {
  const ctx = {} as {
    admin: SupabaseClient;
    tenant: string;
    userIds: string[];
    ids: Record<string, string>;
    incident: string;
    owner: SupabaseClient;
    adminPanel: SupabaseClient;
    adminNoScope: SupabaseClient;
    supportPanel: SupabaseClient;
  };

  async function makeUser(email: string, appMeta: Record<string, unknown>, tenantId?: string) {
    const { data, error } = await ctx.admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true, app_metadata: appMeta });
    if (error) throw error;
    const id = data.user!.id;
    const internal = appMeta.is_internal === true;
    await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0], is_internal: internal } as never);
    const level = appMeta.internal_level as string | undefined;
    if (level) await ctx.admin.from("users").update({ internal_level: level } as never).eq("id", id);
    if (tenantId) await ctx.admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role: "owner", status: "active" });
    ctx.userIds.push(id);
    ctx.ids[email] = id;
  }

  async function signIn(email: string, internalScope: boolean) {
    const c = createClient(URL_!, ANON!, {
      auth: { persistSession: false },
      ...(internalScope ? { global: { headers: { "x-ninja-scope": "internal" } } } : {}),
    });
    const { error } = await c.auth.signInWithPassword({ email, password: PASSWORD });
    if (error) throw error;
    return c;
  }

  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.ids = {};
    const { data, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `Ops ${STAMP}`, slug: STAMP, status: "active", industry: "kiosco" })
      .select("id")
      .single();
    if (error) throw error;
    ctx.tenant = (data as { id: string }).id;
    await makeUser(`owner-${STAMP}@test.local`, { current_tenant_id: ctx.tenant }, ctx.tenant);
    await makeUser(`admin-${STAMP}@test.local`, { is_internal: true, internal_level: "admin" });
    await makeUser(`support-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    ctx.owner = await signIn(`owner-${STAMP}@test.local`, false);
    ctx.adminPanel = await signIn(`admin-${STAMP}@test.local`, true);
    ctx.adminNoScope = await signIn(`admin-${STAMP}@test.local`, false);
    ctx.supportPanel = await signIn(`support-${STAMP}@test.local`, true);
    const { data: id, error: upErr } = await ctx.admin.rpc("ops_incident_upsert" as never, {
      p_source: "edge",
      p_key: STAMP,
      p_severity: "critical",
      p_sample: "fallo",
    } as never);
    if (upErr) throw upErr;
    ctx.incident = id as unknown as string;
  });

  afterAll(async () => {
    if (!ctx.admin) return;
    await ctx.admin.from("ops_incident_alerts" as never).delete().eq("key", STAMP);
    await ctx.admin.from("ops_incidents").delete().eq("key", STAMP);
    await ctx.admin.from("ops_alert_settings" as never).update({ recipient_user_ids: [] } as never).eq("id", 1);
    for (const id of ctx.userIds) await ctx.admin.auth.admin.deleteUser(id);
    if (ctx.tenant) await ctx.admin.from("tenants").delete().eq("id", ctx.tenant);
  });

  it("el dueño, el staff fuera del panel y support no reconocen", async () => {
    for (const c of [ctx.owner, ctx.adminNoScope, ctx.supportPanel]) {
      const { error } = await c.rpc("ops_incident_ack" as never, { p_id: ctx.incident } as never);
      expect(error?.code).toBe("42501");
    }
    const { data } = await ctx.admin.from("ops_incidents").select("acknowledged_at").eq("id", ctx.incident).single();
    expect((data as { acknowledged_at: string | null }).acknowledged_at).toBeNull();
  });

  it("el staff desde el panel reconoce (idempotente) y queda en audit_logs", async () => {
    const first = await ctx.adminPanel.rpc("ops_incident_ack" as never, { p_id: ctx.incident } as never);
    expect(first.error).toBeNull();
    expect((first.data as { already: boolean }).already).toBe(false);
    const again = await ctx.adminPanel.rpc("ops_incident_ack" as never, { p_id: ctx.incident } as never);
    expect((again.data as { already: boolean }).already).toBe(true);
    const { data: row } = await ctx.admin
      .from("ops_incidents")
      .select("acknowledged_at, acknowledged_by")
      .eq("id", ctx.incident)
      .single();
    expect((row as { acknowledged_by: string }).acknowledged_by).toBe(ctx.ids[`admin-${STAMP}@test.local`]);
    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("tenant_id, actor_user_id, action")
      .eq("entity_id", ctx.incident)
      .eq("action", "ops_incident_acknowledged");
    expect(audit).toEqual([
      { tenant_id: null, actor_user_id: ctx.ids[`admin-${STAMP}@test.local`], action: "ops_incident_acknowledged" },
    ]);
    const missing = await ctx.adminPanel.rpc("ops_incident_ack" as never, { p_id: "00000000-0000-4000-8000-000000000000" } as never);
    expect(missing.error?.message).toContain("not_found");
  });

  it("destinatarios: sólo staff interno, guarda con auditoría; support y el dueño no", async () => {
    const adminId = ctx.ids[`admin-${STAMP}@test.local`]!;
    const ownerId = ctx.ids[`owner-${STAMP}@test.local`]!;
    for (const c of [ctx.owner, ctx.supportPanel, ctx.adminNoScope]) {
      const { error } = await c.rpc("ops_alert_settings_save" as never, { p_user_ids: [adminId] } as never);
      expect(error?.code).toBe("42501");
    }
    expect((await ctx.owner.rpc("ops_alert_settings_get" as never)).error?.code).toBe("42501");
    const bad = await ctx.adminPanel.rpc("ops_alert_settings_save" as never, { p_user_ids: [ownerId] } as never);
    expect(bad.error?.message).toContain("not_internal_user");
    const ok = await ctx.adminPanel.rpc("ops_alert_settings_save" as never, { p_user_ids: [adminId, adminId] } as never);
    expect(ok.error).toBeNull();
    const res = ok.data as { selected: string[]; fallback: boolean; effective: string[] };
    expect(res.selected).toEqual([adminId]);
    expect(res.fallback).toBe(false);
    expect(res.effective).toEqual([`admin-${STAMP}@test.local`]);
    // Support puede leer.
    expect((await ctx.supportPanel.rpc("ops_alert_settings_get" as never)).error).toBeNull();
    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action")
      .eq("actor_user_id", adminId)
      .eq("action", "ops_alert_recipients_saved");
    expect((audit ?? []).length).toBe(1);
  });

  it("los guardarraíles de RLS siguen en cero", async () => {
    for (const fn of ["rls_internal_scope_leaks", "rls_bare_current_tenant_policies", "rls_policies_without_initplan"]) {
      const { data, error } = await ctx.admin.rpc(fn as never);
      expect(error, fn).toBeNull();
      expect(data, fn).toEqual([]);
    }
  });
});
