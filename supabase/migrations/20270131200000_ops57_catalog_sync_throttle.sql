-- =============================================================================
-- 20270131200000_ops57_catalog_sync_throttle  (OPS-57 · ADR-201)
-- =============================================================================
-- Incidente 2026-12-26: una lectura COMPLETA de catalog_sync agotó el Disk IO
-- budget de la base (~8 h de 503 en PostgREST, timeouts de Auth y de pg_cron).
-- Causa principal: catalog_sync_upsert_catalog reescribía TODAS las ofertas
-- recibidas (ON CONFLICT DO UPDATE sin WHERE; feed_seen_at / last_seen_at
-- cambian siempre), así que cada oferta igual generaba una versión nueva de la
-- fila, WAL y entradas en los 3 índices (fillfactor 100 → sin HOT). Los
-- contadores sólo mostraban las que cambiaban de verdad.
--
-- Esta migración (aditiva, sin reescribir tablas grandes):
--   1) catalog_sync_upsert_catalog: no escribe una oferta igual (WHERE ... IS
--      DISTINCT FROM). En una COMPLETA sólo toca la marca feed_seen_at (la
--      necesita el cierre) y una sola vez por corrida. Devuelve
--      filas_escritas (tope de escrituras de la Edge).
--   2) catalog_sync_config: freno configurable (filas por lote, pausa entre
--      lotes, tope de filas escritas por invocación, umbral de lote lento) y
--      ventana horaria de las COMPLETAS automáticas (por defecto 02–07 h AR).
--   3) catalog_sync_runs.pause_reason: 'window' (fuera de ventana, la reanuda
--      sola catalog_sync_tick), 'health' (freno por salud: la reanuda el staff)
--      o 'staff_resume' (el staff la reanudó: ya no se le aplica la ventana).
--   4) catalog_sync_tick: aplica la ventana; internal_catalog_sync_control
--      anota pause_reason.
--   5) fillfactor 90 en catalog_items / catalog_offers: deja lugar en cada
--      página para que las próximas actualizaciones sean HOT (sin tocar
--      índices). Sólo metadatos: NO reescribe la tabla; aplica a páginas
--      nuevas y al espacio que libera el vacuum.
--
-- Seguridad de aplicación con la base en uso: sólo ALTER de metadatos (columnas
-- con default constante en tablas de 1 fila / chicas, reloptions) y CREATE OR
-- REPLACE de funciones. Sin UPDATE masivo ni índices nuevos. Locks: ACCESS
-- EXCLUSIVE breve sobre catalog_sync_config y catalog_sync_runs (tablas chicas)
-- y SHARE UPDATE EXCLUSIVE sobre catalog_items / catalog_offers (no bloquea
-- lecturas ni escrituras; sí espera a un VACUUM/DDL en curso). lock_timeout de
-- 5 s para que falle en vez de quedar en cola: si falla, reintentar.
--
-- Orden de deploy: esta migración ANTES que la Edge catalog_sync. La Edge
-- vieja sigue funcionando con esta migración (sólo ignora lo nuevo).
-- =============================================================================

set lock_timeout = '5s';

-- -----------------------------------------------------------------------------
-- 1) Freno y ventana en catalog_sync_config (fila única)
-- -----------------------------------------------------------------------------
alter table public.catalog_sync_config
  add column if not exists batch_rows integer not null default 500
    check (batch_rows between 50 and 5000),
  add column if not exists batch_pause_ms integer not null default 2000
    check (batch_pause_ms between 0 and 30000),
  add column if not exists max_rows_per_invocation integer not null default 10000
    check (max_rows_per_invocation between 500 and 500000),
  add column if not exists slow_batch_seconds integer not null default 20
    check (slow_batch_seconds between 5 and 120),
  add column if not exists full_window_enabled boolean not null default true,
  add column if not exists full_window_start smallint not null default 2
    check (full_window_start between 0 and 23),
  add column if not exists full_window_end smallint not null default 7
    check (full_window_end between 0 and 23);

comment on column public.catalog_sync_config.batch_rows is
  'OPS-57: filas por llamada a catalog_sync_upsert_catalog (cada producto cuenta 1 + sus ofertas; máx. 50 productos).';
