// @vitest-environment node
// =============================================================================
// Crons viejos con la URL de las Edge fija -> platform_secrets.internal_cron.url
// (OPS-61, ADR-242).
//
// Corre con psql contra DB_URL (lo exporta `supabase status -o env` en el job
// `rls`). Sin DB_URL local o sin psql, se salta. NUNCA apuntar DB_URL a
// producción: los casos programan jobs y tocan internal_cron dentro de
// transacciones que terminan en ROLLBACK. El host de los jobs de prueba es un
// ref inventado.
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
const enabled = Boolean(DB_URL && isLocal && hasPsql);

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

const FAKE = "https://abcdefghijklmnopqrst.supabase.co/functions/v1";
/** Command con la forma de los crons viejos (headers ya desde internal_cron). */
const legacyCommand = (fn: string) => `
    select net.http_post(
      url := '${FAKE}/${fn}',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'apikey', (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'X-Cron-Secret', (select secrets ->> 'token' from platform_secrets where key = 'internal_cron')
      ),
      body := jsonb_build_object('mode', 'cron'),
      timeout_milliseconds := 55000
    )
    where true;
  `;
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** internal_cron con o sin url, dentro de la transacción del caso. */
const setUrl = (url: string | null) =>
  url === null
    ? `update platform_secrets set secrets = secrets - 'url' where key = 'internal_cron';`
    : `insert into platform_secrets (key, secrets) values ('internal_cron', jsonb_build_object('url', ${q(url)}))
       on conflict (key) do update set secrets = platform_secrets.secrets || excluded.secrets;`;

/** Programa los dos jobs de prueba (uno inactivo) y saca los demás con https. */
const seedJobs = `
lock table cron.job in exclusive mode;
select cron.unschedule(jobid) from cron.job where command ilike '%https://%';
select cron.schedule('ops61-a', '0 0 1 1 *', ${q(legacyCommand("platform_mp_reconcile"))});
select cron.schedule('ops61-b', '5 4 * * 1-5', ${q(legacyCommand("platform_fx_sync"))});
select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'ops61-b'), active := false);
create temp table ops61_before on commit drop as select jobid, jobname, schedule from cron.job where jobname like 'ops61-%';
`;

/** Llama a la función y guarda el mensaje de error en ops61.err (o 'none'). */
const callCapturing = (requireUrl: boolean) => `
do $t$
begin
  perform public.cron_edge_urls_from_secret(${requireUrl});
  perform set_config('ops61.err', 'none', false);
exception when others then
  perform set_config('ops61.err', sqlerrm, false);
end;
$t$;
select 'err=' || current_setting('ops61.err', true);
`;

describe("OPS-61 · entorno", () => {
  it("en CI corre contra la base local (no se saltea en silencio)", () => {
    if (process.env.CI && process.env.SUPABASE_TEST_URL)
      expect(enabled, `DB_URL=${DB_URL ? "sí" : "no"} local=${isLocal} psql=${hasPsql}`).toBe(true);
  });
});

