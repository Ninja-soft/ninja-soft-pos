-- FIS-046 (ADR-235): guardia de corridas de los crons de plataforma.
--
-- La tarjeta FIS-046 decía que platform_mp_reconcile no grababa corridas desde
-- el 2026-11-04. Verificado en prod el 2026-12-27: NO es así. Hay una fila 'ok'
-- en platform_mp_recon_runs por día desde el 2026-10-15 (75 corridas, todas
-- 'ok', incluidas las del 04/11 al 16/11) y la Edge responde 200 a las 07:00
-- UTC. La anomalía fue un error de lectura de la tarjeta, no un fallo.
--
-- Lo que sí es cierto es el punto ciego que motivó la tarjeta: pg_cron marca
-- 'succeeded' apenas encola el net.http_post, así que si la Edge falla (401,
-- secreto rotado, error antes de platform_recon_begin) nadie se entera. Esta
-- migración suma esa señal al recolector de OPS-35 (ADR-229):
--
--   cron / norun:<jobname>   el job está activo y la tabla de corridas no tiene
--                            una corrida de cron dentro de la ventana. high.
--   cron / badrun:<jobname>  la última corrida de cron quedó 'degraded' o
--                            'error', o sigue 'running' hace más de 1 h. medium.
--                            (Credencial de MP vencida = 'degraded' con aviso,
--                            nunca en silencio: decisión por defecto de FIS-046.)
--   Ambas se resuelven solas cuando la condición desaparece.
--
-- Crons vigilados (sólo los de plataforma con tabla de corridas propia):
--   platform-mp-reconcile  platform_mp_recon_runs  26 h  (diario 07:00 UTC)
--   platform-fx-sync       platform_fx_runs        26 h; 74 h si la última
--                                                 fue un viernes (UTC). Corre
--                                                 lun-vie 13-18 UTC y graba
--                                                 una fila por corrida (sin
--                                                 saltear feriados); viernes
--                                                 18 → lunes 13 son 67 h.
-- Si el job no existe o está inactivo (Supabase local sin el job, o pausado a
-- propósito) no hay señal.
--
-- Costo: dos lecturas de 1 fila por índice (started_at desc / created_at desc)
-- por pasada; nada más. ops_collect_incidents() se recrea copiando el cuerpo
-- completo de 20270203180000_ops35_ops_incidents.sql con tres cambios: la
-- sección 1b, la exclusión de norun:/badrun: en la resolución de fallos de
-- cron y el contador platform_runs en el resultado.
--
-- El job no hace http: no aplica la URL de platform_secrets (ADR-208).

-- ---------------------------------------------------------------------------
-- ops_platform_run_signals: señales de los crons de plataforma a p_now.
-- ---------------------------------------------------------------------------
create or replace function public.ops_platform_run_signals(p_now timestamptz default null)
returns table (key text, severity text, sample text)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_now timestamptz := coalesce(p_now, pg_catalog.now());
  w record;
  v_last_at timestamptz;
  v_status text;
  v_msg text;
  v_max interval;
