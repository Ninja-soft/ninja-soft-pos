-- =============================================================================
-- 20270209170000_ops67_catalog_close_any  (OPS-67 · ADR-281)
--
-- catalog_sync_close_store_batch (20261115200000, ADR-118) marca faltantes con
--   update catalog_offers o ... from _close_page c where c.stale and o.id = c.id
-- _close_page es una tabla temporal sin estadísticas: el planner supone vieja
-- la mitad de la página (6.784 de las 13.568 filas que estima por tamaño para
-- un lote de 20.000), aunque en una completa normal casi todas las ofertas
-- vinieron en el feed. En explain-hot (seed-perf, 400k ofertas), con un
-- lote de 20.000 y 500 viejas elige un hash join con seq scan de las 400k
-- ofertas (112 ms de los 116 ms del lote); en prod la tabla es 3 veces más
-- grande (1,2 M filas, 500 MB). Con `o.id = any (array(select ...))` el plan es
-- un index scan del PK por cada id viejo: 8,6 ms (lote completo: 42 ms).
-- Detalle: docs/perf/explain-rpc-calientes-2026-12-30.md §9.
--
-- Mismo contrato, firma y resultado; sólo cambia esa sentencia. CREATE OR
-- REPLACE conserva los grants (service_role), se reafirman igual.
-- =============================================================================

create or replace function public.catalog_sync_close_store_batch(
  p_run uuid,
  p_store text,
  p_full boolean,
  p_after_item bigint default null,
  p_after_vendor text default null,
  p_limit integer default 20000,
  p_counted bigint default 0
)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_started timestamptz;
  v_store text := upper(btrim(coalesce(p_store, '')));
  v_limit integer := least(greatest(coalesce(p_limit, 20000), 100), 50000);
  v_filas integer;
  v_contadas integer;
  v_marcados integer := 0;
  v_last_item bigint;
  v_last_vendor text;
  v_done boolean;
begin
  select started_at into v_started from catalog_sync_runs where id = p_run;
  if v_started is null then
    raise exception 'run_not_found';
  end if;

  create temporary table if not exists _close_page (
    id bigint, item_id bigint, vendedor_key text, stale boolean
  ) on commit drop;
  truncate _close_page;

  insert into _close_page
  select o.id, o.item_id, o.vendedor_key,
         (o.feed_seen_at is null or o.feed_seen_at < v_started)
           and (o.disponible or coalesce(o.estado, '') not like 'FALTANTE%')
    from catalog_offers o
   where o.store_key = v_store
     and (o.item_id, o.vendedor_key) > (coalesce(p_after_item, -1), coalesce(p_after_vendor, ''))
   order by o.item_id, o.vendedor_key
   limit v_limit;
  get diagnostics v_filas = row_count;

  select count(*) filter (where vendedor_key = '') into v_contadas from _close_page;
  select item_id, vendedor_key into v_last_item, v_last_vendor
    from _close_page order by item_id desc, vendedor_key desc limit 1;

  if coalesce(p_full, false) then
    -- OPS-67: por id = any(array) y no con join a _close_page (temporal, sin
    -- estadísticas: el planner suponía vieja la mitad de la página y con
    -- 20.000 filas elegía un hash join con seq scan de todo catalog_offers).
    update catalog_offers o
       set disponible = false, estado = 'FALTANTE_EN_FEED', updated_at = now()
     where o.id = any (array(select c.id from _close_page c where c.stale));
    get diagnostics v_marcados = row_count;
  end if;

  v_done := v_filas < v_limit;
  if v_done then
    update catalog_stores
       set product_count = greatest(coalesce(p_counted, 0), 0) + v_contadas, last_import_at = now()
     where key = v_store;
  end if;

  return jsonb_build_object(
    'filas', v_filas,
    'contadas', v_contadas,
    'marcados', v_marcados,
    'last_item', v_last_item,
    'last_vendor', v_last_vendor,
    'done', v_done
  );
end;
$function$;

revoke all on function public.catalog_sync_close_store_batch(uuid, text, boolean, bigint, text, integer, bigint)
  from public, anon, authenticated;
grant execute on function public.catalog_sync_close_store_batch(uuid, text, boolean, bigint, text, integer, bigint)
  to service_role;