describe.skipIf(!enabled)("OPS-61 · crons con la URL desde platform_secrets", () => {
  it("después de las migraciones ningún cron tiene una URL https literal", () => {
    const r = run(`
select 'https_jobs=' || count(*) from cron.job where command ilike '%https://%';
select 'edge_without_secret=' || count(*) from cron.job
 where command ilike '%/functions/v1/%' and command not ilike '%internal_cron%';
`);
    expect(r.https_jobs).toBe("0");
    expect(r.edge_without_secret).toBe("0");
  });

  it("con url: reescribe sólo la URL, conserva job, horario y estado, y es idempotente", () => {
    const r = run(`
begin;
${setUrl("http://host.docker.internal:54321")}
${seedJobs}
select 'n1=' || public.cron_edge_urls_from_secret(true);
select 'n2=' || public.cron_edge_urls_from_secret(true);
select 'https_jobs=' || count(*) from cron.job where command ilike '%https://%';
select 'from_secret=' || count(*) from cron.job
 where jobname like 'ops61-%'
   and command like '%(select secrets ->> ''url'' from platform_secrets where key = ''internal_cron'') || ''/functions/v1/%';
select 'fn_a=' || (regexp_match(command, '/functions/v1/([a-z_]+)'))[1] from cron.job where jobname = 'ops61-a';
select 'same_ids=' || count(*) from cron.job j join ops61_before b using (jobid, jobname, schedule);
select 'b_active=' || active from cron.job where jobname = 'ops61-b';
select 'headers=' || count(*) from cron.job where jobname like 'ops61-%' and command like '%''X-Cron-Secret'', (select secrets ->> ''token''%';
select 'url_built=' || ((select secrets ->> 'url' from platform_secrets where key = 'internal_cron') || '/functions/v1/x');
rollback;
`);
    expect(r.n1).toBe("2");
    expect(r.n2).toBe("0");
    expect(r.https_jobs).toBe("0");
    expect(r.from_secret).toBe("2");
    expect(r.fn_a).toBe("platform_mp_reconcile");
    expect(r.same_ids).toBe("2");
    expect(r.b_active).toBe("false");
    expect(r.headers).toBe("2");
    expect(r.url_built).toBe("http://host.docker.internal:54321/functions/v1/x");
  });

  it("sin url en una base con historia: aborta con un mensaje claro y no toca nada", () => {
    const r = run(`
begin;
${setUrl(null)}
${seedJobs}
${callCapturing(true)}
select 'https_jobs=' || count(*) from cron.job where jobname like 'ops61-%' and command ilike '%https://%';
rollback;
`);
    expect(r.err).toMatch(/falta platform_secrets\.internal_cron\.url/);
    expect(r.err).toMatch(/2 jobs/);
    expect(r.https_jobs).toBe("2");
  });

  it("sin url en una base nueva: reescribe y los crons quedan sin destino", () => {
    const r = run(`
begin;
${setUrl(null)}
${seedJobs}
select 'n=' || public.cron_edge_urls_from_secret(false);
select 'https_jobs=' || count(*) from cron.job where command ilike '%https://%';
select 'url_built=' || coalesce((select secrets ->> 'url' from platform_secrets where key = 'internal_cron') || '/functions/v1/x', 'null');
rollback;
`);
    expect(r.n).toBe("2");
    expect(r.https_jobs).toBe("0");
    expect(r.url_built).toBe("null");
  });

  it("url con forma inválida: aborta siempre", () => {
    const r = run(`
begin;
${setUrl("https://abcdefghijklmnopqrst.supabase.co/")}
${seedJobs}
${callCapturing(false)}
select 'https_jobs=' || count(*) from cron.job where jobname like 'ops61-%' and command ilike '%https://%';
rollback;
`);
    expect(r.err).toMatch(/no es un origen válido/);
    expect(r.https_jobs).toBe("2");
  });

  it("un job con una URL de Supabase que no reconoce: aborta sin dejar nada a medias", () => {
    const r = run(`
begin;
${setUrl("http://host.docker.internal:54321")}
${seedJobs}
select cron.schedule('ops61-raro', '0 0 1 1 *', 'select net.http_get(url := ''https://abcdefghijklmnopqrst.supabase.co/rest/v1/x'')');
select cron.schedule('ops61-tercero', '0 0 1 1 *', 'select net.http_get(url := ''https://example.com/x'')');
${callCapturing(true)}
select 'https_jobs=' || count(*) from cron.job where jobname like 'ops61-%' and command ilike '%https://%';
rollback;
`);
    expect(r.err).toMatch(/no reconoce: ops61-raro/);
    expect(r.https_jobs).toBe("4");
  });

  it("una URL https de un tercero no se toca ni frena la migración", () => {
    const r = run(`
begin;
${setUrl("http://host.docker.internal:54321")}
${seedJobs}
select cron.schedule('ops61-tercero', '0 0 1 1 *', 'select net.http_get(url := ''https://example.com/x'')');
select 'n=' || public.cron_edge_urls_from_secret(true);
select 'tercero=' || count(*) from cron.job where jobname = 'ops61-tercero' and command like '%https://example.com/x%';
rollback;
`);
    expect(r.n).toBe("2");
    expect(r.tercero).toBe("1");
  });

  it("nadie del Data API la ejecuta", () => {
    const r = run(`
select 'anon=' || has_function_privilege('anon', 'public.cron_edge_urls_from_secret(boolean)', 'EXECUTE');
select 'auth=' || has_function_privilege('authenticated', 'public.cron_edge_urls_from_secret(boolean)', 'EXECUTE');
select 'svc=' || has_function_privilege('service_role', 'public.cron_edge_urls_from_secret(boolean)', 'EXECUTE');
`);
    expect(r.anon).toBe("false");
    expect(r.auth).toBe("false");
    expect(r.svc).toBe("false");
  });
});
