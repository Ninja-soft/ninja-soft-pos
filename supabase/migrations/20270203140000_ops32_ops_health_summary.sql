-- OPS-32 · Healthcheck profundo: crons y colas (ADR-220).
--
-- ops_health_summary() devuelve sólo conteos (sin tenants, nombres de jobs ni
-- mensajes) para que /api/health?deep=1&ops=1 con x-health-token sepa si los
-- crons corren y si las colas están trabadas. La llama el server con el
-- service role; anon y authenticated no la pueden ejecutar.
--
-- Es barata a propósito (la llaman los probes de salud y prod tuvo un
-- incidente de Disk IO el 2026-12-26):
--   * cron.job_run_details (~1M filas, sólo índice por runid) NO se filtra por
--     tiempo con un scan: se toman las últimas 5000 corridas por runid (scan
--     del índice pkey con LIMIT, ~9 h al ritmo actual de ~530 corridas/h) y
--     dentro de esa ventana se filtra por start_time.
--   * Las colas usan índices: webhook_events_created_idx y dos índices
--     parciales nuevos (casi vacíos) para fiscal_documents y offline_sales.
--   * statement_timeout de 3 s en la propia función.

-- Índices parciales: sólo cubren filas "trabadas", así que son mínimos.
create index if not exists fiscal_documents_dead_letter_idx
  on public.fiscal_documents (dead_letter_at)
  where dead_letter_at is not null and status = 'requiere_accion';

create index if not exists offline_sales_pending_created_idx
  on public.offline_sales (created_at)
  where status in ('processing', 'needs_review');

create or replace function public.ops_health_summary()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '3s'
as $fn$
declare
  v_failed int;
  v_stale int;
  v_runs int;
begin
  if to_regclass('cron.job_run_details') is not null and to_regclass('cron.job') is not null then
    -- Una sola pasada: las últimas 5000 corridas por el índice pkey (backward
    -- index scan con LIMIT, nunca un seq scan de la tabla entera).
    with w as materialized (
      select r.jobid, r.status, r.start_time
        from cron.job_run_details r
       order by r.runid desc
       limit 5000
    )
    select (select count(*) from w where w.start_time > now() - interval '1 hour'),
           (select count(*) from w where w.start_time > now() - interval '1 hour' and w.status = 'failed'),
           -- Jobs de cada minuto sin una corrida que haya arrancado en 10 minutos.
           (select count(*) from cron.job j
             where j.active
               and j.schedule = '* * * * *'
               and not exists (select 1 from w
                                where w.jobid = j.jobid
                                  and w.start_time > now() - interval '10 minutes'))
      into v_runs, v_failed, v_stale;
  end if;

  return jsonb_build_object(
    'crons_failed_1h', v_failed,
    'crons_stale', v_stale,
    'crons_runs_1h', v_runs,
    'arca_dead_letter', (select count(*) from public.fiscal_documents d
                          where d.dead_letter_at is not null and d.status = 'requiere_accion'),
    'webhook_errors_1h', (select count(*) from public.webhook_events w
                           where w.created_at > now() - interval '1 hour' and w.status = 'error'),
    'offline_pending_24h', (select count(*) from public.offline_sales o
                             where o.status in ('processing', 'needs_review')
                               and o.created_at < now() - interval '24 hours'),
    'computed_at', now()
  );
end;
$fn$;

comment on function public.ops_health_summary() is
  'OPS-32 (ADR-220): conteos de salud operativa (crons fallidos/trabados, dead-letter ARCA, errores de webhooks, ventas offline pendientes >24 h). Sin datos de tenants. Sólo service_role.';

revoke all on function public.ops_health_summary() from public, anon, authenticated;
grant execute on function public.ops_health_summary() to service_role;
