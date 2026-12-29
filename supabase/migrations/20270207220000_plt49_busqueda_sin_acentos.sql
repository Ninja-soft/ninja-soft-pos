-- =============================================================================
-- PLT-49 · H161: búsqueda sin acentos y con las palabras en cualquier orden.
--
-- Antes: productsApi / customersApi buscaban con `name.ilike.%texto%`, así que
-- el texto entero tenía que aparecer tal cual (mismo orden, mismos acentos).
-- "azucar ledesma" no encontraba "Azúcar Ledesma 1kg".
--
-- Ahora:
--   * extensión `unaccent` y wrapper IMMUTABLE `f_unaccent(text)` (unaccent()
--     es STABLE y no sirve en un índice);
--   * `product_search_text(...)` / `customer_search_text(...)`: el texto
--     buscable normalizado (minúsculas y sin acentos);
--   * índices GIN trigram de EXPRESIÓN sobre esas funciones;
--   * `search_like_patterns(p_q)`: parte la búsqueda en palabras normalizadas
--     (se ignoran las de menos de 2 caracteres, máx. 8) y las escapa para LIKE;
--   * RPC `product_search(p_q, p_limit, p_for_sale)` y
--     `customer_search(p_q, p_limit)`: AND de las palabras, en cualquier orden.
--     SECURITY INVOKER: la RLS de products / customers decide las filas y,
--     además, filtran por el negocio actual (current_tenant_id()).
--
-- Decisión (revisar): la tarjeta pedía una COLUMNA GENERADA `products.search_text`.
-- Se usa un índice de expresión en su lugar:
--   - agregar una columna STORED reescribe `products` entera con ACCESS
--     EXCLUSIVE (frena las ventas mientras dura);
--   - la columna viajaría en cada `select *` (la foto offline del POS, la API
--     pública, etc.);
--   - la marca es `brand_id` (FK) y una columna generada no puede leer otra
--     tabla: la RPC resuelve la marca aparte (ids de las marcas cuyo nombre
--     matchea la palabra).
-- El índice de expresión no reescribe la tabla ni dispara triggers.
--
-- PRODUCCIÓN: `create index` (sin CONCURRENTLY) frena las escrituras de la
-- tabla mientras se construye. Con volumen, el orden es:
--   1. correr las secciones 0 a 2 de este archivo (extensiones y funciones;
--      son "create or replace", no tocan datos);
--   2. crear los índices de a una sentencia, fuera de una transacción:
--        create index concurrently if not exists products_search_text_trgm_idx
--          on public.products using gin (public.product_search_text(name, sku, barcode, plu, tags) gin_trgm_ops);
--        create index concurrently if not exists customers_search_text_trgm_idx
--          on public.customers using gin (public.customer_search_text(name, document_number, phone) gin_trgm_ops);
--   3. aplicar la migración completa con apply_migration (los "if not exists"
--      encuentran los índices hechos).
-- Es compatible hacia atrás: el front de main sigue con su ilike.
-- =============================================================================

-- 0) Extensiones (pg_trgm ya estaba por el catálogo de Tiendita).
create extension if not exists pg_trgm;
create extension if not exists unaccent with schema extensions;

-- -----------------------------------------------------------------------------
-- 1) f_unaccent: wrapper IMMUTABLE. El diccionario va calificado con el schema
-- donde quedó la extensión (en Supabase, `extensions`; si ya estaba instalada
-- en otro, se respeta).
-- -----------------------------------------------------------------------------
do $$
declare
  v_schema text;
begin
  select n.nspname into v_schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace
   where e.extname = 'unaccent';
  execute format($f$
    create or replace function public.f_unaccent(p_text text)
    returns text
    language sql
    immutable
    strict
    parallel safe
    set search_path = public, pg_temp
    as $body$ select %1$I.unaccent(%2$L::regdictionary, p_text) $body$
  $f$, v_schema, v_schema || '.unaccent');
end
$$;

comment on function public.f_unaccent(text) is
  'PLT-49: unaccent() IMMUTABLE (diccionario calificado) para índices y búsquedas.';