comment on column public.catalog_sync_config.batch_pause_ms is
  'OPS-57: pausa entre lotes (ms) de la Edge catalog_sync, lectura y cierre.';
comment on column public.catalog_sync_config.max_rows_per_invocation is
  'OPS-57: tope de filas escritas de verdad por invocación (~1 por minuto). Al llegar, la tanda termina.';
comment on column public.catalog_sync_config.slow_batch_seconds is
  'OPS-57: un lote que tarda más (o da timeout / 503) auto-pausa la corrida (pause_reason = health).';
comment on column public.catalog_sync_config.full_window_enabled is
  'OPS-57: las corridas COMPLETAS automáticas (trigger cron) sólo avanzan dentro de la ventana; las manuales no.';
comment on column public.catalog_sync_config.full_window_start is
  'OPS-57: hora de inicio de la ventana (hora Argentina, inclusive).';
comment on column public.catalog_sync_config.full_window_end is
  'OPS-57: hora de fin de la ventana (hora Argentina, exclusiva; si es menor que el inicio cruza la medianoche; igual = todo el día).';

-- -----------------------------------------------------------------------------
-- 2) Motivo de la pausa
-- -----------------------------------------------------------------------------
alter table public.catalog_sync_runs
  add column if not exists pause_reason text
    check (pause_reason in ('window', 'health', 'staff_resume'));

comment on column public.catalog_sync_runs.pause_reason is
  'OPS-57: window = fuera de la ventana de completas automáticas (la reanuda catalog_sync_tick); '
  'health = freno por salud de la base (la reanuda el staff); staff_resume = el staff la reanudó '
  '(ya no se le aplica la ventana); null = pausa manual o nunca pausada.';

-- -----------------------------------------------------------------------------
-- 3) Espacio libre para actualizaciones HOT (sólo metadatos, no reescribe)
-- -----------------------------------------------------------------------------
alter table public.catalog_offers set (fillfactor = 90);
alter table public.catalog_items set (fillfactor = 90);

