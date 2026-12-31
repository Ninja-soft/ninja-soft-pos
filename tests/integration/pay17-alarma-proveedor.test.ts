// @vitest-environment node
// =============================================================================
// PAY-17 (ADR-293) · alarma de proveedor de cobro caído
// (migración 20270211160000_pay17_alarma_proveedor).
//
// Dos partes:
//   · psql contra DB_URL (lo exporta `supabase status -o env` en el job `rls`):
//     payment_provider_alerts_collect() abre UNA alarma y UN aviso con 5
//     errores (dedupe), ignora 401/403 y los webhooks sin negocio, abre el
//     incidente global sólo con 2+ negocios, abre por provider_down (intentos
//     'gateway') y se resuelve sola (recuperado / silencio). Todo dentro de
//     transacciones que terminan en ROLLBACK.
//   · supabase-js con las variables de tests/integration/rls.test.ts: la
//     alarma la ve sólo el dueño / encargado de su negocio; el cajero, otro
//     negocio y anon no; nadie del Data API ejecuta el recolector.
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

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const rlsEnabled = Boolean(URL_ && ANON && SERVICE);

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

const T1 = "5e017017-0000-4000-8000-000000000001";
const T2 = "5e017017-0000-4000-8000-000000000002";
const PROV = "pay17prov";

// Toma el lock del recolector (el job real sale con 'locked' mientras dura la
// transacción) y crea dos negocios de prueba.
const PRELUDE = `
begin;
select pg_advisory_xact_lock(hashtext('pay17_provider_alerts'));
insert into tenants (id, name, slug, status, industry) values
  ('${T1}', 'PAY17 Kiosco 1', 'pay17-test-1', 'active', 'kiosco'),
  ('${T2}', 'PAY17 Kiosco 2', 'pay17-test-2', 'active', 'kiosco');
`;

/** n eventos de webhook de un negocio, desde `start` (expresión SQL), uno por segundo. */
const events = (tenant: string | null, n: number, start: string, status = "error", http = 500, provider = PROV) => `
insert into public.webhook_events (tenant_id, provider, function_name, status, http_status, error, created_at)
select ${tenant ? `'${tenant}'` : "null"}, '${provider}', '${provider}_webhook', '${status}', ${http},
       'timeout ana@x.com', ${start} + g * interval '1 second'
  from generate_series(1, ${n}) g;
`;

const alerts = (tenant: string, provider = PROV) =>
  `(select count(*) from public.payment_provider_alerts where tenant_id = '${tenant}' and provider = '${provider}')`;
const openAlerts = (tenant: string, provider = PROV) =>
  `(select count(*) from public.payment_provider_alerts where tenant_id = '${tenant}' and provider = '${provider}' and resolved_at is null)`;
const notifs = (tenant: string) =>
  `(select count(*) from public.notifications where target_tenant_id = '${tenant}' and type = 'cobros' and title like 'Problemas para cobrar%')`;
const globalOpen = (provider = PROV) =>
  `(select count(*) from public.ops_incidents where source = 'webhook' and key = 'provider_down:${provider}' and resolved_at is null)`;

describe("PAY-17 · entorno", () => {
  it("en CI corre contra la base local (no se saltea en silencio)", () => {
    if (process.env.CI && process.env.SUPABASE_TEST_URL)
      expect(sqlEnabled, `DB_URL=${DB_URL ? "sí" : "no"} local=${isLocal} psql=${hasPsql}`).toBe(true);
  });
});