-- Funciones puras (sin acceso a datos). Las ejecutan también los INSERT /
-- UPDATE de products y customers (índice de expresión), por eso van a todos
-- los roles del Data API.
revoke all on function public.f_unaccent(text) from public;
grant execute on function public.f_unaccent(text) to anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2) Texto buscable normalizado.
-- OJO: son la expresión de los índices de la sección 3. Si cambia el cuerpo
-- (o el diccionario de unaccent), hay que reconstruir los índices (REINDEX):
-- se declaran IMMUTABLE aunque concat_ws / array_to_string son STABLE (con
-- argumentos text el resultado no depende de la configuración).
-- -----------------------------------------------------------------------------
create or replace function public.product_search_text(
  p_name    text,
  p_sku     text,
  p_barcode text,
  p_plu     text,
  p_tags    text[]
)
returns text
language sql
immutable
parallel safe
set search_path = public, pg_temp
as $$
  select public.f_unaccent(lower(concat_ws(' ', p_name, p_sku, p_barcode, p_plu, array_to_string(p_tags, ' '))))
$$;

comment on function public.product_search_text(text, text, text, text, text[]) is
  'PLT-49: nombre, SKU, código, PLU y etiquetas en minúsculas y sin acentos (índice products_search_text_trgm_idx).';

revoke all on function public.product_search_text(text, text, text, text, text[]) from public;
grant execute on function public.product_search_text(text, text, text, text, text[]) to anon, authenticated, service_role;

create or replace function public.customer_search_text(
  p_name     text,
  p_document text,
  p_phone    text
)
returns text
language sql
immutable
parallel safe
set search_path = public, pg_temp
as $$
  select public.f_unaccent(lower(concat_ws(' ', p_name, p_document, p_phone)))
$$;

comment on function public.customer_search_text(text, text, text) is
  'PLT-49: nombre, documento y teléfono en minúsculas y sin acentos (índice customers_search_text_trgm_idx).';

revoke all on function public.customer_search_text(text, text, text) from public;
grant execute on function public.customer_search_text(text, text, text) to anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3) Índices GIN trigram de expresión.
-- -----------------------------------------------------------------------------
create index if not exists products_search_text_trgm_idx
  on public.products using gin (public.product_search_text(name, sku, barcode, plu, tags) gin_trgm_ops);

create index if not exists customers_search_text_trgm_idx
  on public.customers using gin (public.customer_search_text(name, document_number, phone) gin_trgm_ops);