-- -----------------------------------------------------------------------------
-- 4) Upsert del feed maestro sin reescribir lo que no cambió
-- -----------------------------------------------------------------------------
-- Misma firma y contrato que 20261115200000 (ADR-118) + filas_escritas.
create or replace function public.catalog_sync_upsert_catalog(
  p_run uuid,
  p_items jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_started timestamptz;
  v_recibidos integer := 0;
  v_nuevos integer := 0;
  v_actualizados integer := 0;
  v_n integer;
  v_a integer;
  v_of_in integer := 0;
  v_of_nuevas integer := 0;
  v_of_act integer := 0;
  v_falt integer := 0;
  v_por_tienda jsonb;
  -- OPS-57: lectura completa (hace falta marcar feed_seen_at) y filas escritas.
  v_full boolean;
  v_escritas integer := 0;
  v_of_escritas integer := 0;
begin
  select started_at, coalesce((feed ->> 'full')::boolean, force_full, false)
    into v_started, v_full
    from catalog_sync_runs where id = p_run;
  if v_started is null then
    raise exception 'run_not_found';
  end if;

  create temporary table if not exists _sync_items (
    item_id bigint, ean text, scope text, codigo text, titulo text, descripcion text, marca text,
    categoria_path text, atributos jsonb, medidas jsonb, foto_url text, fotos jsonb, fuentes jsonb,
    feed_updated_at timestamptz, ofertas jsonb
  ) on commit drop;
  truncate _sync_items;

  insert into _sync_items
  select distinct on (k.ean, k.scope, k.codigo)
         null::bigint, k.ean, k.scope, k.codigo, left(btrim(r.titulo), 160), nullif(btrim(r.descripcion), ''),
         nullif(btrim(r.marca), ''), nullif(btrim(r.categoria_path), ''),
         case when jsonb_typeof(r.atributos) = 'array' and jsonb_array_length(r.atributos) > 0 then r.atributos end,
         case when jsonb_typeof(r.medidas) = 'object' and r.medidas <> '{}'::jsonb then r.medidas end,
         nullif(btrim(r.foto_url), ''),
         case when jsonb_typeof(r.fotos) = 'array' and jsonb_array_length(r.fotos) > 0 then r.fotos end,
         r.fuentes, r.feed_updated_at,
         case when jsonb_typeof(r.ofertas) = 'array' then r.ofertas else '[]'::jsonb end
    from jsonb_to_recordset(coalesce(p_items, '[]'::jsonb)) as r(
           ean text, scope text, codigo_tienda text, titulo text, descripcion text, marca text,
           categoria_path text, atributos jsonb, medidas jsonb, foto_url text, fotos jsonb, fuentes jsonb,
           feed_updated_at timestamptz, ofertas jsonb)
   cross join lateral (
     select case
              when nullif(btrim(r.ean), '') is null then null
              when coalesce(btrim(r.scope), '') = '' then catalog_item_ean(r.ean)
              else btrim(r.ean)
            end as ean,
            upper(coalesce(btrim(r.scope), '')) as scope,
            case when nullif(btrim(r.ean), '') is null then nullif(btrim(r.codigo_tienda), '') end as codigo
   ) k
   where nullif(btrim(r.titulo), '') is not null
     and (k.ean is not null or (k.scope <> '' and k.codigo is not null))
   order by k.ean, k.scope, k.codigo, r.feed_updated_at desc nulls last;

  get diagnostics v_recibidos = row_count;

  -- Con EAN (o código de tienda en el ean): identidad (ean, store_scope).
  with up as (
    insert into catalog_items as ci (ean, store_scope, titulo, descripcion, marca, categoria_path,
                                     atributos, medidas, foto_url, fotos, fuentes, feed_updated_at)
    select ean, scope, titulo, descripcion, marca, categoria_path, atributos, medidas, foto_url,
           fotos, fuentes, feed_updated_at
      from _sync_items
     where ean is not null
    on conflict (ean, store_scope) do update
       set titulo = excluded.titulo,
           descripcion = excluded.descripcion,
           marca = excluded.marca,
           categoria_path = excluded.categoria_path,
           atributos = excluded.atributos,
           medidas = excluded.medidas,
           foto_url = excluded.foto_url,
           fotos = excluded.fotos,
           fuentes = excluded.fuentes,
           feed_updated_at = excluded.feed_updated_at
     where (ci.titulo, ci.descripcion, ci.marca, ci.categoria_path, ci.atributos, ci.medidas,
            ci.foto_url, ci.fotos)
           is distinct from
           (excluded.titulo, excluded.descripcion, excluded.marca, excluded.categoria_path,
            excluded.atributos, excluded.medidas, excluded.foto_url, excluded.fotos)
    returning (xmax = 0) as inserted
  )
  select count(*) filter (where inserted), count(*) filter (where not inserted)
    into v_n, v_a
    from up;
  v_nuevos := v_nuevos + coalesce(v_n, 0);
  v_actualizados := v_actualizados + coalesce(v_a, 0);
  v_escritas := v_escritas + coalesce(v_n, 0) + coalesce(v_a, 0);

  -- Sin EAN: identidad (store_scope, codigo_tienda) (único parcial where ean is null).
  with up as (
    insert into catalog_items as ci (ean, store_scope, codigo_tienda, titulo, descripcion, marca,
                                     categoria_path, atributos, medidas, foto_url, fotos, fuentes,
                                     feed_updated_at)
    select null, scope, codigo, titulo, descripcion, marca, categoria_path, atributos, medidas,
           foto_url, fotos, fuentes, feed_updated_at
      from _sync_items
     where ean is null
    on conflict (store_scope, codigo_tienda) where ean is null do update
       set titulo = excluded.titulo,
           descripcion = excluded.descripcion,
           marca = excluded.marca,
           categoria_path = excluded.categoria_path,
           atributos = excluded.atributos,
           medidas = excluded.medidas,
           foto_url = excluded.foto_url,
           fotos = excluded.fotos,
           fuentes = excluded.fuentes,
           feed_updated_at = excluded.feed_updated_at
     where (ci.titulo, ci.descripcion, ci.marca, ci.categoria_path, ci.atributos, ci.medidas,
            ci.foto_url, ci.fotos)
           is distinct from
           (excluded.titulo, excluded.descripcion, excluded.marca, excluded.categoria_path,
            excluded.atributos, excluded.medidas, excluded.foto_url, excluded.fotos)
    returning (xmax = 0) as inserted
  )
  select count(*) filter (where inserted), count(*) filter (where not inserted)
    into v_n, v_a
    from up;
  v_nuevos := v_nuevos + coalesce(v_n, 0);
  v_actualizados := v_actualizados + coalesce(v_a, 0);
  v_escritas := v_escritas + coalesce(v_n, 0) + coalesce(v_a, 0);

  update _sync_items s set item_id = i.id
    from catalog_items i
   where s.ean is not null and i.ean = s.ean and i.store_scope = s.scope;
  update _sync_items s set item_id = i.id
    from catalog_items i
   where s.ean is null and i.ean is null and i.store_scope = s.scope and i.codigo_tienda = s.codigo;

  create temporary table if not exists _sync_offers (
    item_id bigint, store_key text, vendedor_key text, vendedor text, ean_origen text,
    id_origen text, precio numeric, precio_lista numeric, disponible boolean, estado text,
    url text, first_seen_at timestamptz, last_seen_at timestamptz
  ) on commit drop;
  truncate _sync_offers;

  insert into _sync_offers
  select distinct on (x.store_key, s.item_id, x.vendedor_key)
         s.item_id, x.store_key, x.vendedor_key, x.vendedor, x.ean_origen, x.id_origen,
         x.precio, x.precio_lista, x.disponible, x.estado, x.url, x.first_seen_at, x.last_seen_at
    from _sync_items s
   cross join lateral (
     select upper(btrim(o.store_key)) as store_key,
            coalesce(btrim(o.vendedor_key), '') as vendedor_key,
            case when coalesce(btrim(o.vendedor_key), '') = '' then null else nullif(btrim(o.vendedor), '') end as vendedor,
            coalesce(nullif(btrim(o.ean_origen), ''), s.ean) as ean_origen,
            nullif(btrim(o.id_origen), '') as id_origen,
            case when o.precio >= 0 and o.precio < 1e10 then round(o.precio, 2) end as precio,
            case when o.precio_lista >= 0 and o.precio_lista < 1e10 then round(o.precio_lista, 2) end as precio_lista,
            coalesce(o.disponible, false) as disponible,
            nullif(btrim(o.estado), '') as estado,
            nullif(btrim(o.url), '') as url,
            o.first_seen_at, o.last_seen_at
       from jsonb_to_recordset(s.ofertas) as o(
              store_key text, vendedor_key text, vendedor text, ean_origen text, id_origen text,
              precio numeric, precio_lista numeric, disponible boolean, estado text, url text,
              first_seen_at timestamptz, last_seen_at timestamptz)
   ) x
    join catalog_stores cs on cs.key = x.store_key
   where s.item_id is not null
   order by x.store_key, s.item_id, x.vendedor_key, x.disponible desc, coalesce(nullif(x.precio, 0), 1e15);

  get diagnostics v_of_in = row_count;

  select count(*) into v_falt from _sync_offers where not disponible and coalesce(estado, '') like 'FALTANTE%';

  with up as (
    insert into catalog_offers as co (item_id, store_key, vendedor_key, vendedor, ean_origen, id_origen,
                                      precio, precio_lista, disponible, estado, url, first_seen_at,
                                      last_seen_at, feed_seen_at)
    select item_id, store_key, vendedor_key, vendedor, ean_origen, id_origen, precio, precio_lista,
           disponible, estado, url, first_seen_at, last_seen_at, v_started
      from _sync_offers
    on conflict (store_key, item_id, vendedor_key) do update
       set vendedor = excluded.vendedor,
           ean_origen = excluded.ean_origen,
           id_origen = excluded.id_origen,
           precio = excluded.precio,
           precio_lista = excluded.precio_lista,
           disponible = excluded.disponible,
           estado = excluded.estado,
           url = excluded.url,
           first_seen_at = coalesce(co.first_seen_at, excluded.first_seen_at),
           last_seen_at = coalesce(excluded.last_seen_at, co.last_seen_at),
           feed_seen_at = excluded.feed_seen_at,
           updated_at = case
             when (co.precio, co.precio_lista, co.disponible, co.estado, co.url, co.vendedor,
                   co.ean_origen, co.id_origen)
                  is distinct from
                  (excluded.precio, excluded.precio_lista, excluded.disponible, excluded.estado,
                   excluded.url, excluded.vendedor, excluded.ean_origen, excluded.id_origen)
             then now() else co.updated_at end
     -- OPS-57: una oferta igual NO se reescribe (antes cada oferta recibida
     -- generaba una versión nueva de la fila por feed_seen_at / last_seen_at:
     -- ~1M de filas reescritas en una completa). Se escribe si cambió un dato,
     -- si falta una fecha de primera/última vista, o en una lectura COMPLETA
     -- si todavía no tiene la marca de esta corrida (la necesita el cierre para
     -- marcar faltantes). Reprocesar una página ya guardada no escribe nada.
     where (co.precio, co.precio_lista, co.disponible, co.estado, co.url, co.vendedor,
            co.ean_origen, co.id_origen)
           is distinct from
           (excluded.precio, excluded.precio_lista, excluded.disponible, excluded.estado,
            excluded.url, excluded.vendedor, excluded.ean_origen, excluded.id_origen)
        or (v_full and co.feed_seen_at is distinct from excluded.feed_seen_at)
        or (co.first_seen_at is null and excluded.first_seen_at is not null)
        or (co.last_seen_at is null and excluded.last_seen_at is not null)
    returning co.store_key, (xmax = 0) as inserted, (co.updated_at = now()) as changed
  ), agg as (
    select up.store_key,
           count(*) filter (where up.inserted) as nuevas,
           count(*) filter (where not up.inserted and up.changed) as actualizadas,
           count(*) as escritas
      from up group by up.store_key
  ), falt as (
    select so.store_key, count(*) as faltantes
      from _sync_offers so
     where not so.disponible and coalesce(so.estado, '') like 'FALTANTE%'
     group by so.store_key
  )
  select coalesce(sum(a.nuevas), 0), coalesce(sum(a.actualizadas), 0), coalesce(sum(a.escritas), 0),
         coalesce(jsonb_object_agg(coalesce(a.store_key, f.store_key), jsonb_build_object(
           'nuevas', coalesce(a.nuevas, 0), 'actualizadas', coalesce(a.actualizadas, 0),
           'faltantes', coalesce(f.faltantes, 0))), '{}'::jsonb)
    into v_of_nuevas, v_of_act, v_of_escritas, v_por_tienda
    from agg a
    full join falt f on f.store_key = a.store_key;

  return jsonb_build_object(
    'recibidos', v_recibidos,
    'nuevos', coalesce(v_nuevos, 0),
    'actualizados', coalesce(v_actualizados, 0),
    'ofertas', v_of_in,
    'ofertas_nuevas', coalesce(v_of_nuevas, 0),
    'ofertas_actualizadas', coalesce(v_of_act, 0),
    'faltantes', coalesce(v_falt, 0),
    'por_tienda', coalesce(v_por_tienda, '{}'::jsonb),
    -- OPS-57: filas de catalog_items + catalog_offers escritas de verdad
    -- (nuevas, cambiadas o con la marca de la completa). La Edge lo usa para
    -- el tope de escrituras por invocación.
    'filas_escritas', v_escritas + coalesce(v_of_escritas, 0)
  );
end;
$function$;

-- -----------------------------------------------------------------------------
-- 5) Ventana horaria de las completas automáticas en el tick
-- -----------------------------------------------------------------------------
-- Igual que 20261111400000 (ADR-113) + la ventana: fuera de ella, la corrida
-- COMPLETA automática abierta queda pausada (pause_reason = 'window'; una
-- pausada no vence por el timeout de 12 h) y la Edge corta en la página
-- siguiente; dentro (o con la ventana apagada) se reanuda sola. No toca las
-- manuales, las incrementales ni las que el staff reanudó a mano.
-- Espejo TS: supabase/functions/_shared/catalogSyncThrottle.ts (inWindow).
create or replace function public.catalog_sync_tick()
returns boolean
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  c catalog_sync_config;
  v_full boolean;
  v_run uuid;
  w catalog_sync_config;
  v_hour integer := extract(hour from (now() at time zone 'America/Argentina/Buenos_Aires'))::integer;
  v_open boolean;
