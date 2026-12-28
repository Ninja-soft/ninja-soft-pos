-- OPS-35 (ADR-229): incidentes de operación — tabla, upsert deduplicado y
-- recolector barato cada 5 minutos.
--
-- Hasta acá los errores de operación sólo quedaban en logs efímeros (Vercel,
-- cron.job_run_details, webhook_events) y nadie se enteraba si un cron fallaba
-- durante días. ops_incidents junta las señales en UN incidente abierto por
-- (source, key): el primero lo abre, los siguientes suben `count` y
-- `last_seen`, y el recolector lo resuelve cuando la señal desaparece. Una
-- recurrencia después de resuelto abre un incidente NUEVO (para OPS-36 eso es
-- "reabierto": first_seen nuevo).
--
-- Tabla propia, sin servicio externo (ADR-070); Sentry es complementario (OPS-39).
--
-- Costo (prod tuvo un incidente de Disk IO el 2026-12-26, ADR-201): el
-- recolector NUNCA recorre tablas grandes:
--   * cron.job_run_details (~1M filas, sólo índice pkey por runid): las últimas
--     300 corridas por runid (backward index scan con LIMIT; ~35 min al ritmo
--     de ~530 corridas/h, ~300 páginas ya en caché), el mismo patrón de
--     ops_health_summary() (OPS-32, ADR-220) con una ventana menor porque
--     corre cada 5 min. Medido en prod (2026-12-27) con 1000 corridas: 139 ms
--     en frío; con 300 y la caché caliente, unos pocos ms.
--   * webhook_events: rango por created_at (webhook_events_created_idx).
--   * fiscal_documents: índice parcial de dead-letter (casi vacío; el mismo que
--     crea OPS-32, `if not exists` con el mismo nombre y definición).
--   * ops_incidents / ops_collector_state: decenas de filas.
--   statement_timeout de 5 s, lock_timeout de 2 s y un advisory lock para que
--   dos corridas no se apilen.
--
-- No llama a ops_health_summary(): devuelve sólo conteos (sin nombres de jobs
-- ni proveedores, por diseño) y el incidente necesita la clave (qué job, qué
-- proveedor). Además OPS-32 viaja en otra tanda. Reusa su patrón y sus umbrales.
--
-- RLS (ADR-052): tabla de plataforma. La lee sólo el staff desde el panel
-- interno con internal_scope() (nunca is_internal() suelto: tiene tenant_id y
-- rls_internal_scope_leaks() la vigila). Sin policies de escritura: escriben
-- service_role (server de Next, Edges) y el recolector (security definer).
-- Baja lógica por acknowledged_at / resolved_at / deleted_at (sin DELETE).
--
-- El job es SQL puro (no hace http): no aplica la URL de platform_secrets (ADR-208).

-- ---------------------------------------------------------------------------
-- Tabla
-- ---------------------------------------------------------------------------
create table if not exists public.ops_incidents (
  id               uuid primary key default gen_random_uuid(),
  source           text not null check (source in ('cron', 'webhook', 'arca', 'client_error', 'edge')),
  key              text not null check (char_length(key) between 1 and 200),
  severity         text not null check (severity in ('low', 'medium', 'high', 'critical')),
  count            integer not null default 1 check (count >= 0),
  first_seen       timestamptz not null default now(),
  last_seen        timestamptz not null default now(),
  sample           text check (sample is null or char_length(sample) <= 500),
  tenant_id        uuid references public.tenants(id) on delete set null,
  acknowledged_at  timestamptz,
  acknowledged_by  uuid references public.users(id) on delete set null,
  resolved_at      timestamptz,
  deleted_at       timestamptz,
  created_at       timestamptz not null default now()
);

comment on table public.ops_incidents is
  'OPS-35 (ADR-229): incidentes de operación deduplicados por (source, key) mientras están abiertos (resolved_at is null). sample sin PII (ops_redact). Lectura sólo staff con internal_scope(); escritura sólo service_role / ops_collect_incidents().';

-- Un solo incidente abierto por (source, key): es el árbitro del upsert.
create unique index if not exists ops_incidents_open_key
  on public.ops_incidents (source, key)
  where resolved_at is null and deleted_at is null;

create index if not exists ops_incidents_last_seen_idx
  on public.ops_incidents (last_seen desc)
  where deleted_at is null;

-- FKs con índice (advisor unindexed_foreign_keys); casi siempre NULL.
create index if not exists ops_incidents_tenant_idx
  on public.ops_incidents (tenant_id) where tenant_id is not null;