-- -----------------------------------------------------------------------------
-- 4) Palabras de la búsqueda → patrones LIKE.
-- "Azúcar  LEDESMA" → {'%azucar%','%ledesma%'}. Minúsculas, sin acentos, sin
-- repetidas, se ignoran las de menos de 2 caracteres, máximo 8. `%`, `_` y `\`
-- se escapan (se buscan literales).
-- -----------------------------------------------------------------------------
create or replace function public.search_like_patterns(p_q text)
returns text[]
language sql
immutable
parallel safe
set search_path = public, pg_temp
as $$
  select coalesce(array_agg(pat order by ord), '{}'::text[])
    from (
      select '%' || replace(replace(replace(w, '\', '\\'), '%', '\%'), '_', '\_') || '%' as pat,
             min(ord) as ord
        from unnest(regexp_split_to_array(public.f_unaccent(lower(btrim(coalesce(p_q, '')))), '\s+'))
             with ordinality as t(w, ord)
       where char_length(w) >= 2
       group by w
       order by min(ord)
       limit 8
    ) s
$$;

comment on function public.search_like_patterns(text) is
  'PLT-49: palabras de una búsqueda (minúsculas, sin acentos, >= 2 caracteres, máx. 8) como patrones LIKE escapados.';

revoke all on function public.search_like_patterns(text) from public, anon;
grant execute on function public.search_like_patterns(text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5) product_search: artículos del negocio actual cuyo texto buscable contiene
-- TODAS las palabras (en cualquier orden). Una palabra también matchea por la
-- marca. Además suma los artículos con un código alternativo que contiene lo
-- buscado (H163, como antes en el front). Sin palabras útiles no filtra.
--   p_limit:    1..1000; null = sin límite (el listado paginado usa el
--               .range() de PostgREST encima).
--   p_for_sale: true = sin los insumos (usage = 'purchase'), para el POS.
-- Devuelve filas de products: el front embebe categories(name) y pagina con
-- count exact sobre la RPC.
-- Se arma con EXECUTE para que cada palabra sea una condición indexable
-- (`like all (array)` no usa el GIN).
-- -----------------------------------------------------------------------------
create or replace function public.product_search(
  p_q        text,
  p_limit    int     default 200,
  p_for_sale boolean default false
)
returns setof public.products
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_t      uuid := (select current_tenant_id());
  v_pats   text[] := public.search_like_patterns(p_q);
  v_code   text := upper(regexp_replace(coalesce(p_q, ''), '\s+', '', 'g'));
  v_limit  int := case when p_limit is null then null else greatest(1, least(p_limit, 1000)) end;
  v_words  text := '';
  v_brands uuid[];
  v_alt    uuid[];
  v_filter text := '';
  i        int;
begin
  if v_t is null then
    return;
  end if;

  for i in 1 .. coalesce(array_length(v_pats, 1), 0) loop
    select array_agg(b.id) into v_brands
      from brands b
     where b.tenant_id = v_t
       and b.deleted_at is null
       and public.f_unaccent(lower(b.name)) like v_pats[i];
    v_words := v_words || case when v_words = '' then '' else ' and ' end || format(
      '(public.product_search_text(p.name, p.sku, p.barcode, p.plu, p.tags) like %L%s)',
      v_pats[i],
      case when v_brands is null then '' else format(' or p.brand_id = any(%L::uuid[])', v_brands) end
    );
  end loop;

  if v_words <> '' then
    -- H163: códigos alternativos que contienen lo buscado (sin espacios, en mayúsculas).
    if v_code ~ '^[A-Z0-9._-]{3,60}$' then
      select array_agg(distinct b.product_id) into v_alt
        from (
          select pb.product_id
            from product_barcodes pb
           where pb.tenant_id = v_t
             and pb.deleted_at is null
             and pb.code like '%' || replace(replace(v_code, '_', '\_'), '%', '\%') || '%'
           limit 50
        ) b;
    end if;
    v_filter := case
      when v_alt is null then ' and ' || v_words
      else format(' and ((%s) or p.id = any(%L::uuid[]))', v_words, v_alt)
    end;
  end if;

  return query execute format(
    'select p.* from public.products p
      where p.tenant_id = $1
        and p.deleted_at is null
        and ($2 is not true or p.usage <> %L)%s
      order by p.name, p.id
      limit $3',
    'purchase', v_filter
  ) using v_t, p_for_sale, v_limit;
end;
$$;

comment on function public.product_search(text, int, boolean) is
  'PLT-49: búsqueda de artículos sin acentos y con las palabras en cualquier orden (nombre, SKU, código, PLU, etiquetas, marca y códigos alternativos). SECURITY INVOKER.';

revoke all on function public.product_search(text, int, boolean) from public, anon;
grant execute on function public.product_search(text, int, boolean) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6) customer_search: lo mismo para clientes (nombre, documento y teléfono).
-- -----------------------------------------------------------------------------
create or replace function public.customer_search(
  p_q     text,
  p_limit int default 200
)
returns setof public.customers
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_t     uuid := (select current_tenant_id());
  v_pats  text[] := public.search_like_patterns(p_q);
  v_limit int := case when p_limit is null then null else greatest(1, least(p_limit, 1000)) end;
  v_words text := '';
  i       int;
begin
  if v_t is null then
    return;
  end if;

  for i in 1 .. coalesce(array_length(v_pats, 1), 0) loop
    v_words := v_words || format(
      ' and public.customer_search_text(c.name, c.document_number, c.phone) like %L',
      v_pats[i]
    );
  end loop;

  return query execute
    'select c.* from public.customers c
      where c.tenant_id = $1
        and c.deleted_at is null' || v_words || '
      order by c.name, c.id
      limit $2'
  using v_t, v_limit;
end;
$$;

comment on function public.customer_search(text, int) is
  'PLT-49: búsqueda de clientes sin acentos y con las palabras en cualquier orden (nombre, documento y teléfono). SECURITY INVOKER.';

revoke all on function public.customer_search(text, int) from public, anon;
grant execute on function public.customer_search(text, int) to authenticated, service_role;
