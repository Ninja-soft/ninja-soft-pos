-- =============================================================================
-- 20270209120000_ops62_catalog_search_prefijo  (OPS-62 · ADR-274)
--
-- catalog_search con 1 o 2 caracteres hacía un seq scan del catálogo global:
-- "titulo ilike '%co%'" no tiene trigramas completos y el GIN
-- catalog_items_titulo_trgm_idx no entra. En prod (~1M catalog_items, 1,3 GB
-- de heap) la RPC tenía media de 790 ms y máximo de 1,49 s
-- (docs/perf/explain-rpc-calientes-2026-12-30.md, H1).
--
-- Cambio (decisión de producto: las búsquedas cortas siguen funcionando):
--   * Índice btree catalog_items_titulo_lower_prefix_idx sobre
--     lower(titulo) text_pattern_ops (compara por bytes, así sirve para LIKE
--     con prefijo aunque la base no use collation C).
--   * catalog_search con 1 o 2 caracteres busca por PREFIJO del título
--     ("lower(titulo) like 'co%'"), no por substring. Con 3 o más caracteres
--     sigue el camino trigram ("titulo ilike '%coca%'") sin cambios. EAN y
--     código de la tienda, sin cambios. Mismo orden (disponibles primero,
--     título, id) y mismo límite / offset. El orden y la página se resuelven
--     sobre los candidatos (que ya traen el título) y la ficha completa se
--     lee sólo para las filas de la página (antes se juntaba catalog_items
--     entero con todos los candidatos para ordenar).
--   * Sin texto: el camino rápido de 20261115100000, sin cambios.
--
-- Última definición previa: 20261115200000_catalogo_sin_ean (misma firma y
-- mismo retorno → create or replace). Los bloques nuevos van marcados OPS-62.
--
-- Producción: el índice se construye dentro de la transacción de la migración
-- (sin CONCURRENTLY) y toma un lock SHARE sobre catalog_items: bloquea las
-- escrituras del sync de Tiendita mientras dura (lecturas sí). Para evitarlo,
-- correr antes la línea de scripts/prod-indexes-concurrently.sql (OPS-62) y
-- esta migración lo encuentra hecho ("if not exists").
-- =============================================================================

create index if not exists catalog_items_titulo_lower_prefix_idx
  on public.catalog_items (lower(titulo) text_pattern_ops);

comment on index public.catalog_items_titulo_lower_prefix_idx is
  'OPS-62 (ADR-274): búsqueda por prefijo de catalog_search con 1 o 2 caracteres.';

create or replace function public.catalog_search(
  p_catalog_id uuid,
  p_query text default '',
  p_limit integer default 30,
  p_offset integer default 0
)
returns table (
  catalog_product_id bigint,
  store_key text,
  ean text,
  titulo text,
  precio numeric,
  precio_lista numeric,
  marca text,
  categoria_path text,
  foto_url text,
  disponible boolean,
  descripcion text,
  atributos jsonb,
  codigo_tienda text,
  medidas jsonb
)
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_dedupe boolean;
  v_limit  integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_q      text := btrim(coalesce(p_query, ''));
  v_like   text;
  v_stores text[];
  v_eans   text[];
  v_title  text;  -- OPS-62: condición sobre el título según el largo
