-- OPS-34 (ADR-223): bajar el costo del job `catalog-stats-refresh`.
--
-- Antes: cada 30 min catalog_dedupe_stats_compute() recontaba todo el catálogo
-- maestro (catalog_items ~800k filas / ~1 GB de heap, catalog_offers ~950k) con
-- 8 subconsultas separadas (3 recorridos de catalog_items, 5 de catalog_offers):
-- ~55-65 s y unos 4 GB de lecturas por corrida, 48 veces por día, aunque el
-- catálogo sólo cambia cuando corre catalog_sync (semanal o a mano). Es carga de
-- IO real sobre la base que agotó su presupuesto de Disk IO el 2026-12-26
-- (ADR-201, OPS-57).
--
-- Ahora:
-- 1. catalog_dedupe_stats_refresh() (lo llama el cron) decide antes de contar,
--    leyendo sólo pg_stat_user_tables y catalog_sync_runs (costo ~0):
--      - sin caché                         -> calcula;
--      - el catálogo no cambió desde el último cálculo (suma de
--        n_tup_ins + n_tup_upd + n_tup_del de las 4 tablas fuente) -> no calcula;
--      - hay una corrida de catalog_sync en curso y el último cálculo tiene
--        menos de 6 h                      -> no calcula (no sumar IO a la sync);
--      - si no                             -> calcula.
--    Si se resetean las estadísticas, el contador no coincide y recalcula una
--    vez: el error posible es de más, nunca dejar la caché vieja para siempre.
-- 2. catalog_dedupe_stats_compute() (cálculo forzado; lo siguen usando los tests
--    y service_role) hace lo mismo en 3 recorridos: un agregado de
--    catalog_items, un agregado por tienda de catalog_offers del que salen los
--    totales, y el de ítems en varias tiendas. Mismo JSON de salida, exacto.
-- 3. catalog_dedupe_stats() (la RPC del panel) no cambia.
--
-- El cron sigue cada 30 min: con la guarda casi todas las corridas son un
-- SELECT a pg_stat, y la caché queda al día ≤30 min después de que termina
-- una sync. El job no hace http (no aplica la URL de platform_secrets, ADR-208).

alter table public.catalog_stats_cache
  add column if not exists source_changes bigint;

comment on column public.catalog_stats_cache.source_changes is
  'OPS-34: suma de n_tup_ins+n_tup_upd+n_tup_del de las tablas fuente al momento del cálculo; si no cambió, el cron no recalcula.';

-- Contador de modificaciones de las tablas fuente (estadísticas acumuladas de
-- Postgres; no lee las tablas).
create or replace function public.catalog_stats_source_changes()
returns bigint
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(sum(s.n_tup_ins + s.n_tup_upd + s.n_tup_del), 0)::bigint
    from pg_catalog.pg_stat_user_tables s
   where s.relid in ('public.catalog_items'::regclass,
                     'public.catalog_offers'::regclass,
                     'public.catalog_stores'::regclass,
                     'public.catalog_store_map'::regclass);
$function$;

revoke all on function public.catalog_stats_source_changes() from public, anon, authenticated;
grant execute on function public.catalog_stats_source_changes() to service_role;

-- Decisión pura (testeable sin depender de las estadísticas ni de otras
-- corridas): 'compute' o el motivo para no calcular.
create or replace function public.catalog_stats_refresh_decision(
  p_has_cache boolean,
  p_stored_changes bigint,
  p_current_changes bigint,
  p_sync_running boolean,
  p_cache_age interval
)
returns text
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select case
    when not coalesce(p_has_cache, false) then 'compute'
    when p_stored_changes is not distinct from p_current_changes then 'skip_unchanged'
    when coalesce(p_sync_running, false)
         and p_cache_age is not null
         and p_cache_age < interval '6 hours' then 'skip_sync_running'
    else 'compute'
  end;
$function$;

revoke all on function public.catalog_stats_refresh_decision(boolean, bigint, bigint, boolean, interval) from public, anon, authenticated;
grant execute on function public.catalog_stats_refresh_decision(boolean, bigint, bigint, boolean, interval) to service_role;

