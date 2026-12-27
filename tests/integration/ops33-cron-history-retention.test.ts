// @vitest-environment node
// =============================================================================
// Retención de cron.job_run_details (OPS-33, ADR-228).
//
// Corre con psql contra DB_URL (lo exporta `supabase status -o env` en el job
// `rls`). Sin DB_URL local o sin psql, se salta. NUNCA apuntar DB_URL a
// producción: el caso de purga vacía cron.job_run_details dentro de una
// transacción que termina en ROLLBACK.
// =============================================================================
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";

const DB_URL = process.env.DB_URL;
const isLocal = (() => {
  try {
    return ["127.0.0.1", "localhost", "host.docker.internal"].includes(
      new URL(DB_URL ?? "").hostname,
    );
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
const enabled = Boolean(DB_URL && isLocal && hasPsql);

/** Corre SQL y devuelve las líneas `clave=valor` como objeto. */
function run(sql: string): Record<string, string> {
  const out = execFileSync(
    "psql",
    [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"],
    {
      encoding: "utf8",
      input: sql,
    },
  );
  const res: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const m = line.trim().match(/^([a-z0-9_]+)=(.*)$/);
    if (m) res[m[1]!] = m[2]!;
  }
  return res;
}

describe("OPS-33 · entorno", () => {
  it("en CI corre contra la base local (no se saltea en silencio)", () => {
    // Sólo en el job `rls` (exporta SUPABASE_TEST_URL); `quality` no levanta la base.
    if (process.env.CI && process.env.SUPABASE_TEST_URL)
      expect(
        enabled,
        `DB_URL=${DB_URL ? "sí" : "no"} local=${isLocal} psql=${hasPsql}`,
      ).toBe(true);
  });
});

describe.skipIf(!enabled)("OPS-33 · retención de cron.job_run_details", () => {
  it("borra por lotes sólo las corridas anteriores a la retención y conserva las recientes", () => {
    // 12 corridas viejas (20 días; la 11 sin start_time, como una que nunca
    // arrancó) y 5 recientes (1 día), con runid creciente como en la realidad.
    // El LOCK frena al worker de pg_cron mientras dura la transacción para que
    // no meta corridas reales en el medio.
    const r = run(`
begin;
-- Espera a que suelte el lock una corrida real del job (05-08 UTC) y lo toma.
select pg_advisory_xact_lock(hashtext('ops33_cron_history_purge'));
lock table cron.job_run_details in exclusive mode;
delete from cron.job_run_details;
insert into cron.job_run_details (jobid, runid, database, username, command, status, return_message, start_time, end_time)
select 0, 900000000 + g, 'postgres', 'postgres', 'select 1', 'succeeded', 'ops33-test',
       case when g = 11 then null
            when g <= 12 then now() - interval '20 days' + g * interval '1 minute'
            else now() - interval '1 day' + g * interval '1 minute' end,
       case when g = 11 then null
            when g <= 12 then now() - interval '20 days' + g * interval '1 minute'
            else now() - interval '1 day' + g * interval '1 minute' end
  from generate_series(1, 17) g;
select 'b1=' || public.cron_history_purge(interval '14 days', 5);
select 'b2=' || public.cron_history_purge(interval '14 days', 5);
select 'b3=' || public.cron_history_purge(interval '14 days', 5);
select 'b4=' || public.cron_history_purge(interval '14 days', 5);
select 'left=' || count(*) from cron.job_run_details;
select 'left_old=' || count(*) from cron.job_run_details where start_time is null or start_time < now() - interval '14 days';
select 'min_left=' || (min(runid) - 900000000) from cron.job_run_details;
rollback;
`);
    expect(r.b1).toBe("5");
    expect(r.b2).toBe("5");
    // Ventana 11..15: la mayor vieja es la 12 -> borra 11 (sin start_time) y 12.
    expect(r.b3).toBe("2");
    // La más vieja ya está dentro de la retención: no hace nada.
    expect(r.b4).toBe("0");
    expect(r.left).toBe("5");
    expect(r.left_old).toBe("0");
    expect(r.min_left).toBe("13");
  });

  it("una ventana entera sin start_time no traba la purga", () => {
    const r = run(`
begin;
select pg_advisory_xact_lock(hashtext('ops33_cron_history_purge'));
lock table cron.job_run_details in exclusive mode;
delete from cron.job_run_details;
insert into cron.job_run_details (jobid, runid, database, username, command, status, return_message, start_time, end_time)
select 0, 900000000 + g, 'postgres', 'postgres', 'select 1', 'failed', 'ops33-test',
       case when g <= 3 then null else now() - interval '1 hour' end,
       case when g <= 3 then null else now() - interval '1 hour' end
  from generate_series(1, 6) g;
select 'n1=' || public.cron_history_purge(interval '14 days', 3);
select 'n2=' || public.cron_history_purge(interval '14 days', 3);
select 'left=' || count(*) from cron.job_run_details;
rollback;
`);
    expect(r.n1).toBe("3");
    expect(r.n2).toBe("0");
    expect(r.left).toBe("3");
  });

  it("valida los parámetros", () => {
    const r = run(`
do $t$
begin
  begin
    perform public.cron_history_purge(interval '1 hour', 5000);
    raise notice 'no';
  exception when others then
    if sqlerrm like '%p_keep%' then perform set_config('ops33.keep', 'ok', false); end if;
  end;
  begin
    perform public.cron_history_purge(interval '14 days', 0);
  exception when others then
    if sqlerrm like '%p_batch%' then perform set_config('ops33.batch', 'ok', false); end if;
  end;
end;
$t$;
select 'keep=' || coalesce(current_setting('ops33.keep', true), 'no');
select 'batch=' || coalesce(current_setting('ops33.batch', true), 'no');
`);
    expect(r.keep).toBe("ok");
    expect(r.batch).toBe("ok");
  });

  it("sólo service_role la ejecuta y el job queda programado de noche", () => {
    const r = run(`
select 'anon=' || has_function_privilege('anon', 'public.cron_history_purge(interval, integer)', 'EXECUTE');
select 'auth=' || has_function_privilege('authenticated', 'public.cron_history_purge(interval, integer)', 'EXECUTE');
select 'svc=' || has_function_privilege('service_role', 'public.cron_history_purge(interval, integer)', 'EXECUTE');
select 'jobs=' || count(*) from cron.job where jobname = 'cron-history-retention';
select 'schedule=' || schedule from cron.job where jobname = 'cron-history-retention';
select 'command=' || command from cron.job where jobname = 'cron-history-retention';
`);
    expect(r.anon).toBe("false");
    expect(r.auth).toBe("false");
    expect(r.svc).toBe("true");
    expect(r.jobs).toBe("1");
    expect(r.schedule).toBe("3-58/5 5-8 * * *");
    expect(r.command).toBe("select public.cron_history_purge()");
  });
});