begin
  if not (select internal_scope()) then
    if not exists (
      select 1 from tenant_catalog_purchases tcp
        join catalogs c on c.id = tcp.catalog_id
       where tcp.catalog_id = p_catalog_id
         and tcp.tenant_id = (select current_tenant_id())
         and c.is_active
    ) then
      raise exception 'forbidden';
    end if;
  end if;

  select c.dedupe_by_ean into v_dedupe from catalogs c where c.id = p_catalog_id;
  if v_dedupe is null then
    raise exception 'catalog_not_found';
  end if;

  v_stores := catalog_store_keys(p_catalog_id);

  -- Sin texto: camino rápido de 20261115100000_tiendita_destacados_rapidos
  -- (sin cambios): las publicaciones disponibles más recientes, por el índice
  -- (item_id, store_key) hacia atrás; el limit corta temprano.
  if v_q = '' then
    return query
    with picked as (
      select distinct on (o.item_id, case when v_dedupe then 0::bigint else o.id end)
             o.id as offer_id, o.item_id, o.store_key, o.precio, o.precio_lista,
             o.disponible
        from catalog_offers o
       where o.store_key = any (v_stores)
         and o.vendedor_key = ''
         and o.disponible
       order by o.item_id desc,
                case when v_dedupe then 0::bigint else o.id end,
                o.updated_at desc, o.id desc
       limit v_limit offset v_offset
    )
    select p.offer_id, p.store_key,
           case when catalog_item_has_ean(i.ean) then i.ean end,
           i.titulo, p.precio, p.precio_lista, i.marca,
           i.categoria_path, i.foto_url, p.disponible, i.descripcion,
           catalog_item_attributes(i.atributos, i.medidas),
           case when catalog_item_has_ean(i.ean) then null else catalog_item_ref_code(i.ean, i.codigo_tienda) end,
           i.medidas
      from picked p
      join catalog_items i on i.id = p.item_id
     order by i.titulo, p.offer_id;
    return;
  end if;

  -- OPS-62 (ADR-274): con 1 o 2 caracteres no hay trigramas completos y el
  -- GIN no entra; se busca por prefijo del título con el btree
  -- text_pattern_ops sobre lower(titulo). Con 3 o más, substring por trigram.
  if char_length(v_q) < 3 then
    v_like  := lower(replace(replace(v_q, '%', '\%'), '_', '\_')) || '%';
    v_title := 'lower(i.titulo) like $2';
  else
    v_like  := '%' || replace(replace(v_q, '%', '\%'), '_', '\_') || '%';
    v_title := 'i.titulo ilike $2';
  end if;
  -- /OPS-62
  v_eans := array_remove(array[v_q, catalog_normalize_gtin(v_q)], null);

  -- EXECUTE ... USING: se planifica con los valores reales ("titulo ilike" usa
  -- el trigram, "lower(titulo) like 'co%'" el btree de prefijo, "ean = any" la
  -- unique (ean, store_scope) y el código de la tienda la unique parcial
  -- (store_scope, codigo_tienda) where ean is null). v_title es una de las dos
  -- constantes de arriba: nada del usuario entra al texto de la consulta.
  return query execute format(
    $q$
    with cand as (
      select o.id as offer_id, o.item_id, o.store_key, o.precio, o.precio_lista,
             o.disponible, o.updated_at as o_upd, i.titulo  -- OPS-62
        from catalog_items i
        join catalog_offers o on o.item_id = i.id
       where (%s
              or i.ean = any ($3)
              or (i.ean is null and i.store_scope = any ($1) and i.codigo_tienda = $7))
         and o.store_key = any ($1)
         and o.vendedor_key = ''
    ), picked as (
      select distinct on (case when $6 then c.item_id else c.offer_id end) c.*
        from cand c
       order by case when $6 then c.item_id else c.offer_id end,
                c.disponible desc, c.o_upd desc, c.offer_id desc
    ), top as (
      -- OPS-62: orden y página sobre los candidatos (el título ya viene en
      -- cand); la ficha completa se lee sólo para las filas de la página.
      select pk.* from picked pk
       order by pk.disponible desc, pk.titulo, pk.offer_id
       limit $4 offset $5
    )
    select p.offer_id, p.store_key,
           case when catalog_item_has_ean(i.ean) then i.ean end,
           i.titulo, p.precio, p.precio_lista, i.marca,
           i.categoria_path, i.foto_url, p.disponible, i.descripcion,
           catalog_item_attributes(i.atributos, i.medidas),
           case when catalog_item_has_ean(i.ean) then null else catalog_item_ref_code(i.ean, i.codigo_tienda) end,
           i.medidas
      from top p
      join catalog_items i on i.id = p.item_id
     order by p.disponible desc, p.titulo, p.offer_id
    $q$, v_title)
    using v_stores, v_like, v_eans, v_limit, v_offset, v_dedupe, v_q;
end;
$function$;

revoke all on function public.catalog_search(uuid, text, integer, integer) from public, anon;
grant execute on function public.catalog_search(uuid, text, integer, integer) to authenticated;

-- Estadísticas de la expresión nueva para el planner (muestra, no recorre la tabla).
analyze public.catalog_items;
