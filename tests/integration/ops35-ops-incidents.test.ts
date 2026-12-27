// @vitest-environment node
// =============================================================================
// Incidentes de operación (OPS-35, ADR-229): ops_incidents, ops_incident_upsert
// y el recolector ops_collect_incidents().
//
// Dos partes:
//   · psql contra DB_URL (lo exporta `supabase status -o env` en el job `rls`):
//     el recolector abre, deduplica y resuelve incidentes ante fallos
//     simulados. Todo dentro de transacciones que terminan en ROLLBACK.
//   · supabase-js con las variables de tests/integration/rls.test.ts: RLS (un
//     negocio no ve nada; el staff sólo desde el panel interno) y permisos.
// Sin las variables se saltan. NUNCA apuntar DB_URL ni SUPABASE_TEST_URL a
// producción.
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

// Toma el lock del recolector (el job real de CI sale con 'locked') y frena al
// worker de pg_cron mientras dura la transacción; deja la marca de agua justo
// antes de las corridas simuladas (runid 900000000+, por encima de las reales).
const PRELUDE = `
begin;
select pg_advisory_xact_lock(hashtext('ops35_ops_collector'));
lock table cron.job_run_details in exclusive mode;
-- Las corridas reales que quedaron a medio camino (el lock frena su UPDATE) no
-- tienen que frenar la marca de agua.
update cron.job_run_details set status = 'succeeded' where status not in ('succeeded', 'failed');
insert into public.ops_collector_state (id, last_runid, last_collected_at)
values (1, 900000000, now() - interval '5 minutes')
on conflict (id) do update set last_runid = excluded.last_runid, last_collected_at = excluded.last_collected_at;
select cron.schedule('ops35-test-job', '0 0 1 1 *', 'select 1');
`;
const runs = (from: number, to: number, status: string, start: string, msg = "ERROR: boom ana@x.com dni 30123456") => `
insert into cron.job_run_details (jobid, runid, database, username, command, status, return_message, start_time, end_time)
select (select jobid from cron.job where jobname = 'ops35-test-job'), 900000000 + g, 'postgres', 'postgres', 'select 1',
       '${status}', '${msg}', ${start} + g * interval '1 second', ${start} + g * interval '1 second'
  from generate_series(${from}, ${to}) g;
`;

describe("OPS-35 · entorno", () => {
  it("en CI corre contra la base local (no se saltea en silencio)", () => {
    if (process.env.CI && process.env.SUPABASE_TEST_URL)
      expect(sqlEnabled, `DB_URL=${DB_URL ? "sí" : "no"} local=${isLocal} psql=${hasPsql}`).toBe(true);
  });
});

