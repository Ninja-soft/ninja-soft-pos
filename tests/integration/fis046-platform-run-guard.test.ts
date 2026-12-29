// @vitest-environment node
// =============================================================================
// FIS-046 (ADR-235): guardia de corridas de los crons de plataforma.
//
// ops_platform_run_signals() detecta un cron de plataforma activo sin corrida
// grabada en su ventana (norun:<job>) o con la última corrida degradada, con
// error o colgada (badrun:<job>); ops_collect_incidents() lo vuelve incidente
// y lo resuelve solo.
//
// psql contra DB_URL (lo exporta `supabase status -o env` en el job `rls`).
// Todo dentro de transacciones que terminan en ROLLBACK. Sin las variables se
// saltea. NUNCA apuntar DB_URL a producción.
// =============================================================================
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";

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

// Los jobs reales (cron.schedule con el mismo nombre los crea o los pisa; el
// ROLLBACK deja todo como estaba). El lock del recolector evita que el job
// ops-collector de CI corra en el medio.
const PRELUDE = `
begin;
select pg_advisory_xact_lock(hashtext('ops35_ops_collector'));
select cron.schedule('platform-mp-reconcile', '0 7 * * *', 'select 1');
select cron.schedule('platform-fx-sync', '0 13-18 * * 1-5', 'select 1');
`;

// T: miércoles 2030-01-09 15:00 UTC (en el futuro: ninguna fila real lo pisa;
// fijo porque la ventana de fx depende del día de la semana).
const T = "'2030-01-09 15:00+00'::timestamptz";
/** Señales a un instante dado (por defecto, T). */
const sig = (label: string, at = T) => `
select '${label}=' || coalesce(string_agg(key || ':' || severity, ',' order by key), '')
  from public.ops_platform_run_signals(${at});
`;
const recon = (source: string, status: string, at: string, msg = "null") => `
insert into public.platform_mp_recon_runs (source, status, window_from, window_to, message, started_at)
values ('${source}', '${status}', ${at} - interval '72 hours', ${at}, ${msg}, ${at});
`;

describe("FIS-046 · entorno", () => {
  it("en CI corre contra la base local (no se saltea en silencio)", () => {
    if (process.env.CI && process.env.SUPABASE_TEST_URL)
      expect(sqlEnabled, `DB_URL=${DB_URL ? "sí" : "no"} local=${isLocal} psql=${hasPsql}`).toBe(true);
  });
});

