#!/usr/bin/env node
// =============================================================================
// scripts/db/unschedule-prod-crons.mjs (OPS-58, ADR-208)
//
// Después de `supabase start` / `supabase db reset`, una base NUEVA (CI o dev
// local) trae los jobs pg_cron de las migraciones, y varias tienen la URL de
// PRODUCCIÓN fija (https://<ref-prod>.supabase.co/functions/v1/...). Con el
// token internal_cron aleatorio de esa base, cada minuto le pegaban a las Edge
// de prod con un X-Cron-Secret inválido (403 de ruido en los logs de prod, y
// llamadas reales si el stack quedaba levantado).
//
// Este script, SÓLO contra el contenedor Docker local del proyecto
// (supabase_db_<project_id>, nunca una URL remota):
//   1. desprograma los jobs pg_cron que hacen net.http_post o nombran el host
//      de prod (los jobs SQL puros quedan: no salen de la base),
//   2. vacía la cola de pg_net (net.http_request_queue) por si ya encolaron,
//   3. verifica que no quede ningún job apuntando a prod (si queda, exit 1).
// Tolera que pg_cron / pg_net no estén instalados.
//
// Uso: node scripts/db/unschedule-prod-crons.mjs   (encadenado en db:start/db:reset y en CI)
// =============================================================================
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const PROD_HOST = "hrkditzrsavehnhngakb.supabase.co";

export const SQL = `
\\set ON_ERROR_STOP 1
do $ops58$
declare
  n_jobs int := 0;
  n_queue int := 0;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    select count(*) into n_jobs from cron.job
     where command ilike '%net.http_post%' or command ilike '%${PROD_HOST}%';
    perform cron.unschedule(jobid) from cron.job
     where command ilike '%net.http_post%' or command ilike '%${PROD_HOST}%';
  end if;
  if exists (select 1 from pg_extension where extname = 'pg_net') then
    delete from net.http_request_queue;
    get diagnostics n_queue = row_count;
  end if;
  raise notice 'ops58: % jobs pg_cron desprogramados, % requests pg_net descartados', n_jobs, n_queue;
end
$ops58$;
select 'ops58_remaining_prod_jobs=' || case
  when exists (select 1 from pg_extension where extname = 'pg_cron')
  then (select count(*) from cron.job where command ilike '%${PROD_HOST}%')::text
  else '0' end;
`;

function projectId() {
  const toml = fs.readFileSync(path.join(ROOT, "supabase", "config.toml"), "utf8");
  const m = toml.match(/^\s*project_id\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error("project_id no encontrado en supabase/config.toml");
  return m[1];
}

function main() {
  const container = `supabase_db_${projectId()}`;
  const r = spawnSync("docker", ["exec", "-i", container, "psql", "-U", "postgres", "-d", "postgres", "-At", "-f", "-"], {
    input: SQL,
    encoding: "utf8",
  });
  if (r.error) {
    console.error(`[ops58] no se pudo ejecutar docker: ${r.error.message}`);
    process.exit(1);
  }
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    console.error(`[ops58] psql terminó con código ${r.status} (¿está levantado ${container}?)`);
    process.exit(r.status ?? 1);
  }
  const out = r.stdout.trim();
  console.log(out);
  const m = out.match(/ops58_remaining_prod_jobs=(\d+)/);
  if (!m || m[1] !== "0") {
    console.error("[ops58] quedan jobs pg_cron apuntando a producción");
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
