-- =============================================================================
-- 20270211160000_pay17_alarma_proveedor  (PAY-17 · H21b / F8 · ADR-293)
--
-- Alarma de proveedor de cobro caído. Hasta acá un proveedor que fallaba de
-- forma sostenida sólo se veía como fila roja en Salud de webhooks (panel
-- interno) o como incidente global de ops (OPS-35), que no distingue negocios.
-- El dueño no se enteraba.
--
-- Regla (espejo en lib/payments/providerAlerts.ts, paridad en
-- tests/unit/providerAlerts.test.ts):
--
--   POR NEGOCIO (tenant + proveedor), ventana de 30 minutos:
--     · 5+ webhook_events con status 'error' del mismo proveedor y negocio, o
--     · 3+ intentos de tarjeta con outcome 'gateway' (card_payment_attempts:
--       procesador caído o credenciales del comercio; es lo que el front llama
--       provider_down — un create que falla no deja intent, así que la señal
--       persistida es el intento).
--     Abre UNA alarma (dedupe: índice único de alarma abierta por negocio y
--     proveedor) y UN aviso en la campana del dueño (tipo 'cobros'). Las
--     pasadas siguientes sólo actualizan la alarma abierta.
--
--   GLOBAL (proveedor), sólo con 2+ negocios con alarma abierta del mismo
--     proveedor: incidente ops_incidents source 'webhook', key
--     'provider_down:<proveedor>' (high; critical con 5+ negocios). Las
--     credenciales malas de UN negocio nunca abren el incidente global.
--
--   NO CUENTAN:
--     · webhooks respondidos 401 / 403: firma o secreto inválido. Es quien
--       llama (un tercero, una base de CI, ADR-278 / ADR-279), no el proveedor.
--     · webhooks sin negocio (tenant_id null) y mercadopago_billing (las
--       suscripciones que cobra NinjaSoft, no un cobro del negocio).
--     · eventos anteriores a la última alarma resuelta del mismo negocio y
--       proveedor (no reabre con la cola de la ventana anterior).
--
--   SE RESUELVE SOLA (auto_resolve):
--     · 'recovered': hubo un éxito (webhook 'ok' o intento 'approved') después
--       del último error y no hubo errores en los últimos 10 minutos;
--     · 'quiet': 30 minutos sin errores.
--     Al resolverse, el aviso de la campana vence (expires_at = now()) y, si el
--     proveedor queda con menos de 2 negocios, se resuelve el incidente global.
--
-- Decisión por defecto (tarjeta): sólo avisa; no apaga el medio.
--
-- Costo: webhook_events por rango de created_at (webhook_events_created_idx),
-- card_payment_attempts por created_at (card_payment_attempts_created_idx),
-- éxitos por (tenant_id, created_at) en ambas tablas; las alarmas abiertas
-- son decenas de filas. statement_timeout 5 s, lock_timeout 2 s y advisory
-- lock propio.
--
-- RLS (ADR-052): el dueño o encargado ve las de su negocio; el staff sólo
-- desde el panel interno con internal_scope() (nunca is_internal() suelto).
-- Sin policies de escritura: escribe sólo el recolector (security definer).
--
-- Job pg_cron 'payment-provider-alerts' cada 5 min: SQL puro, sin http (no
-- usa platform_secrets.internal_cron ni URL alguna). Se omite sin pg_cron.
--
-- No es una feature de plan: es una guarda operativa de los medios ya
-- conectados (como webhook_health / ops_incidents). Ver ADR-293.
--
-- Aditiva: no recrea ni toca funciones existentes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Reglas (catálogo). JSON entre marcas rules para la paridad con el TS.
-- -----------------------------------------------------------------------------
create or replace function public.payment_provider_alert_rules()
returns jsonb
language sql
immutable
set search_path = ''
as $fn$
  select $rules${
    "window_minutes": 30,
    "webhook_errors": 5,
    "gateway_failures": 3,
    "recovered_quiet_minutes": 10,
    "global_min_tenants": 2,
    "global_critical_tenants": 5,
    "ignored_http_status": [401, 403],
    "excluded_providers": ["mercadopago_billing"],
    "notification_hours": 48
  }$rules$::jsonb
$fn$;

comment on function public.payment_provider_alert_rules() is
  'PAY-17 (ADR-293): umbrales de la alarma de proveedor de cobro caído. Espejo en lib/payments/providerAlerts.ts.';

