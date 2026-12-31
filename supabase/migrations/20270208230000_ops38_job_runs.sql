-- =============================================================================
-- OPS-38 · Resultado de las corridas de cron de las Edge · ADR-268
-- =============================================================================
-- pg_cron sólo sabe que el pedido quedó en la cola de pg_net (OPS-37, ADR-265):
-- lo que contesta la Edge se perdía. _shared/jobLog.ts (withJobLog) envuelve
-- las Edge que disparan los jobs http y, por cada corrida del cron, llama a
-- ops_job_run_record con el resultado (duración, status HTTP, processed,
-- failed, código de error recortado). Nunca el body del pedido ni secretos.
--
-- * ops_job_runs: RLS activa SIN policies; sin grants para anon/authenticated.
--   Escribe sólo service_role (vía ops_job_run_record). Es una tabla de la
--   plataforma (no de un negocio): no lleva tenant_id.
-- * Retención: ops_job_run_record borra, en la misma llamada, las filas de ESE
--   job de más de 14 días (índice (job_name, started_at); ~7.000 filas/día).
-- * Una corrida 'ok' resuelve el incidente abierto ('edge', 'job:<name>') que
--   withJobLog abre ante un error o fallos parciales (ops_incident_upsert).
-- * internal_job_runs_last(): la última corrida por job + errores en 24 h para
--   /internal/ops/crons. Guard igual que internal_cron_status (SEC-41,
--   ADR-262): staff con internal_scope() o service_role; si no, 42501.
-- Sólo objetos nuevos (aditiva).
-- =============================================================================

create table if not exists public.ops_job_runs (
  id           uuid primary key default gen_random_uuid(),
  job_name     text not null check (char_length(job_name) between 1 and 80),
  started_at   timestamptz not null,
  duration_ms  integer not null check (duration_ms >= 0),
  status       text not null check (status in ('ok', 'failed', 'error')),
  http_status  integer,
  processed    integer check (processed is null or processed >= 0),
  failed       integer check (failed is null or failed >= 0),
  error        text check (error is null or char_length(error) <= 300),
  created_at   timestamptz not null default now()
);

comment on table public.ops_job_runs is
  'OPS-38 (ADR-268): resultado de cada corrida de cron de las Edge (withJobLog). Retención 14 días. Sin acceso del Data API: escribe ops_job_run_record (service_role), lee internal_job_runs_last (staff).';

create index if not exists ops_job_runs_job_started_idx
  on public.ops_job_runs (job_name, started_at desc);

alter table public.ops_job_runs enable row level security;
revoke all on table public.ops_job_runs from public, anon, authenticated;
grant all on table public.ops_job_runs to service_role;

-- ---------------------------------------------------------------------------
-- ops_job_run_record: inserta la corrida, aplica la retención del job y
-- resuelve su incidente si salió ok. Sólo service_role.
-- ---------------------------------------------------------------------------
create or replace function public.ops_job_run_record(
  p_job_name text,
  p_started_at timestamptz,
  p_duration_ms integer,
  p_status text,
  p_http_status integer default null,
  p_processed integer default null,
  p_failed integer default null,
  p_error text default null
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '5s'
as $fn$
declare
  v_name text := pg_catalog.substr(pg_catalog.btrim(coalesce(p_job_name, '')), 1, 80);
begin
  if v_name = '' then
    raise exception 'ops_job_run_record: job vacío' using errcode = '22023';
  end if;
  if p_status is null or p_status not in ('ok', 'failed', 'error') then
    raise exception 'ops_job_run_record: status inválido' using errcode = '22023';
  end if;

  insert into public.ops_job_runs (job_name, started_at, duration_ms, status, http_status, processed, failed, error)
  values (
    v_name,
    coalesce(p_started_at, pg_catalog.now()),
    greatest(coalesce(p_duration_ms, 0), 0),
    p_status,
    p_http_status,
    case when p_processed >= 0 then p_processed end,
    case when p_failed >= 0 then p_failed end,
    pg_catalog.substr(public.ops_redact(p_error), 1, 300)
  );

  delete from public.ops_job_runs
   where job_name = v_name
     and started_at < pg_catalog.now() - interval '14 days';

  if p_status = 'ok' then
    update public.ops_incidents
       set resolved_at = pg_catalog.now()
     where source = 'edge'
       and key = 'job:' || v_name
       and resolved_at is null
       and deleted_at is null;
  end if;
end;
$fn$;

comment on function public.ops_job_run_record(text, timestamptz, integer, text, integer, integer, integer, text) is
  'OPS-38 (ADR-268): registra una corrida de cron de una Edge (withJobLog), borra las de más de 14 días del mismo job y resuelve el incidente edge/job:<name> si salió ok. Sólo service_role.';

revoke all on function public.ops_job_run_record(text, timestamptz, integer, text, integer, integer, integer, text) from public, anon, authenticated;
grant execute on function public.ops_job_run_record(text, timestamptz, integer, text, integer, integer, integer, text) to service_role;

-- ---------------------------------------------------------------------------
-- internal_job_runs_last: última corrida por job (y errores / fallos en 24 h).
-- ---------------------------------------------------------------------------
create or replace function public.internal_job_runs_last()
returns table (
  job_name text,
  started_at timestamptz,
  duration_ms integer,
  status text,
  http_status integer,
  processed integer,
  failed integer,
  error text,
  errors_24h integer,
  runs_24h integer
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

  return query
  with last as (
    select distinct on (r.job_name)
           r.job_name, r.started_at, r.duration_ms, r.status, r.http_status, r.processed, r.failed, r.error
      from public.ops_job_runs r
     order by r.job_name, r.started_at desc
  ),
  agg as (
    select r.job_name,
           count(*) filter (where r.status <> 'ok') as errs,
           count(*) as runs
      from public.ops_job_runs r
     where r.started_at > pg_catalog.now() - interval '24 hours'
     group by r.job_name
  )
  select l.job_name, l.started_at, l.duration_ms, l.status, l.http_status, l.processed, l.failed, l.error,
         coalesce(a.errs, 0)::integer, coalesce(a.runs, 0)::integer
    from last l
    left join agg a on a.job_name = l.job_name
   order by l.job_name;
end;
$fn$;

comment on function public.internal_job_runs_last() is
  'OPS-38 (ADR-268): última corrida de cada job de cron de las Edge (ops_job_runs) + errores y corridas en 24 h, para /internal/ops/crons. Sólo lectura; staff con internal_scope() o service_role.';

revoke all on function public.internal_job_runs_last() from public, anon;
grant execute on function public.internal_job_runs_last() to authenticated, service_role;