describe.skipIf(!sqlEnabled)("OPS-35 · recolector de incidentes", () => {
  it("un cron que falla abre UN incidente, suma, escala y se resuelve con una corrida buena", () => {
    const r = run(`${PRELUDE}
${runs(1, 2, "failed", "now() - interval '4 minutes'")}
select 'c1=' || (public.ops_collect_incidents() ->> 'crons_failed');
select 'i1=' || count || '|' || severity || '|' || sample
  from public.ops_incidents where source = 'cron' and key = 'ops35-test-job' and resolved_at is null;
-- Misma pasada otra vez: la marca de agua no recuenta.
select 'c2=' || (public.ops_collect_incidents() ->> 'crons_failed');
${runs(3, 5, "failed", "now() - interval '3 minutes'")}
select 'c3=' || (public.ops_collect_incidents() ->> 'crons_failed');
select 'i3=' || count || '|' || severity
  from public.ops_incidents where source = 'cron' and key = 'ops35-test-job' and resolved_at is null;
select 'rows=' || count(*) from public.ops_incidents where source = 'cron' and key = 'ops35-test-job';
${runs(6, 6, "succeeded", "now() - interval '90 seconds'", "1 row")}
select 'c4=' || (public.ops_collect_incidents() ->> 'resolved');
select 'open=' || count(*) from public.ops_incidents where source = 'cron' and key = 'ops35-test-job' and resolved_at is null;
-- Una recurrencia después de resuelto abre un incidente nuevo.
${runs(7, 7, "failed", "now() - interval '80 seconds'")}
select public.ops_collect_incidents();
select 'rows2=' || count(*) from public.ops_incidents where source = 'cron' and key = 'ops35-test-job';
rollback;
`);
    expect(r.c1).toBe("2");
    expect(r.i1).toBe("2|high|ERROR: boom [email] dni [doc]");
    expect(r.c2).toBe("0");
    expect(r.c3).toBe("3");
    // 3 fallos en una pasada escala a critical; sigue siendo el mismo incidente.
    expect(r.i3).toBe("5|critical");
    expect(r.rows).toBe("1");
    expect(Number(r.c4)).toBeGreaterThanOrEqual(1);
    expect(r.open).toBe("0");
    expect(r.rows2).toBe("2");
  });

  it("job de cada minuto trabado, pico de webhooks y resolución", () => {
    const r = run(`${PRELUDE}
select cron.schedule('ops35-stale-job', '* * * * *', 'select 1');
insert into public.webhook_events (provider, function_name, status, error, created_at)
select 'ops35prov', 'ops35_webhook', 'error', 'timeout pepe@x.com', now() - interval '2 minutes' + g * interval '1 second'
  from generate_series(1, 3) g;
-- Dos errores sueltos de otro proveedor no son un pico.
insert into public.webhook_events (provider, function_name, status, error, created_at)
select 'ops35calm', 'ops35_webhook', 'error', 'x', now() - interval '2 minutes' from generate_series(1, 2);
select public.ops_collect_incidents();
select 'stale=' || count(*) from public.ops_incidents where source = 'cron' and key = 'stale:ops35-stale-job' and resolved_at is null;
select 'wh=' || count || '|' || severity || '|' || sample
  from public.ops_incidents where source = 'webhook' and key = 'ops35prov' and resolved_at is null;
select 'calm=' || count(*) from public.ops_incidents where source = 'webhook' and key = 'ops35calm';
-- El job vuelve a correr: se resuelve el stale.
insert into cron.job_run_details (jobid, runid, database, username, command, status, return_message, start_time, end_time)
values ((select jobid from cron.job where jobname = 'ops35-stale-job'), 900000100, 'postgres', 'postgres', 'select 1',
        'succeeded', '1 row', now() - interval '2 minutes', now() - interval '2 minutes');
select public.ops_collect_incidents();
select 'stale2=' || count(*) from public.ops_incidents where source = 'cron' and key = 'stale:ops35-stale-job' and resolved_at is null;
-- 30 min sin errores: se resuelve el de webhooks; 24 h, el del front.
update public.ops_incidents set last_seen = now() - interval '31 minutes' where source = 'webhook' and key = 'ops35prov';
select public.ops_incident_upsert('client_error', 'ops35-front', 'medium', 'TypeError', null, 5, now() - interval '25 hours');
select public.ops_incident_upsert('client_error', 'ops35-front-reciente', 'medium', 'TypeError', null, 5);
select public.ops_collect_incidents();
select 'wh2=' || count(*) from public.ops_incidents where source = 'webhook' and key = 'ops35prov' and resolved_at is null;
select 'front=' || count(*) filter (where key = 'ops35-front' and resolved_at is not null)
       || '|' || count(*) filter (where key = 'ops35-front-reciente' and resolved_at is null)
  from public.ops_incidents where source = 'client_error';
rollback;
`);
    expect(r.stale).toBe("1");
    expect(r.wh).toBe("3|high|ops35_webhook: timeout [email]");
    expect(r.calm).toBe("0");
    expect(r.stale2).toBe("0");
    expect(r.wh2).toBe("0");
    expect(r.front).toBe("1|1");
  });

  it("upsert: dedupe, la severidad sólo sube y al subir se borra el reconocimiento; valida parámetros", () => {
    const r = run(`
begin;
select public.ops_incident_upsert('edge', 'ops35-up', 'high', 'a', null, 2);
update public.ops_incidents set acknowledged_at = now() where source = 'edge' and key = 'ops35-up';
select public.ops_incident_upsert('edge', 'ops35-up', 'low', null, null, 1);
select 'u1=' || count || '|' || severity || '|' || (acknowledged_at is not null) || '|' || sample
  from public.ops_incidents where source = 'edge' and key = 'ops35-up';
select public.ops_incident_upsert('edge', 'ops35-up', 'critical', 'b 20-30123456-7', null, 0);
select 'u2=' || count || '|' || severity || '|' || (acknowledged_at is not null) || '|' || sample
  from public.ops_incidents where source = 'edge' and key = 'ops35-up';
do $t$
begin
  begin
    perform public.ops_incident_upsert('nope', 'k', 'high');
  exception when sqlstate '22023' then perform set_config('ops35.src', 'ok', true);
  end;
  begin
    perform public.ops_incident_upsert('edge', '  ', 'high');
  exception when sqlstate '22023' then perform set_config('ops35.key', 'ok', true);
  end;
  begin
    perform public.ops_incident_upsert('edge', 'k', 'urgente');
  exception when sqlstate '22023' then perform set_config('ops35.sev', 'ok', true);
  end;
end;
$t$;
select 'src=' || coalesce(current_setting('ops35.src', true), 'no');
select 'key=' || coalesce(current_setting('ops35.key', true), 'no');
select 'sev=' || coalesce(current_setting('ops35.sev', true), 'no');
rollback;
`);
    expect(r.u1).toBe("3|high|true|a");
    expect(r.u2).toBe("3|critical|false|b [cuit]");
    expect(r.src).toBe("ok");
    expect(r.key).toBe("ok");
    expect(r.sev).toBe("ok");
  });

  it("permisos y job programado cada 5 minutos", () => {
    const r = run(`
select 'anon=' || has_function_privilege('anon', 'public.ops_collect_incidents()', 'EXECUTE');
select 'auth=' || has_function_privilege('authenticated', 'public.ops_incident_upsert(text, text, text, text, uuid, integer, timestamptz)', 'EXECUTE');
select 'svc=' || has_function_privilege('service_role', 'public.ops_incident_upsert(text, text, text, text, uuid, integer, timestamptz)', 'EXECUTE');
select 'ins=' || has_table_privilege('authenticated', 'public.ops_incidents', 'INSERT');
select 'state=' || has_table_privilege('authenticated', 'public.ops_collector_state', 'SELECT');
select 'jobs=' || count(*) from cron.job where jobname = 'ops-collector';
select 'schedule=' || schedule from cron.job where jobname = 'ops-collector';
select 'command=' || command from cron.job where jobname = 'ops-collector';
`);
    expect(r.anon).toBe("false");
    expect(r.auth).toBe("false");
    expect(r.svc).toBe("true");
    expect(r.ins).toBe("false");
    expect(r.state).toBe("false");
    expect(r.jobs).toBe("1");
    expect(r.schedule).toBe("1-56/5 * * * *");
    expect(r.command).toBe("select public.ops_collect_incidents()");
  });
});