begin
  if pg_catalog.to_regclass('cron.job') is null then
    return;
  end if;

  for w in
    select v.jobname, v.max_age
      from (values
        ('platform-mp-reconcile', interval '26 hours'),
        ('platform-fx-sync',      interval '26 hours')
      ) as v (jobname, max_age)
     where exists (select 1 from cron.job j where j.jobname = v.jobname and j.active)
  loop
    v_last_at := null; v_status := null; v_msg := null;

    if w.jobname = 'platform-mp-reconcile' then
      select r.started_at, r.status, r.message into v_last_at, v_status, v_msg
        from public.platform_mp_recon_runs r
       where r.source = 'cron' and r.started_at <= v_now
       order by r.started_at desc
       limit 1;
    else
      select r.created_at, r.status, r.message into v_last_at, v_status, v_msg
        from public.platform_fx_runs r
       where r.origin = 'cron' and r.created_at <= v_now
       order by r.created_at desc
       limit 1;
    end if;

    -- fx no corre sábados ni domingos: desde la corrida de un viernes, 74 h.
    v_max := w.max_age;
    if w.jobname = 'platform-fx-sync' and v_last_at is not null
       and pg_catalog.date_part('isodow', v_last_at at time zone 'UTC') = 5 then
      v_max := interval '74 hours';
    end if;

    if v_last_at is null or v_last_at < v_now - v_max then
      key := 'norun:' || w.jobname;
      severity := 'high';
      sample := 'Sin corridas nuevas de ' || w.jobname || ' en '
                || pg_catalog.date_part('epoch', v_max)::bigint / 3600 || ' h (última: '
                || coalesce(pg_catalog.to_char(v_last_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC'
                            || case when v_status = 'running' then ', colgada en running' else ', ' || v_status end,
                            'nunca')
                || '). pg_cron sólo encola el pedido: revisar los logs de la Edge.';
      return next;
    elsif v_status in ('degraded', 'error')
          or (v_status = 'running' and v_last_at < v_now - interval '1 hour') then
      key := 'badrun:' || w.jobname;
      severity := 'medium';
      sample := 'Última corrida de ' || w.jobname || ' '
                || case when v_status = 'running' then 'colgada en running' else v_status end
                || coalesce(': ' || v_msg, '');
      return next;
    end if;
  end loop;
end;
$fn$;

comment on function public.ops_platform_run_signals(timestamptz) is
  'FIS-046 (ADR-235): crons de plataforma activos sin corrida grabada en su ventana (norun:<job>, high) o con la última corrida degradada / con error / colgada (badrun:<job>, medium). La usa ops_collect_incidents().';

revoke all on function public.ops_platform_run_signals(timestamptz) from public, anon, authenticated;
grant execute on function public.ops_platform_run_signals(timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- ops_collect_incidents: cuerpo de OPS-35 + sección 1b (FIS-046).
--
-- Señales y reglas (además de las de OPS-35, ver 20270203180000):
--   cron / norun:<jobname>   ver arriba. high. Se resuelve cuando hay corrida.
--   cron / badrun:<jobname>  ver arriba. medium. Se resuelve con una corrida
--                            de cron posterior que no quede mal.
-- ---------------------------------------------------------------------------
create or replace function public.ops_collect_incidents()
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '5s'
set lock_timeout = '2s'
as $fn$
declare
  v_now timestamptz := pg_catalog.now();
  v_last_runid bigint;
  v_last_at timestamptz;
  v_since timestamptz;
  -- Tope superior de la ventana de webhooks: 1 min de margen para filas
  -- con created_at anterior que todavía no se habían confirmado.
  v_upto timestamptz := pg_catalog.now() - interval '1 minute';
  v_watermark bigint;
  v_has_cron boolean := pg_catalog.to_regclass('cron.job_run_details') is not null
                        and pg_catalog.to_regclass('cron.job') is not null;
  v_cron_failed integer := 0;
  v_stale integer := 0;
  v_webhooks integer := 0;
  v_dead_total integer := 0;
  v_dead_new integer := 0;
  v_platform integer := 0;
  v_resolved integer := 0;
  v_n integer;
  r record;
begin
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('ops35_ops_collector')) then
    return jsonb_build_object('skipped', 'locked');
  end if;

  select s.last_runid, s.last_collected_at into v_last_runid, v_last_at
    from public.ops_collector_state s where s.id = 1 for update;
  if not found then
    insert into public.ops_collector_state (id) values (1) on conflict (id) do nothing;
  end if;
  v_since := greatest(coalesce(v_last_at, v_now - interval '5 minutes'), v_now - interval '1 hour');

  -- 1) Crons: fallos nuevos y jobs trabados, sobre las últimas 300 corridas.
  if v_has_cron then
    -- Hasta la última corrida terminada, sin pasar por encima de una que siga
    -- en curso (salvo que lleve más de 10 min: no traba la marca para siempre).
    select least(max(w.runid) filter (where w.status in ('succeeded', 'failed')
                                         or w.start_time < v_now - interval '10 minutes'),
                 min(w.runid) filter (where w.status not in ('succeeded', 'failed')
                                         and (w.start_time is null or w.start_time >= v_now - interval '10 minutes')) - 1)
      into v_watermark
      from (select r2.runid, r2.start_time, r2.status
              from cron.job_run_details r2
             order by r2.runid desc
             limit 300) w;

    for r in
      with w as materialized (
        select r2.runid, r2.jobid, r2.status, r2.start_time, r2.return_message
          from cron.job_run_details r2
         order by r2.runid desc
         limit 300
      )
      select j.jobname,
             count(*)::integer as n,
             max(w.start_time) as last_at,
             (pg_catalog.array_agg(w.return_message order by w.runid desc))[1] as msg
        from w
        join cron.job j on j.jobid = w.jobid
       where w.status = 'failed'
         and w.runid <= coalesce(v_watermark, 0)
         and (case when v_last_runid is null then w.start_time > v_since
                   else w.runid > v_last_runid end)
         and j.jobname is not null
       group by j.jobname
    loop
      perform public.ops_incident_upsert('cron', r.jobname,
        case when r.n >= 3 then 'critical' else 'high' end,
        r.msg, null, r.n, r.last_at);
      v_cron_failed := v_cron_failed + r.n;
    end loop;

    -- Resolver fallos de cron: una corrida exitosa posterior o 24 h sin fallos.
    with w as materialized (
      select r2.jobid, r2.status, r2.start_time
        from cron.job_run_details r2
       order by r2.runid desc
       limit 300
    )
    update public.ops_incidents i
       set resolved_at = v_now
     where i.source = 'cron'
       and i.key not like 'stale:%'
       and i.key not like 'norun:%'
       and i.key not like 'badrun:%'
       and i.resolved_at is null and i.deleted_at is null
       and (i.last_seen < v_now - interval '24 hours'
            or exists (select 1 from w join cron.job j on j.jobid = w.jobid
                        where j.jobname = i.key and w.status = 'succeeded'
                          and w.start_time > i.last_seen));
    get diagnostics v_n = row_count;
    v_resolved := v_resolved + v_n;

    -- Jobs de cada minuto sin corridas en 10 minutos (crons_stale, OPS-32).
    for r in
      with w as materialized (
        select r2.jobid, r2.start_time
          from cron.job_run_details r2
         order by r2.runid desc
         limit 300
      )
      select j.jobname
        from cron.job j
       where j.active
         and j.schedule = '* * * * *'
         and j.jobname is not null
         and not exists (select 1 from w where w.jobid = j.jobid
                            and w.start_time > v_now - interval '10 minutes')
    loop
      perform public.ops_incident_upsert('cron', 'stale:' || r.jobname, 'high',
        'Job de cada minuto sin corridas en los últimos 10 minutos', null, 1, v_now);
      v_stale := v_stale + 1;
    end loop;

    with w as materialized (
      select r2.jobid, r2.start_time
        from cron.job_run_details r2
       order by r2.runid desc
       limit 300
    )
    update public.ops_incidents i
       set resolved_at = v_now
     where i.source = 'cron'
       and i.key like 'stale:%'
       and i.resolved_at is null and i.deleted_at is null
       and not exists (select 1 from cron.job j
                        where j.jobname = pg_catalog.substr(i.key, 7)
                          and j.active
                          and j.schedule = '* * * * *'
                          and not exists (select 1 from w where w.jobid = j.jobid
                                             and w.start_time > v_now - interval '10 minutes'));
    get diagnostics v_n = row_count;
    v_resolved := v_resolved + v_n;
  end if;

  -- 1b) FIS-046 (ADR-235): crons de plataforma con tabla de corridas. Una
  -- corrida de pg_cron 'succeeded' sólo dice que se encoló el pg_net, no que
  -- la Edge haya grabado la corrida: se mira la tabla de corridas.
  for r in select s.key, s.severity, s.sample from public.ops_platform_run_signals(v_now) s
  loop
    perform public.ops_incident_upsert('cron', r.key, r.severity, r.sample, null,
      case when exists (select 1 from public.ops_incidents i
                         where i.source = 'cron' and i.key = r.key
                           and i.resolved_at is null and i.deleted_at is null)
           then 0 else 1 end,
      v_now);
    v_platform := v_platform + 1;
  end loop;

  update public.ops_incidents i
     set resolved_at = v_now
   where i.source = 'cron'
     and (i.key like 'norun:%' or i.key like 'badrun:%')
     and i.resolved_at is null and i.deleted_at is null
     and not exists (select 1 from public.ops_platform_run_signals(v_now) s where s.key = i.key);
  get diagnostics v_n = row_count;
  v_resolved := v_resolved + v_n;

  -- 2) Webhooks: errores por proveedor desde la pasada anterior (índice por created_at).
  for r in
    select e.provider,
           count(*)::integer as n,
           max(e.created_at) as last_at,
           (pg_catalog.array_agg(e.function_name || coalesce(': ' || e.error, '') order by e.created_at desc))[1] as msg,
           case when count(distinct e.tenant_id) = 1 and count(e.tenant_id) = count(*)
                then (pg_catalog.array_agg(e.tenant_id))[1] end as tenant
      from public.webhook_events e
     where e.created_at > v_since
       and e.created_at <= v_upto
       and e.status = 'error'
     group by e.provider
  loop
    if r.n >= 3 or exists (select 1 from public.ops_incidents i
                            where i.source = 'webhook' and i.key = r.provider
                              and i.resolved_at is null and i.deleted_at is null) then
      perform public.ops_incident_upsert('webhook', r.provider,
        case when r.n >= 10 then 'critical' else 'high' end,
        r.msg, r.tenant, r.n, r.last_at);
      v_webhooks := v_webhooks + r.n;
    end if;
  end loop;

  update public.ops_incidents i
     set resolved_at = v_now
   where i.source = 'webhook'
     and i.resolved_at is null and i.deleted_at is null
     and i.last_seen < v_now - interval '30 minutes';
  get diagnostics v_n = row_count;
  v_resolved := v_resolved + v_n;

  -- 3) ARCA: cola de dead-letter (índice parcial).
  select count(*)::integer,
         (count(*) filter (where d.dead_letter_at > v_since))::integer
    into v_dead_total, v_dead_new
    from public.fiscal_documents d
   where d.dead_letter_at is not null and d.status = 'requiere_accion';

  if v_dead_total = 0 then
    update public.ops_incidents i
       set resolved_at = v_now
     where i.source = 'arca' and i.key = 'dead_letter'
       and i.resolved_at is null and i.deleted_at is null;
    get diagnostics v_n = row_count;
    v_resolved := v_resolved + v_n;
  else
    perform public.ops_incident_upsert('arca', 'dead_letter', 'high',
      v_dead_total || ' comprobante(s) en dead-letter (requiere_accion)', null,
      case when exists (select 1 from public.ops_incidents i
                         where i.source = 'arca' and i.key = 'dead_letter'
                           and i.resolved_at is null and i.deleted_at is null)
           then v_dead_new else v_dead_total end,
      v_now);
  end if;

  -- 4) Errores del front: se resuelven tras 24 h sin repetirse.
  update public.ops_incidents i
     set resolved_at = v_now
   where i.source = 'client_error'
     and i.resolved_at is null and i.deleted_at is null
     and i.last_seen < v_now - interval '24 hours';
  get diagnostics v_n = row_count;
  v_resolved := v_resolved + v_n;

  update public.ops_collector_state s
     set last_runid = greatest(coalesce(v_watermark, s.last_runid), s.last_runid),
         last_collected_at = greatest(v_upto, coalesce(s.last_collected_at, v_upto))
   where s.id = 1;

  return jsonb_build_object(
    'crons_failed', v_cron_failed,
    'crons_stale', v_stale,
    'platform_runs', v_platform,
    'webhook_errors', v_webhooks,
    'arca_dead_letter', v_dead_total,
    'resolved', v_resolved,
    'collected_at', v_now
  );
end;
$fn$;

comment on function public.ops_collect_incidents() is
  'OPS-35 (ADR-229) + FIS-046 (ADR-235): recolector de incidentes (fallos y jobs trabados de cron, crons de plataforma sin corridas grabadas o con la última degradada, picos de errores de webhooks, dead-letter de ARCA). Lecturas acotadas por índice. Lo llama el job ops-collector cada 5 min.';

revoke all on function public.ops_collect_incidents() from public, anon, authenticated;
grant execute on function public.ops_collect_incidents() to service_role;