describe.skipIf(!sqlEnabled)("FIS-046 · detección de corridas faltantes o degradadas", () => {
  it("norun cuando no hay corrida de cron en la ventana; badrun ante degradada, error o colgada", () => {
    const r = run(`${PRELUDE}
${sig("s0")}
-- Corrida ok hace 1 h: el reconcile queda sano; fx sigue sin corridas.
${recon("cron", "ok", `${T} - interval '1 hour'`)}
${sig("s1")}
-- Credencial de MP vencida: degradada con aviso, nunca en silencio.
${recon("cron", "degraded", `${T} - interval '30 minutes'`, "'El access token de Mercado Pago no es válido o venció.'")}
${sig("s2")}
-- Una corrida manual posterior no tapa la del cron.
${recon("manual", "ok", `${T} - interval '10 minutes'`)}
${sig("s3")}
-- Corrida en curso: recién arrancada no es señal; a las 2 h está colgada.
${recon("cron", "running", `${T} - interval '5 minutes'`)}
${sig("s4")}
${sig("s5", `${T} + interval '2 hours'`)}
-- 27 h sin corridas nuevas: norun (supera la ventana de 26 h).
${sig("s6", `${T} + interval '27 hours'`)}
-- fx: corrida con error = badrun; un día hábil sin corridas = norun.
insert into public.platform_fx_runs (origin, status, message, created_at)
values ('cron', 'error', 'dolarapi 503', ${T} - interval '1 hour');
${sig("s7")}
${sig("s8", `${T} + interval '20 hours'`)}
${sig("s9", `${T} + interval '27 hours'`)}
-- Desde la corrida de un viernes la ventana es de 74 h (fin de semana).
insert into public.platform_fx_runs (origin, status, created_at)
values ('cron', 'ok', '2030-01-11 18:00+00');
${sig("s10", "'2030-01-14 13:00+00'")}
${sig("s11", "'2030-01-14 21:00+00'")}
-- Job pausado a propósito: sin señal.
select cron.alter_job((select jobid from cron.job where jobname = 'platform-fx-sync'), active := false);
${sig("s12", "'2030-01-14 21:00+00'")}
rollback;`);
    expect(r.s0).toBe("norun:platform-fx-sync:high,norun:platform-mp-reconcile:high");
    expect(r.s1).toBe("norun:platform-fx-sync:high");
    expect(r.s2).toBe("badrun:platform-mp-reconcile:medium,norun:platform-fx-sync:high");
    expect(r.s3).toBe("badrun:platform-mp-reconcile:medium,norun:platform-fx-sync:high");
    expect(r.s4).toBe("norun:platform-fx-sync:high");
    expect(r.s5).toBe("badrun:platform-mp-reconcile:medium,norun:platform-fx-sync:high");
    expect(r.s6).toBe("norun:platform-fx-sync:high,norun:platform-mp-reconcile:high");
    expect(r.s7).toBe("badrun:platform-fx-sync:medium");
    expect(r.s8).toBe("badrun:platform-fx-sync:medium,badrun:platform-mp-reconcile:medium");
    expect(r.s9).toBe("norun:platform-fx-sync:high,norun:platform-mp-reconcile:high");
    expect(r.s10).toBe("norun:platform-mp-reconcile:high");
    expect(r.s11).toBe("norun:platform-fx-sync:high,norun:platform-mp-reconcile:high");
    expect(r.s12).toBe("norun:platform-mp-reconcile:high");
  });

  it("el recolector abre el incidente, no lo duplica y lo resuelve con una corrida sana", () => {
    const r = run(`${PRELUDE}
select cron.alter_job((select jobid from cron.job where jobname = 'platform-fx-sync'), active := false);
${recon("cron", "degraded", "now() - interval '1 minute'", "'El access token de Mercado Pago no es válido o venció. ana@x.com'")}
select 'p1=' || (public.ops_collect_incidents() ->> 'platform_runs');
select public.ops_collect_incidents();
select 'open=' || count(*) || '|' || max(count) || '|' || max(severity) || '|' || (max(sample) like '%[email]%')
  from public.ops_incidents where source = 'cron' and key = 'badrun:platform-mp-reconcile' and resolved_at is null;
${recon("cron", "ok", "now()")}
select 'p2=' || (public.ops_collect_incidents() ->> 'platform_runs');
select 'after=' || count(*) filter (where resolved_at is null) || '|' || count(*) filter (where resolved_at is not null)
  from public.ops_incidents where source = 'cron' and key = 'badrun:platform-mp-reconcile';
rollback;`);
    expect(r.p1).toBe("1");
    expect(r.open).toBe("1|1|medium|true");
    expect(r.p2).toBe("0");
    expect(r.after).toBe("0|1");
  });

  it("permisos: sólo service_role ejecuta la detección", () => {
    const r = run(`
select 'anon=' || has_function_privilege('anon', 'public.ops_platform_run_signals(timestamptz)', 'EXECUTE');
select 'auth=' || has_function_privilege('authenticated', 'public.ops_platform_run_signals(timestamptz)', 'EXECUTE');
select 'svc=' || has_function_privilege('service_role', 'public.ops_platform_run_signals(timestamptz)', 'EXECUTE');`);
    expect(r).toMatchObject({ anon: "false", auth: "false", svc: "true" });
  });
});