begin
  -- Fila única: si otro tick la tiene, éste no hace nada con la agenda.
  select * into c from catalog_sync_config where id for update skip locked;
  if found then
    if catalog_sync_due() then
      if exists (select 1 from catalog_sync_runs where status = 'running') then
        update catalog_sync_config
           set last_check_at = now(), last_auto_at = now(),
               last_auto_note = 'Salteada: había una corrida abierta (en curso o pausada).'
         where id;
      else
        v_full := c.run_kind = 'full'
                  or (c.full_every is not null and c.auto_runs_since_full + 1 >= c.full_every);
        v_run := catalog_sync_enqueue('cron', null, v_full);
        update catalog_sync_config
           set last_check_at = now(), last_auto_at = now(), last_auto_run = v_run, last_auto_note = null,
               auto_runs_since_full = case when v_full then 0 else auto_runs_since_full + 1 end
         where id;
      end if;
    else
      update catalog_sync_config set last_check_at = now() where id;
    end if;
  end if;

  -- OPS-57: ventana de las completas automáticas.
  select * into w from catalog_sync_config where id;
  v_open := not coalesce(w.full_window_enabled, false)
            or w.full_window_start = w.full_window_end
            or (w.full_window_start < w.full_window_end
                and v_hour >= w.full_window_start and v_hour < w.full_window_end)
            or (w.full_window_start > w.full_window_end
                and (v_hour >= w.full_window_start or v_hour < w.full_window_end));
  if v_open then
    update catalog_sync_runs
       set paused_at = null, resumed_at = now(), pause_reason = null, last_error = null
     where status = 'running'
       and paused_at is not null
       and pause_reason = 'window';
  else
    update catalog_sync_runs
       set paused_at = now(), pause_reason = 'window',
           last_error = format('En espera: las completas automáticas corren de %s a %s h (hora Argentina).',
                               w.full_window_start, w.full_window_end)
     where status = 'running'
       and paused_at is null
       and trigger = 'cron'
       and (force_full or coalesce((feed ->> 'full')::boolean, false))
       and pause_reason is distinct from 'staff_resume';
  end if;

  return catalog_sync_any_due();