revoke all on function public.payment_provider_alert_rules() from public, anon, authenticated;
grant execute on function public.payment_provider_alert_rules() to service_role;

-- Clave de proveedor: los dos webhooks de Mercado Pago (link y QR / Point)
-- son el mismo medio para el negocio.
create or replace function public.payment_provider_alert_key(p_provider text)
returns text
language sql
immutable
set search_path = ''
as $fn$
  select case when p_provider = 'mercadopago_orders' then 'mercadopago' else p_provider end
$fn$;

comment on function public.payment_provider_alert_key(text) is
  'PAY-17 (ADR-293): normaliza la clave del webhook al medio de cobro (mercadopago_orders → mercadopago).';

revoke all on function public.payment_provider_alert_key(text) from public, anon, authenticated;
grant execute on function public.payment_provider_alert_key(text) to service_role;

-- -----------------------------------------------------------------------------
-- B) Tabla de alarmas.
-- -----------------------------------------------------------------------------
create table if not exists public.payment_provider_alerts (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references public.tenants(id) on delete cascade,
  provider          text not null check (char_length(provider) between 1 and 60),
  reason            text not null check (reason in ('webhook_errors', 'gateway_failures')),
  webhook_errors    integer not null default 0 check (webhook_errors >= 0),
  gateway_failures  integer not null default 0 check (gateway_failures >= 0),
  first_seen        timestamptz not null default now(),
  last_seen         timestamptz not null default now(),
  last_error        text check (last_error is null or char_length(last_error) <= 300),
  notification_id   uuid references public.notifications(id) on delete set null,
  resolved_at       timestamptz,
  resolution        text check (resolution is null or resolution in ('recovered', 'quiet')),
  created_at        timestamptz not null default now(),
  check ((resolved_at is null) = (resolution is null))
);

comment on table public.payment_provider_alerts is
  'PAY-17 (ADR-293): alarma de proveedor de cobro caído por negocio. Una abierta por (tenant_id, provider); se resuelve sola. Lectura: dueño / encargado del negocio o staff con internal_scope(). Escribe sólo payment_provider_alerts_collect().';

-- Dedupe: una sola alarma abierta por negocio y proveedor.
create unique index if not exists payment_provider_alerts_open_key
  on public.payment_provider_alerts (tenant_id, provider)
  where resolved_at is null;

-- FK tenant_id (columna inicial) + historial del negocio.
create index if not exists payment_provider_alerts_tenant_idx
  on public.payment_provider_alerts (tenant_id, created_at desc);

-- Abiertas por proveedor (incidente global).
create index if not exists payment_provider_alerts_open_provider_idx
  on public.payment_provider_alerts (provider)
  where resolved_at is null;

-- FK notification_id (advisor unindexed_foreign_keys).
create index if not exists payment_provider_alerts_notification_idx
  on public.payment_provider_alerts (notification_id)
  where notification_id is not null;

alter table public.payment_provider_alerts enable row level security;

drop policy if exists payment_provider_alerts_select on public.payment_provider_alerts;
create policy payment_provider_alerts_select on public.payment_provider_alerts
  for select to authenticated
  using (
    (select public.internal_scope())
    or (tenant_id = (select public.current_tenant_id()) and (select public.is_tenant_manager()))
  );

revoke all on table public.payment_provider_alerts from anon, authenticated;
grant select on table public.payment_provider_alerts to authenticated;
grant all on table public.payment_provider_alerts to service_role;

-- -----------------------------------------------------------------------------
-- C) Recolector.
-- -----------------------------------------------------------------------------
create or replace function public.payment_provider_alerts_collect()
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
  v_rules jsonb := public.payment_provider_alert_rules();
  v_window interval := pg_catalog.make_interval(mins => (v_rules ->> 'window_minutes')::int);
  v_since timestamptz;
  v_quiet interval := pg_catalog.make_interval(mins => (v_rules ->> 'recovered_quiet_minutes')::int);
  v_wh_min int := (v_rules ->> 'webhook_errors')::int;
  v_gw_min int := (v_rules ->> 'gateway_failures')::int;
  v_global_min int := (v_rules ->> 'global_min_tenants')::int;
  v_global_crit int := (v_rules ->> 'global_critical_tenants')::int;
  v_ignored int[] := array(select pg_catalog.jsonb_array_elements_text(v_rules -> 'ignored_http_status')::int);
  v_excluded text[] := array(select pg_catalog.jsonb_array_elements_text(v_rules -> 'excluded_providers'));
  v_notif_ttl interval := pg_catalog.make_interval(hours => (v_rules ->> 'notification_hours')::int);
  v_opened int := 0;
  v_updated int := 0;
  v_resolved int := 0;
  v_global int := 0;
  v_global_resolved int := 0;
  v_n int;
  v_label text;
  v_alert uuid;
  v_notif uuid;
  r record;
