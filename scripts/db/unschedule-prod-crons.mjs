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
//
// SEC-70 (ADR-279): en CI, `--assert-egress-blocked` verifica además que la
// base NO llega a internet (scripts/db/block-container-egress.sh corrió antes
// de `supabase start`):
//   a. ningún pedido de pg_net recibió una respuesta HTTP (status_code) durante
//      el arranque: si alguno la tiene, un cron le pegó a un servidor real
//      (prod) en la ventana de las migraciones → exit 1;
//   b. un pedido canario de pg_net a https://example.com/ (nunca a prod) tiene
//      que terminar con error de conexión, sin status → si no, exit 1.
// Sin el flag (dev local) sólo avisa si encuentra respuestas HTTP.
// =============================================================================
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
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
  const toml = fs.readFileSync(
    path.join(ROOT, "supabase", "config.toml"),
    "utf8",
  );
  const m = toml.match(/^\s*project_id\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error("project_id no encontrado en supabase/config.toml");
  return m[1];
}

// SEC-70: pedidos de pg_net que recibieron una respuesta HTTP (llegaron a un
// servidor). En una base de CI con el egress cortado tiene que ser 0.
export const RESPONSES_SQL = `
select 'sec70_http_responses=' || case
  when exists (select 1 from pg_extension where extname = 'pg_net')
  then (select count(*) from net._http_response where status_code is not null)::text
  else '0' end;
-- Informativo: pedidos que salieron y murieron sin respuesta (con el egress
-- cortado, los crons de la ventana terminan acá).
select 'sec70_http_failed=' || case
  when exists (select 1 from pg_extension where extname = 'pg_net')
  then (select count(*) from net._http_response where status_code is null)::text
  else '0' end;
`;

// Canario: nunca a prod. Si el egress está cortado, pg_net lo cierra con error
// de conexión y sin status_code.
export const CANARY_URL = "https://example.com/";
export const CANARY_SQL = `select 'sec70_canary_id=' || net.http_get(url := '${CANARY_URL}', timeout_milliseconds := 5000);`;
export const canaryResultSql = (id) =>
  `select 'sec70_canary=' || coalesce(status_code::text, 'none') || '|' || coalesce(error_msg, '') from net._http_response where id = ${Number(id)};`;

function psql(container, sql) {
  const r = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      container,
      "psql",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-At",
      "-f",
      "-",
    ],
    {
      input: sql,
      encoding: "utf8",
    },
  );
  if (r.error) {
    console.error(`[ops58] no se pudo ejecutar docker: ${r.error.message}`);
    process.exit(1);
  }
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    console.error(
      `[ops58] psql terminó con código ${r.status} (¿está levantado ${container}?)`,
    );
    process.exit(r.status ?? 1);
  }
  return r.stdout.trim();
}

function assertEgressBlocked(container) {
  const id = psql(container, CANARY_SQL).match(/sec70_canary_id=(\d+)/)?.[1];
  if (!id) {
    console.error("[sec70] no se pudo encolar el pedido canario de pg_net");
    process.exit(1);
  }
  const deadline = Date.now() + 45_000;
  let result = null;
  while (Date.now() < deadline) {
    result =
      psql(container, canaryResultSql(id)).match(/sec70_canary=(.*)/)?.[1] ??
      null;
    if (result) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  if (!result) {
    console.error("[sec70] el pedido canario de pg_net no terminó en 45 s");
    process.exit(1);
  }
  const [status, error] = result.split("|");
  if (status !== "none") {
    console.error(
      `[sec70] la base de CI llega a internet: el canario recibió HTTP ${status}. ¿Corrió scripts/db/block-container-egress.sh antes de supabase start?`,
    );
    process.exit(1);
  }
  console.log(
    `[sec70] egress cortado: el canario de pg_net falló sin respuesta (${error || "sin detalle"})`,
  );
}

function main() {
  const assertEgress = process.argv.includes("--assert-egress-blocked");
  const container = `supabase_db_${projectId()}`;
  const out = psql(container, SQL + RESPONSES_SQL);
  console.log(out);
  const m = out.match(/ops58_remaining_prod_jobs=(\d+)/);
  if (!m || m[1] !== "0") {
    console.error("[ops58] quedan jobs pg_cron apuntando a producción");
    process.exit(1);
  }
  const responses = Number(out.match(/sec70_http_responses=(\d+)/)?.[1] ?? "0");
  if (responses > 0) {
    const msg = `[sec70] ${responses} pedidos de pg_net de esta base recibieron respuesta HTTP durante el arranque (un cron de una migración vieja llegó a un servidor real, probablemente prod)`;
    if (assertEgress) {
      console.error(msg);
      process.exit(1);
    }
    console.warn(`${msg}. Ver ADR-279.`);
  }
  if (assertEgress) assertEgressBlocked(container);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