describe.skipIf(!sqlEnabled)("PAY-17 · recolector", () => {
  it("5 errores abren 1 alarma y 1 aviso (no 5); más errores no duplican; 401/403 y sin negocio no cuentan", () => {
    const r = run(`${PRELUDE}
-- 4 errores: todavía no.
${events(T1, 4, "now() - interval '10 minutes'")}
-- 403 (firma ajena) y webhooks sin negocio no cuentan nunca.
${events(T2, 8, "now() - interval '10 minutes'", "error", 403)}
${events(T2, 8, "now() - interval '10 minutes'", "error", 401)}
${events(null, 8, "now() - interval '10 minutes'")}
select public.payment_provider_alerts_collect();
select 'a0=' || ${alerts(T1)} || '|' || ${notifs(T1)};
-- El quinto: abre.
${events(T1, 1, "now() - interval '9 minutes'")}
select 'c1=' || (public.payment_provider_alerts_collect() ->> 'opened');
select 'a1=' || ${alerts(T1)} || '|' || ${notifs(T1)};
select 'al=' || reason || '|' || webhook_errors || '|' || last_error || '|' || (notification_id is not null)
  from public.payment_provider_alerts where tenant_id = '${T1}' and provider = '${PROV}';
select 'n1=' || target_role || '|' || severity || '|' || action_url || '|' || (expires_at > now())
  from public.notifications where target_tenant_id = '${T1}' and type = 'cobros' and title like 'Problemas para cobrar%';
-- Siguen los errores: la misma alarma, sin aviso nuevo.
${events(T1, 3, "now() - interval '8 minutes'")}
select 'c2=' || (public.payment_provider_alerts_collect() ->> 'opened');
select 'a2=' || ${alerts(T1)} || '|' || ${notifs(T1)} || '|'
       || (select webhook_errors from public.payment_provider_alerts where tenant_id = '${T1}' and provider = '${PROV}');
select 'b=' || ${alerts(T2)} || '|' || ${notifs(T2)};
-- Un solo negocio: sin incidente global.
select 'g=' || ${globalOpen()};
rollback;
`);
    expect(r.a0).toBe("0|0");
    expect(r.c1).toBe("1");
    expect(r.a1).toBe("1|1");
    expect(r.al).toBe(`webhook_errors|5|${PROV}_webhook: timeout [email]|true`);
    expect(r.n1).toBe("owner|warning|/configuracion?seccion=pagos|true");
    expect(r.c2).toBe("0");
    expect(r.a2).toBe("1|1|8");
    expect(r.b).toBe("0|0");
    expect(r.g).toBe("0");
  });

  it("2 negocios abren el incidente global; la recuperación cierra la alarma, vence el aviso y cierra el global", () => {
    const r = run(`${PRELUDE}
${events(T1, 5, "now() - interval '20 minutes'")}
${events(T2, 5, "now() - interval '3 minutes'")}
select public.payment_provider_alerts_collect();
select 'open=' || ${openAlerts(T1)} || '|' || ${openAlerts(T2)};
select 'g1=' || count || '|' || severity || '|' || (tenant_id is null)
  from public.ops_incidents where source = 'webhook' and key = 'provider_down:${PROV}' and resolved_at is null;
-- Otra pasada: el mismo incidente, sin sumar negocios.
select public.payment_provider_alerts_collect();
select 'g2=' || count(*) || '|' || max(count)
  from public.ops_incidents where source = 'webhook' and key = 'provider_down:${PROV}';
-- T1 se recupera: un aviso ok después del último error (hace 20 min).
${events(T1, 1, "now() - interval '2 minutes'", "ok", 200)}
-- T2 tiene un ok pero el último error es de hace 3 min: sigue abierta.
${events(T2, 1, "now() - interval '1 minute'", "ok", 200)}
select 'c=' || (public.payment_provider_alerts_collect() ->> 'resolved');
select 'r1=' || resolution from public.payment_provider_alerts where tenant_id = '${T1}' and provider = '${PROV}';
select 'n1=' || (n.expires_at <= now())
  from public.payment_provider_alerts a join public.notifications n on n.id = a.notification_id
 where a.tenant_id = '${T1}' and a.provider = '${PROV}';
select 'open2=' || ${openAlerts(T1)} || '|' || ${openAlerts(T2)};
select 'g3=' || ${globalOpen()};
-- Los errores viejos de T1 (anteriores a la resolución) no la reabren.
select public.payment_provider_alerts_collect();
select 'again=' || ${alerts(T1)} || '|' || ${notifs(T1)};
rollback;
`);
    expect(r.open).toBe("1|1");
    expect(r.g1).toBe("2|high|true");
    expect(r.g2).toBe("1|2");
    expect(Number(r.c)).toBeGreaterThanOrEqual(1);
    expect(r.r1).toBe("recovered");
    expect(r.n1).toBe("true");
    expect(r.open2).toBe("0|1");
    expect(r.g3).toBe("0");
    expect(r.again).toBe("1|1");
  });

  it("3 intentos con el procesador caído (gateway) abren la alarma; 2 no; 30 min sin errores la resuelven", () => {
    const r = run(`${PRELUDE}
insert into public.mp_payment_intents (id, tenant_id, provider_key, amount, status) values
  ('5e017017-0000-4000-8000-0000000000a1', '${T1}', 'payway', 100, 'pending'),
  ('5e017017-0000-4000-8000-0000000000a2', '${T2}', 'payway', 100, 'pending');
insert into public.card_payment_attempts (tenant_id, intent_id, provider, outcome, created_at, finished_at)
select '${T1}', '5e017017-0000-4000-8000-0000000000a1', 'payway', 'gateway',
       now() - interval '5 minutes' + g * interval '1 second', now() - interval '5 minutes' + g * interval '1 second'
  from generate_series(1, 3) g;
insert into public.card_payment_attempts (tenant_id, intent_id, provider, outcome, created_at, finished_at)
select '${T2}', '5e017017-0000-4000-8000-0000000000a2', 'payway', 'gateway', now() - interval '5 minutes', now() - interval '5 minutes'
  from generate_series(1, 2) g;
-- Un rechazo del emisor no es el proveedor caído.
insert into public.card_payment_attempts (tenant_id, intent_id, provider, outcome)
select '${T2}', '5e017017-0000-4000-8000-0000000000a2', 'payway', 'rejected' from generate_series(1, 5);
select public.payment_provider_alerts_collect();
select 'gw=' || ${alerts(T1, "payway")} || '|' || ${alerts(T2, "payway")} || '|'
       || (select reason || ':' || gateway_failures from public.payment_provider_alerts
            where tenant_id = '${T1}' and provider = 'payway');
-- Silencio: una alarma abierta cuyo último error es de hace 31 min.
insert into public.payment_provider_alerts (tenant_id, provider, reason, webhook_errors, first_seen, last_seen)
values ('${T2}', 'pay17quiet', 'webhook_errors', 5, now() - interval '40 minutes', now() - interval '31 minutes');
select public.payment_provider_alerts_collect();
select 'q=' || resolution from public.payment_provider_alerts where tenant_id = '${T2}' and provider = 'pay17quiet';
rollback;
`);
    expect(r.gw).toBe("1|0|gateway_failures:3");
    expect(r.q).toBe("quiet");
  });

  it("permisos, grants y job SQL puro cada 5 minutos", () => {
    const r = run(`
select 'anon=' || has_function_privilege('anon', 'public.payment_provider_alerts_collect()', 'EXECUTE');
select 'auth=' || has_function_privilege('authenticated', 'public.payment_provider_alerts_collect()', 'EXECUTE');
select 'svc=' || has_function_privilege('service_role', 'public.payment_provider_alerts_collect()', 'EXECUTE');
select 'ins=' || has_table_privilege('authenticated', 'public.payment_provider_alerts', 'INSERT');
select 'sel=' || has_table_privilege('authenticated', 'public.payment_provider_alerts', 'SELECT');
select 'anonsel=' || has_table_privilege('anon', 'public.payment_provider_alerts', 'SELECT');
select 'job=' || schedule || '|' || (command not like '%http%')
  from cron.job where jobname = 'payment-provider-alerts';
select 'leaks=' || count(*) from public.rls_internal_scope_leaks() where tablename = 'payment_provider_alerts';
`);
    expect(r.anon).toBe("false");
    expect(r.auth).toBe("false");
    expect(r.svc).toBe("true");
    expect(r.ins).toBe("false");
    expect(r.sel).toBe("true");
    expect(r.anonsel).toBe("false");
    expect(r.job).toBe("3-58/5 * * * *|true");
    expect(r.leaks).toBe("0");
  });
});