create index if not exists ops_incidents_ack_by_idx
  on public.ops_incidents (acknowledged_by) where acknowledged_by is not null;

alter table public.ops_incidents enable row level security;

drop policy if exists ops_incidents_internal_select on public.ops_incidents;
create policy ops_incidents_internal_select on public.ops_incidents
  for select to authenticated
  using ((select public.internal_scope()));

revoke all on table public.ops_incidents from public, anon, authenticated;
grant select on table public.ops_incidents to authenticated;
grant all on table public.ops_incidents to service_role;

-- Estado del recolector (una fila): hasta qué corrida de cron ya miró.
create table if not exists public.ops_collector_state (
  id                 smallint primary key default 1 check (id = 1),
  last_runid         bigint,
  last_collected_at  timestamptz
);

comment on table public.ops_collector_state is
  'OPS-35 (ADR-229): marca de agua de ops_collect_incidents() (último runid de cron.job_run_details revisado). Sin acceso del Data API.';

alter table public.ops_collector_state enable row level security;
revoke all on table public.ops_collector_state from public, anon, authenticated;
grant all on table public.ops_collector_state to service_role;

-- Índice parcial de dead-letter de ARCA (idéntico al de OPS-32, ADR-220).
create index if not exists fiscal_documents_dead_letter_idx
  on public.fiscal_documents (dead_letter_at)
  where dead_letter_at is not null and status = 'requiere_accion';