begin
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('pay17_provider_alerts')) then
    return jsonb_build_object('skipped', 'locked');
  end if;
  v_since := v_now - v_window;

  -- 1) Señales de la ventana por negocio y proveedor.
  for r in
    with cut as (
      -- Última resolución dentro de la ventana: lo anterior ya se avisó.
      select a.tenant_id, a.provider, max(a.resolved_at) as resolved_at
        from public.payment_provider_alerts a
       where a.resolved_at > v_since
       group by a.tenant_id, a.provider
    ),
    wh as (
      select e.tenant_id,
             public.payment_provider_alert_key(e.provider) as provider,
             e.created_at,
             e.function_name || coalesce(': ' || e.error, '') as msg
        from public.webhook_events e
       where e.created_at > v_since
         and e.created_at <= v_now
         and e.status = 'error'
         and e.tenant_id is not null
         and not (e.provider = any (v_excluded))
         and (e.http_status is null or not (e.http_status = any (v_ignored)))
    ),
    gw as (
      select c.tenant_id, c.provider, coalesce(c.finished_at, c.created_at) as created_at
        from public.card_payment_attempts c
       where c.created_at > v_since
         and c.outcome = 'gateway'
    ),
    sig as (
      select w.tenant_id, w.provider, 1 as wh_n, 0 as gw_n, w.created_at, w.msg from wh w
      union all
      select g.tenant_id, g.provider, 0, 1, g.created_at, 'card_attempt: gateway' from gw g
    )
    select s.tenant_id, s.provider,
           sum(s.wh_n)::int as wh_n,
           sum(s.gw_n)::int as gw_n,
           max(s.created_at) as last_at,
           min(s.created_at) as first_at,
           (pg_catalog.array_agg(s.msg order by s.created_at desc) filter (where s.wh_n = 1))[1] as msg
      from sig s
      left join cut k on k.tenant_id = s.tenant_id and k.provider = s.provider
     where k.resolved_at is null or s.created_at > k.resolved_at
     group by s.tenant_id, s.provider
  loop
    update public.payment_provider_alerts a
       set webhook_errors = greatest(a.webhook_errors, r.wh_n),
           gateway_failures = greatest(a.gateway_failures, r.gw_n),
           last_seen = greatest(a.last_seen, r.last_at),
           last_error = coalesce(pg_catalog.left(public.ops_redact(r.msg), 300), a.last_error)
     where a.tenant_id = r.tenant_id and a.provider = r.provider and a.resolved_at is null;
    get diagnostics v_n = row_count;
    if v_n > 0 then
      v_updated := v_updated + 1;
      continue;
    end if;

    if r.wh_n < v_wh_min and r.gw_n < v_gw_min then
      continue;
    end if;

    insert into public.payment_provider_alerts as a
      (tenant_id, provider, reason, webhook_errors, gateway_failures, first_seen, last_seen, last_error)
    values (r.tenant_id, r.provider,
            case when r.wh_n >= v_wh_min then 'webhook_errors' else 'gateway_failures' end,
            r.wh_n, r.gw_n, r.first_at, r.last_at,
            pg_catalog.left(public.ops_redact(r.msg), 300))
    on conflict (tenant_id, provider) where resolved_at is null do nothing
    returning a.id into v_alert;
    if v_alert is null then
      continue;
    end if;

    select p.name into v_label from public.payment_providers p where p.key = r.provider;
    v_label := coalesce(v_label, r.provider);

    insert into public.notifications (target_tenant_id, target_role, type, severity, title, body,
                                      action_label, action_url, requires_ack, expires_at)
    values (r.tenant_id, 'owner', 'cobros', 'warning',
            'Problemas para cobrar con ' || v_label,
            case when r.wh_n >= v_wh_min
                 then v_label || ' devolvió ' || r.wh_n || ' errores en los últimos '
                      || (v_rules ->> 'window_minutes') || ' minutos al avisar cobros. '
                 else v_label || ' no respondió en ' || r.gw_n || ' intentos de cobro con tarjeta en los últimos '
                      || (v_rules ->> 'window_minutes') || ' minutos. '
            end
            || 'Revisá la conexión del medio o cobrá con otro mientras tanto. '
            || 'El medio sigue habilitado; el aviso se va solo cuando se normaliza.',
            'Ver medios de pago', '/configuracion?seccion=pagos', false, v_now + v_notif_ttl)
    returning id into v_notif;

    update public.payment_provider_alerts set notification_id = v_notif where id = v_alert;
    v_opened := v_opened + 1;
    v_alert := null;
  end loop;

  -- 2) Resolución: recuperado (éxito después del último error y 10 min sin
  --    errores) o 30 min sin errores.
  with done as (
    update public.payment_provider_alerts a
       set resolved_at = v_now,
           resolution = case when a.last_seen < v_now - v_window then 'quiet' else 'recovered' end
     where a.resolved_at is null
       and (a.last_seen < v_now - v_window
            or (a.last_seen < v_now - v_quiet
                and (exists (select 1 from public.webhook_events e
                              where e.tenant_id = a.tenant_id
                                and e.created_at > a.last_seen
                                and e.status = 'ok'
                                and public.payment_provider_alert_key(e.provider) = a.provider)
                     or exists (select 1 from public.card_payment_attempts c
                                 where c.tenant_id = a.tenant_id
                                   and c.created_at > a.last_seen
                                   and c.outcome = 'approved'
                                   and c.provider = a.provider))))
    returning a.notification_id
  ),
  expire as (
    update public.notifications n
       set expires_at = v_now
      from done d
     where n.id = d.notification_id
       and (n.expires_at is null or n.expires_at > v_now)
    returning n.id
  )
  select count(*)::int into v_resolved from done;

  -- 3) Incidente global: 2+ negocios con alarma abierta del mismo proveedor.
  for r in
    select a.provider,
           count(*)::int as tenants,
           max(a.last_seen) as last_at
      from public.payment_provider_alerts a
     where a.resolved_at is null
     group by a.provider
    having count(*) >= v_global_min
  loop
    perform public.ops_incident_upsert('webhook', 'provider_down:' || r.provider,
      case when r.tenants >= v_global_crit then 'critical' else 'high' end,
      r.tenants || ' negocios con fallas de ' || r.provider || ' en los últimos '
        || (v_rules ->> 'window_minutes') || ' minutos',
      -- count = negocios al abrir; después sólo refresca last_seen (0).
      null,
      case when exists (select 1 from public.ops_incidents i
                         where i.source = 'webhook' and i.key = 'provider_down:' || r.provider
                           and i.resolved_at is null and i.deleted_at is null)
           then 0 else r.tenants end,
      greatest(r.last_at, v_now));
    v_global := v_global + 1;
  end loop;

  update public.ops_incidents i
     set resolved_at = v_now
   where i.source = 'webhook'
     and i.key like 'provider\_down:%'
     and i.resolved_at is null and i.deleted_at is null
     and (select count(*) from public.payment_provider_alerts a
           where a.resolved_at is null
             and a.provider = pg_catalog.substr(i.key, 15)) < v_global_min;
  get diagnostics v_global_resolved = row_count;

  return jsonb_build_object(
    'opened', v_opened,
    'updated', v_updated,
    'resolved', v_resolved,
    'global_open', v_global,
    'global_resolved', v_global_resolved,
    'collected_at', v_now
  );
end;
$fn$;

comment on function public.payment_provider_alerts_collect() is
  'PAY-17 (ADR-293): abre, actualiza y resuelve las alarmas de proveedor de cobro caído por negocio (campana del dueño) y el incidente global provider_down:<proveedor> con 2+ negocios. Lo llama el job payment-provider-alerts cada 5 min.';

revoke all on function public.payment_provider_alerts_collect() from public, anon, authenticated;
grant execute on function public.payment_provider_alerts_collect() to service_role;

-- -----------------------------------------------------------------------------
-- D) Job (idempotente): cada 5 min, desfasado al minuto 3 (:03, :08, …) para
--    no coincidir con ops-collector (:01, :06, …). SQL puro, sin http.
-- -----------------------------------------------------------------------------
do $cron$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'payment-provider-alerts';
    perform cron.schedule('payment-provider-alerts', '3-58/5 * * * *',
                          'select public.payment_provider_alerts_collect()');
  end if;
end;
$cron$;