// -----------------------------------------------------------------------------
// RLS: la alarma la ve sólo el negocio (dueño / encargado).
// -----------------------------------------------------------------------------
const STAMP = `pay17-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

const ctx = {} as {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  owner: SupabaseClient;
  cashier: SupabaseClient;
  ownerB: SupabaseClient;
  userIds: string[];
};

async function makeUser(email: string, tenantId: string, role: string) {
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  ctx.userIds.push(id);
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await ctx.admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return client;
}

type AlertRow = { tenant_id: string; provider: string };
const listAs = async (c: SupabaseClient) => {
  const { data, error } = await c.from("payment_provider_alerts" as never).select("tenant_id, provider");
  return { rows: (data ?? []) as unknown as AlertRow[], error };
};

describe.skipIf(!rlsEnabled)("PAY-17 · RLS de payment_provider_alerts", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const { data: tenants, error } = await ctx.admin
      .from("tenants")
      .insert([
        { name: `PAY17 A ${STAMP}`, slug: `${STAMP}-a`, status: "active" },
        { name: `PAY17 B ${STAMP}`, slug: `${STAMP}-b`, status: "active" },
      ])
      .select("id");
    if (error || !tenants) throw error ?? new Error("tenants");
    ctx.tenantA = (tenants[0] as { id: string }).id;
    ctx.tenantB = (tenants[1] as { id: string }).id;
    ctx.owner = await makeUser(`owner-a-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.cashier = await makeUser(`cajero-a-${STAMP}@test.local`, ctx.tenantA, "cashier");
    ctx.ownerB = await makeUser(`owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");
    const { error: aErr } = await ctx.admin.from("payment_provider_alerts" as never).insert([
      // Mismas columnas en las dos filas: en un insert múltiple PostgREST manda
      // null en las que faltan (no el default).
      { tenant_id: ctx.tenantA, provider: "getnet", reason: "webhook_errors", webhook_errors: 5, gateway_failures: 0 },
      { tenant_id: ctx.tenantB, provider: "payway", reason: "gateway_failures", webhook_errors: 0, gateway_failures: 3 },
    ] as never);
    if (aErr) throw aErr;
  });

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      await admin.from("payment_provider_alerts" as never).delete().eq("tenant_id", t);
      await admin.from("tenant_users").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds ?? []) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  });

  it("el dueño ve sólo la alarma de su negocio", async () => {
    const a = await listAs(ctx.owner);
    expect(a.error).toBeNull();
    expect(a.rows.map((r) => [r.tenant_id, r.provider])).toEqual([[ctx.tenantA, "getnet"]]);
    const b = await listAs(ctx.ownerB);
    expect(b.error).toBeNull();
    expect(b.rows.map((r) => [r.tenant_id, r.provider])).toEqual([[ctx.tenantB, "payway"]]);
  });

  it("el cajero y anon no ven alarmas", async () => {
    const c = await listAs(ctx.cashier);
    expect(c.rows).toEqual([]);
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const n = await listAs(anon);
    expect(n.rows).toEqual([]);
  });

  it("nadie del Data API escribe alarmas ni corre el recolector", async () => {
    const ins = await ctx.owner
      .from("payment_provider_alerts" as never)
      .insert({ tenant_id: ctx.tenantA, provider: "x", reason: "webhook_errors" } as never);
    expect(ins.error).not.toBeNull();
    const rpc = await ctx.owner.rpc("payment_provider_alerts_collect" as never);
    expect(rpc.error).not.toBeNull();
  });
});