end;
$function$;

-- -----------------------------------------------------------------------------
-- 6) Pausar / reanudar / cancelar: anota pause_reason
-- -----------------------------------------------------------------------------
-- Igual que 20261111400000 (ADR-113) + pause_reason. Reanudar a mano marca
-- 'staff_resume': la ventana ya no la vuelve a pausar (el staff decide).
create or replace function public.internal_catalog_sync_control(p_run uuid, p_action text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_row catalog_sync_runs;
begin
  perform catalog_sync_assert_admin();

  if p_action = 'pause' then
    -- El lease se respeta: la tanda en curso termina su página y se detiene.
    update catalog_sync_runs set paused_at = now(), pause_reason = null
     where id = p_run and status = 'running' and paused_at is null
    returning * into v_row;
  elsif p_action = 'resume' then
    update catalog_sync_runs set paused_at = null, resumed_at = now(), pause_reason = 'staff_resume'
     where id = p_run and status = 'running' and paused_at is not null
    returning * into v_row;
  elsif p_action = 'cancel' then
    update catalog_sync_runs
       set status = 'cancelled', finished_at = now(), paused_at = null, locked_until = null,
           current_store = null, last_error = coalesce(last_error, 'Cancelada desde el panel interno.')
     where id = p_run and status = 'running'
    returning * into v_row;
  else
    raise exception 'invalid_action' using errcode = '22023';
  end if;

  if v_row.id is null then
    raise exception 'run_not_open' using errcode = 'P0002';
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (null, auth.uid(), 'catalog_sync_runs', p_run,
          case p_action when 'pause' then 'catalog_sync_paused'
                        when 'resume' then 'catalog_sync_resumed'
                        else 'catalog_sync_cancelled' end,
          jsonb_build_object('run_id', p_run, 'status', v_row.status, 'paused_at', v_row.paused_at,
                             'pause_reason', v_row.pause_reason,
                             'nuevos', v_row.nuevos, 'actualizados', v_row.actualizados));

  return jsonb_build_object('id', v_row.id, 'status', v_row.status, 'paused_at', v_row.paused_at);
end;
$function$;

-- Permisos: CREATE OR REPLACE conserva los grants de 20261111400000 y
-- 20261115200000 (misma firma). Se reafirman por si acaso.
revoke all on function public.catalog_sync_upsert_catalog(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.catalog_sync_upsert_catalog(uuid, jsonb) to service_role;

reset lock_timeout;