-- ---------------------------------------------------------------------------
-- ops_redact: el mismo tachado que lib/errors/clientError.ts#redact (emails,
-- JWT, tokens, CUIT, DNI) + tope de 500. Se aplica en el upsert, así ninguna
-- fuente puede guardar PII en sample aunque se olvide de limpiarlo.
-- ---------------------------------------------------------------------------
create or replace function public.ops_redact(p_text text)
returns text
language sql
immutable
set search_path = ''
as $fn$
  select case when p_text is null then null else
    pg_catalog.substr(
      pg_catalog.regexp_replace(
      pg_catalog.regexp_replace(
      pg_catalog.regexp_replace(
      pg_catalog.regexp_replace(
      pg_catalog.regexp_replace(p_text,
        '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '[email]', 'g'),
        'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', '[jwt]', 'g'),
        '\m(sbp|sk|pk|rk)_[A-Za-z0-9_-]{16,}', '[token]', 'g'),
        '\m\d{2}-?\d{8}-?\d\M', '[cuit]', 'g'),
        '\m\d{7,8}\M', '[doc]', 'g'),
      1, 500)
  end
$fn$;

comment on function public.ops_redact(text) is
  'OPS-35 (ADR-229): tacha emails, JWT, tokens, CUIT y DNI y corta a 500 (mismo criterio que lib/errors/clientError.ts#redact).';

revoke all on function public.ops_redact(text) from public, anon, authenticated;
grant execute on function public.ops_redact(text) to service_role;

-- ---------------------------------------------------------------------------
-- ops_incident_upsert: abre o actualiza el incidente abierto de (source, key).
--   * count += p_count (0 = sólo "sigue pasando": actualiza last_seen/sample).
--   * severity sólo sube; si sube, se borra el acknowledged_at (OPS-36 vuelve
--     a avisar ante una escalada).
--   * tenant_id: el del primer evento; si llega uno de OTRO negocio, queda NULL
--     (incidente de varios negocios). Un evento sin negocio no lo borra.
-- Sólo service_role (y el recolector, que es security definer).
-- ---------------------------------------------------------------------------
create or replace function public.ops_incident_upsert(
  p_source text,
  p_key text,
  p_severity text,
  p_sample text default null,
  p_tenant uuid default null,
  p_count integer default 1,
  p_seen_at timestamptz default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_key text := pg_catalog.substr(pg_catalog.btrim(coalesce(p_key, '')), 1, 200);
  v_seen timestamptz := coalesce(p_seen_at, pg_catalog.now());
  v_rank constant text[] := array['low', 'medium', 'high', 'critical'];
  v_id uuid;
begin
  if p_source is null or p_source not in ('cron', 'webhook', 'arca', 'client_error', 'edge') then
    raise exception 'ops_incident_upsert: source inválido' using errcode = '22023';
  end if;
  if v_key = '' then
    raise exception 'ops_incident_upsert: key vacía' using errcode = '22023';
  end if;
  if p_severity is null or not (p_severity = any (v_rank)) then
    raise exception 'ops_incident_upsert: severity inválida' using errcode = '22023';
  end if;
  if p_count is null or p_count < 0 or p_count > 1000000 then
    raise exception 'ops_incident_upsert: count fuera de rango' using errcode = '22023';
  end if;

  insert into public.ops_incidents as i (source, key, severity, count, first_seen, last_seen, sample, tenant_id)
  values (p_source, v_key, p_severity, p_count, v_seen, v_seen, public.ops_redact(p_sample), p_tenant)
  on conflict (source, key) where resolved_at is null and deleted_at is null
  do update set
    count = least(i.count::bigint + excluded.count, 2147483647)::integer,
    last_seen = greatest(i.last_seen, excluded.last_seen),
    sample = coalesce(excluded.sample, i.sample),
    severity = case when pg_catalog.array_position(v_rank, excluded.severity) > pg_catalog.array_position(v_rank, i.severity)
                    then excluded.severity else i.severity end,
    acknowledged_at = case when pg_catalog.array_position(v_rank, excluded.severity) > pg_catalog.array_position(v_rank, i.severity)
                           then null else i.acknowledged_at end,
    acknowledged_by = case when pg_catalog.array_position(v_rank, excluded.severity) > pg_catalog.array_position(v_rank, i.severity)
                           then null else i.acknowledged_by end,
    tenant_id = case when excluded.tenant_id is null or i.tenant_id is not distinct from excluded.tenant_id
                     then i.tenant_id else null end
  returning i.id into v_id;
  return v_id;
end;
$fn$;

comment on function public.ops_incident_upsert(text, text, text, text, uuid, integer, timestamptz) is
  'OPS-35 (ADR-229): abre o suma al incidente abierto de (source, key). sample pasa por ops_redact. Sólo service_role.';

revoke all on function public.ops_incident_upsert(text, text, text, text, uuid, integer, timestamptz) from public, anon, authenticated;
grant execute on function public.ops_incident_upsert(text, text, text, text, uuid, integer, timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- ops_collect_incidents: el recolector (job ops-collector, cada 5 min).
--
-- Señales y reglas:
--   cron / <jobname>        corridas 'failed' nuevas (runid > marca de agua).
--                           high; critical con 3+ fallos en la misma pasada.
--                           Se resuelve con una corrida 'succeeded' posterior
--                           al último fallo, o tras 24 h sin fallos.
--   cron / stale:<jobname>  job activo de cada minuto sin corridas en 10 min
--                           (crons_stale de OPS-32). high. Se resuelve cuando
--                           vuelve a correr o se desactiva.
--   webhook / <provider>    3+ errores de webhook_events en la pasada (o 1+ si
--                           ya hay uno abierto). high; critical con 10+. Se
--                           resuelve tras 30 min sin errores.
--   arca / dead_letter      comprobantes en dead-letter (requiere_accion). high.
--                           Se resuelve cuando la cola queda en 0.
--
--   client_error / …        lo abre /api/client-error. Se resuelve tras 24 h
--                           sin repetirse.
--
-- Marca de agua: avanza hasta la última corrida terminada, sin pasar por
-- encima de una que siga en curso (se mira en la pasada siguiente). Una
-- corrida en curso hace más de 10 min ya no frena la marca: si después falla,
-- no se cuenta (un job que falla de forma sostenida igual se ve en la
-- siguiente). Webhooks miran hasta 1 min antes de la pasada (margen para filas
-- confirmadas tarde). La primera pasada mira los últimos 5 minutos. Después de
-- una pausa larga del job, cron mira como mucho la ventana de 300 corridas y
-- webhooks como mucho 1 h hacia atrás.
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
    'webhook_errors', v_webhooks,
    'arca_dead_letter', v_dead_total,
    'resolved', v_resolved,
    'collected_at', v_now
  );
end;
$fn$;

comment on function public.ops_collect_incidents() is
  'OPS-35 (ADR-229): recolector de incidentes (fallos y jobs trabados de cron, picos de errores de webhooks, dead-letter de ARCA). Lecturas acotadas por índice. Lo llama el job ops-collector cada 5 min.';

revoke all on function public.ops_collect_incidents() from public, anon, authenticated;
grant execute on function public.ops_collect_incidents() to service_role;

-- Job (idempotente): cada 5 min, desfasado al minuto 1 (:01, :06, …) para no
-- coincidir con los jobs de :00/:05. Se omite si no hay pg_cron.
do $cron$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'ops-collector';
    perform cron.schedule('ops-collector', '1-56/5 * * * *', 'select public.ops_collect_incidents()');
  end if;
end;
$cron$;