// ---------------------------------------------------------------------------
// RLS
// ---------------------------------------------------------------------------
const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const rlsEnabled = Boolean(URL_ && ANON && SERVICE);
const STAMP = `ops35-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

describe.skipIf(!rlsEnabled)("OPS-35 · RLS de ops_incidents", () => {
  const ctx = {} as {
    admin: SupabaseClient;
    tenant: string;
    userIds: string[];
    owner: SupabaseClient;
    staffPanel: SupabaseClient;
    staffNoScope: SupabaseClient;
  };

  async function makeUser(email: string, appMeta: Record<string, unknown>, tenantId?: string) {
    const { data, error } = await ctx.admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true, app_metadata: appMeta });
    if (error) throw error;
    const id = data.user!.id;
    await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
    const level = appMeta.internal_level as string | undefined;
    if (level) await ctx.admin.from("users").update({ internal_level: level }).eq("id", id);
    if (tenantId) await ctx.admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role: "owner", status: "active" });
    ctx.userIds.push(id);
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
    const { data, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `Ops ${STAMP}`, slug: STAMP, status: "active", industry: "kiosco" })
      .select("id")
      .single();
    if (error) throw error;
    ctx.tenant = (data as { id: string }).id;
    await makeUser(`owner-${STAMP}@test.local`, { current_tenant_id: ctx.tenant }, ctx.tenant);
    await makeUser(`staff-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    ctx.owner = await signIn(`owner-${STAMP}@test.local`, false);
    ctx.staffPanel = await signIn(`staff-${STAMP}@test.local`, true);
    ctx.staffNoScope = await signIn(`staff-${STAMP}@test.local`, false);
    // Un incidente del propio negocio del dueño: igual no lo ve (es de plataforma).
    const { error: upErr } = await ctx.admin.rpc("ops_incident_upsert" as never, {
      p_source: "webhook",
      p_key: STAMP,
      p_severity: "high",
      p_sample: "fallo",
      p_tenant: ctx.tenant,
    } as never);
    if (upErr) throw upErr;
    // Un evento sin negocio no borra el tenant_id del incidente.
    const { error: upErr2 } = await ctx.admin.rpc("ops_incident_upsert" as never, {
      p_source: "webhook",
      p_key: STAMP,
      p_severity: "high",
    } as never);
    if (upErr2) throw upErr2;
  });

  afterAll(async () => {
    if (!ctx.admin) return;
    await ctx.admin.from("ops_incidents").delete().eq("key", STAMP);
    for (const id of ctx.userIds) await ctx.admin.auth.admin.deleteUser(id);
    if (ctx.tenant) await ctx.admin.from("tenants").delete().eq("id", ctx.tenant);
  });

  it("anon y el dueño del negocio no ven nada", async () => {
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    expect((await anon.from("ops_incidents").select("id").eq("key", STAMP)).data ?? []).toEqual([]);
    const { data, error } = await ctx.owner.from("ops_incidents").select("id").eq("key", STAMP);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("el staff sólo lo ve desde el panel interno (internal_scope)", async () => {
    expect((await ctx.staffNoScope.from("ops_incidents").select("id").eq("key", STAMP)).data).toEqual([]);
    const { data, error } = await ctx.staffPanel.from("ops_incidents").select("source, key, severity, count, tenant_id").eq("key", STAMP);
    expect(error).toBeNull();
    expect(data).toEqual([{ source: "webhook", key: STAMP, severity: "high", count: 2, tenant_id: ctx.tenant }]);
  });

  it("nadie fuera de service_role escribe ni llama al upsert o al recolector", async () => {
    const ins = await ctx.staffPanel.from("ops_incidents").insert({ source: "edge", key: `${STAMP}-x`, severity: "low" } as never);
    expect(ins.error).not.toBeNull();
    const upd = await ctx.staffPanel.from("ops_incidents").update({ acknowledged_at: new Date().toISOString() } as never).eq("key", STAMP).select("id");
    expect(upd.data ?? []).toEqual([]);
    for (const c of [ctx.owner, ctx.staffPanel]) {
      const up = await c.rpc("ops_incident_upsert" as never, { p_source: "edge", p_key: "x", p_severity: "low" } as never);
      expect(up.error).not.toBeNull();
      const col = await c.rpc("ops_collect_incidents" as never);
      expect(col.error).not.toBeNull();
    }
  });

  it("los guardarraíles de RLS siguen en cero", async () => {
    for (const fn of ["rls_internal_scope_leaks", "rls_bare_current_tenant_policies", "rls_policies_without_initplan"]) {
      const { data, error } = await ctx.admin.rpc(fn as never);
      expect(error, fn).toBeNull();
      expect(data, fn).toEqual([]);
    }
  });
});
