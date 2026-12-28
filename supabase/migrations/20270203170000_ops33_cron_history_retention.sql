-- OPS-33 (ADR-228): retención de cron.job_run_details.
--
-- Prod (2026-12-27): ~960k filas, 1457 MB, primera corrida 2026-06-08, ~530
-- corridas/h (~12.500/día) y ningún job que la purgue. Sólo tiene el índice
-- pkey (runid). La base agotó su presupuesto de Disk IO el 2026-12-26
-- (ADR-201): un `delete ... where end_time < now() - '14 days'` de una sola vez
-- sería un seq scan de 1,4 GB y ~800k borrados en una transacción (pico de IO y
-- de WAL). Por eso:
--
-- * Se borra por lotes chicos (5000 por llamada) recorriendo el índice pkey: el
--   runid crece con el tiempo (secuencia al insertar la corrida), así que las
--   corridas más viejas son las de runid más bajo. Cada llamada mira las 5000
--   de runid más bajo y borra por runid el rango desde la primera hasta la
--   anterior a la primera que arrancó después del corte. Nunca un seq scan.
-- * RLS: pg_cron 1.6 tiene RLS en la tabla (username = current_user), pero el
--   dueño de la función (postgres) tiene BYPASSRLS en Supabase.
-- * Si la corrida más vieja ya está dentro de la retención, sale sin leer nada
--   más (una lectura de índice): es el caso normal fuera del backlog.
-- * El job corre cada 5 min sólo de 05:03 a 08:58 UTC (02-06 h de Argentina),
--   48 llamadas por noche = hasta 240k filas por noche. El backlog inicial
--   (~785k) se vacía en ~4 noches sin un script aparte; después borra ~12.500
--   por noche en 3 llamadas y las demás salen enseguida.
-- * ops_health_summary() (OPS-32, ADR-220) lee las últimas 5000 corridas por
--   runid: 14 días son ~175k, siempre alcanzan.
--
-- No son datos de negocio (no aplica la baja lógica ni el guardrail de DELETE).
-- El job no hace http (no aplica la URL de platform_secrets, ADR-208).

create or replace function public.cron_history_purge(
  p_keep interval default interval '14 days',
  p_batch integer default 5000
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '30s'
set lock_timeout = '2s'
as $function$
declare
  v_cutoff timestamptz;
  v_first bigint;
  v_first_start timestamptz;
  v_last bigint;
  v_deleted integer := 0;
begin
  if p_keep is null or p_keep < interval '1 day' then
    raise exception 'cron_history_purge: p_keep tiene que ser de al menos 1 día';
  end if;
  if p_batch is null or p_batch < 1 or p_batch > 50000 then
    raise exception 'cron_history_purge: p_batch tiene que estar entre 1 y 50000';
  end if;
  if pg_catalog.to_regclass('cron.job_run_details') is null then
    return 0;
  end if;
  -- Una sola purga a la vez (si una se demora, la siguiente no se apila).
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('ops33_cron_history_purge')) then
    return 0;
  end if;

  v_cutoff := pg_catalog.now() - p_keep;

  -- La corrida más vieja (una lectura del índice pkey).
  select r.runid, r.start_time into v_first, v_first_start
    from cron.job_run_details r
   order by r.runid
   limit 1;
  if v_first is null or (v_first_start is not null and v_first_start >= v_cutoff) then
    return 0;
  end if;

  -- Ventana de las p_batch corridas más viejas: se borra hasta justo antes de
  -- la primera que arrancó después del corte (o la ventana entera si no hay
  -- ninguna). Las de runid menor son anteriores; las que no tienen start_time
  -- entran en el rango, así una ventana de NULL no traba la purga.
  select coalesce(min(w.runid) filter (where w.start_time >= v_cutoff) - 1, max(w.runid))
    into v_last
    from (select r.runid, r.start_time
            from cron.job_run_details r
           order by r.runid
           limit p_batch) w;
  if v_last is null or v_last < v_first then
    return 0;
  end if;

  -- SQL dinámico: se planifica con los valores reales (rango chico -> índice
  -- pkey), nunca con un plan genérico que podría elegir seq scan.
  execute 'delete from cron.job_run_details where runid between $1 and $2'
    using v_first, v_last;
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$function$;

comment on function public.cron_history_purge(interval, integer) is
  'OPS-33 (ADR-228): borra hasta p_batch corridas de cron.job_run_details anteriores a now() - p_keep, por rango de runid (índice pkey). La llama el job cron-history-retention.';

revoke all on function public.cron_history_purge(interval, integer) from public, anon, authenticated;
grant execute on function public.cron_history_purge(interval, integer) to service_role;

-- Job (idempotente): cada 5 min de 05:03 a 08:58 UTC (cron.timezone = GMT),
-- 02-06 h de Argentina. Minutos fuera de los de otros jobs (:00, :07, :10, :17,
-- :20, :27) y fuera de la franja 04:13-04:50 de las otras retenciones.
do $cron$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'cron-history-retention';
    perform cron.schedule('cron-history-retention', '3-58/5 5-8 * * *', 'select public.cron_history_purge()');
  end if;
end;
$cron$;