-- Cálculo forzado (cuerpo de 20261115300000, reescrito en 3 recorridos; mismas
-- claves y valores).
create or replace function public.catalog_dedupe_stats_compute()
returns jsonb
language plpgsql
volatile
security definer
set search_path to 'public', 'pg_temp'
set statement_timeout to '10min'
as $function$
declare
  v jsonb;
  v_changes bigint;
begin
  -- Antes de contar: lo que se modifique durante el cálculo vuelve a disparar
  -- el próximo.
  v_changes := public.catalog_stats_source_changes();

  with i as (
    select count(*) as items,
           count(*) filter (where store_scope = '') as globales,
           count(*) filter (where store_scope <> '') as por_tienda
      from catalog_items
  ), o as materialized (
    select store_key,
           count(*) as total,
           count(*) filter (where vendedor_key = '') as tienda,
           count(*) filter (where vendedor_key <> '') as vendedores,
           count(*) filter (where disponible) as disponibles
      from catalog_offers
     group by store_key
  )
  select jsonb_build_object(
    'items', (select items from i),
    'items_globales', (select globales from i),
    'items_por_tienda', (select por_tienda from i),
    'items_con_varias_tiendas', (select count(*) from (
        select item_id from catalog_offers where vendedor_key = ''
         group by item_id having count(*) > 1) m),
    'ofertas', (select coalesce(sum(total), 0)::bigint from o),
    'ofertas_tienda', (select coalesce(sum(tienda), 0)::bigint from o),
    'ofertas_vendedores', (select coalesce(sum(vendedores), 0)::bigint from o),
    'tiendas', coalesce((
      select jsonb_agg(jsonb_build_object(
               'key', s.key, 'name', s.name,
               'ofertas_tienda', coalesce(o.tienda, 0),
               'ofertas_vendedores', coalesce(o.vendedores, 0),
               'disponibles', coalesce(o.disponibles, 0),
               'en_catalogo', exists (select 1 from catalog_store_map m where m.store_key = s.key))
             order by s.name)
        from catalog_stores s
        left join o on o.store_key = s.key), '[]'::jsonb)
  ) into v;

  insert into public.catalog_stats_cache (id, stats, computed_at, source_changes)
  values (1, v, now(), v_changes)
  on conflict (id) do update
    set stats = excluded.stats,
        computed_at = excluded.computed_at,
        source_changes = excluded.source_changes;
  return v;
end;
$function$;

revoke all on function public.catalog_dedupe_stats_compute() from public, anon, authenticated;
grant execute on function public.catalog_dedupe_stats_compute() to service_role;

-- Entrada del cron: decide y, sólo si hace falta, calcula.
create or replace function public.catalog_dedupe_stats_refresh()
returns jsonb
language plpgsql
volatile
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_cache public.catalog_stats_cache%rowtype;
  v_current bigint;
  v_running boolean;
  v_decision text;
begin
  select * into v_cache from public.catalog_stats_cache where id = 1;
  v_current := public.catalog_stats_source_changes();
  select exists (select 1 from public.catalog_sync_runs r where r.status = 'running')
    into v_running;

  v_decision := public.catalog_stats_refresh_decision(
    v_cache.id is not null,
    v_cache.source_changes,
    v_current,
    v_running,
    now() - v_cache.computed_at
  );

  if v_decision = 'compute' then
    perform public.catalog_dedupe_stats_compute();
  end if;

  return jsonb_build_object('action', v_decision, 'sync_running', v_running);
end;
$function$;

revoke all on function public.catalog_dedupe_stats_refresh() from public, anon, authenticated;
grant execute on function public.catalog_dedupe_stats_refresh() to service_role;

-- Reprogramar el job (idempotente) para que llame a la guarda.
do $cron$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'catalog-stats-refresh';
    perform cron.schedule('catalog-stats-refresh', '*/30 * * * *', 'select public.catalog_dedupe_stats_refresh()');
  end if;
end;
$cron$;
