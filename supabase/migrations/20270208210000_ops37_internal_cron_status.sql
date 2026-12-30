-- =============================================================================
-- OPS-37 · Panel interno de crons (sólo lectura) · ADR-265
-- =============================================================================
-- Los ~47 jobs de pg_cron sólo se veían por SQL. internal_cron_status()
-- devuelve una fila por job de cron.job con la última corrida, el estado y los
-- fallos de la última hora, 24 h y 7 días, para /internal/ops/crons.
--
-- * kind = 'http' si el comando llama a net.http_* (24 jobs que disparan una
--   Edge): para pg_cron "succeeded" sólo significa que el pedido quedó en la
--   cola de pg_net, no que la Edge respondió bien (net._http_response dura
--   unas horas y no se puede ligar al job). El panel lo aclara.
-- * Costo (incidente de Disk IO del 2026-12-26, ADR-201): cron.job_run_details
--   sólo tiene el índice pkey (runid) y la retención es de 14 días (OPS-33,
--   ADR-228). Se leen las últimas 120.000 corridas por runid (backward index
--   scan con LIMIT, nunca un seq scan; 7 días son ~90.000 al ritmo de ~530/h)
--   y dentro de esa ventana se filtra por start_time. La última corrida de
--   cada job se busca por runid (pkey). Sólo la abre el staff a mano (sin
--   refresco automático); statement_timeout de 10 s.
-- * Un job sin corridas en 7 días sale con last_* en null.
-- * return_message recortado a 300 caracteres.
--
-- Guard igual que las RPC internas de lectura (SEC-41, ADR-262): staff con
-- internal_scope() (header del panel interno, ADR-052) o service_role; si no,
-- 42501. Lectura pura (stable): no escribe audit_logs. Sólo función nueva.
-- =============================================================================

create or replace function public.internal_cron_status()
returns table (
  jobid bigint,
  jobname text,
  schedule text,
  active boolean,
  kind text,
  last_start timestamptz,
  last_end timestamptz,
  last_status text,
  last_message text,
  failures_1h integer,
  failures_24h integer,
  failures_7d integer,
  runs_7d integer
)
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '10s'
as $fn$
#variable_conflict use_column
begin
  if not (coalesce(auth.jwt() ->> 'role', '') = 'service_role' or public.internal_scope()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if pg_catalog.to_regclass('cron.job') is null or pg_catalog.to_regclass('cron.job_run_details') is null then
    return;
  end if;

  return query
  with w as materialized (
    select r.runid, r.jobid, r.status, r.start_time
      from cron.job_run_details r
     order by r.runid desc
     limit 120000
  ),
  agg as (
    select w.jobid,
           max(w.runid) as last_runid,
           count(*) filter (where w.status = 'failed' and w.start_time > pg_catalog.now() - interval '1 hour') as f1h,
           count(*) filter (where w.status = 'failed' and w.start_time > pg_catalog.now() - interval '24 hours') as f24h,
           count(*) filter (where w.status = 'failed') as f7d,
           count(*) as runs
      from w
     where w.start_time > pg_catalog.now() - interval '7 days'
     group by w.jobid
  )
  select j.jobid::bigint,
         j.jobname::text,
         j.schedule::text,
         j.active,
         case when pg_catalog.strpos(j.command, 'net.http_') > 0 then 'http' else 'sql' end,
         d.start_time,
         d.end_time,
         d.status::text,
         pg_catalog.left(d.return_message, 300),
         coalesce(a.f1h, 0)::integer,
         coalesce(a.f24h, 0)::integer,
         coalesce(a.f7d, 0)::integer,
         coalesce(a.runs, 0)::integer
    from cron.job j
    left join agg a on a.jobid = j.jobid
    left join cron.job_run_details d on d.runid = a.last_runid
   order by j.jobname nulls last, j.jobid;
end;
$fn$;

comment on function public.internal_cron_status() is
  'OPS-37 (ADR-265): estado de los jobs de pg_cron para el panel interno (última corrida, fallos 1 h / 24 h / 7 d, kind http|sql). Sólo lectura; staff con internal_scope() o service_role.';

revoke all on function public.internal_cron_status() from public, anon;
grant execute on function public.internal_cron_status() to authenticated, service_role;
