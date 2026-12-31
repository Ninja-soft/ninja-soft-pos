-- =============================================================================
-- 20270209140000_ops65_product_search_trgm  (OPS-65 · ADR-276)
--
-- product_search('coca') con 20k artículos tardaba 177 ms
-- (docs/perf/explain-rpc-calientes-2026-12-30.md, H4): recorría
-- products_tenant_name_idx en orden y evaluaba product_search_text() en 14k
-- filas antes de juntar 50. El GIN products_search_text_trgm_idx (PLT-49)
-- nunca entraba.
--
-- Causa: product_search es SECURITY INVOKER y products tiene RLS. Las
-- condiciones de la consulta que no son LEAKPROOF (`like` = textlike no lo es)
-- no se pueden usar como condición de índice por delante de la policy, así que
-- el planner sólo podía filtrar el LIKE fila por fila. Medido en CI (job
-- explain-hot, PR #782): como `authenticated`, ni un CTE materializado ni subir
-- el COST de product_search_text hacen entrar al GIN (seq scan o recorrido por
-- nombre); como dueño de la tabla, sí. LEAKPROOF exige superusuario (en
-- Supabase no lo hay).
--
-- Cambio (sin cambio de comportamiento):
--   * product_search_ids(p_q, p_limit, p_for_sale): SECURITY DEFINER, devuelve
--     sólo los ids de la página. Es la consulta de product_search de PLT-49
--     (20270207220000) tal cual (mismo filtro, mismo orden, mismo límite),
--     sobre el negocio de current_tenant_id() (que ya exige membresía activa o
--     internal_scope()). Sin RLS de por medio el planner elige entre el GIN
--     trigram y el recorrido por nombre según el costo. Las marcas y los
--     códigos alternativos también se leen sin RLS: sus policies de lectura son
--     "tenant_id = current_tenant_id()", el mismo filtro que ya aplica la
--     consulta (tests/integration/rls-ops65-product-search.test.ts lo vigila).
--   * product_search (SECURITY INVOKER, misma firma y retorno) lee esas filas
--     de products por id CON la RLS del que llama y las ordena igual. Si la RLS
--     esconde alguna de la página (hoy no pasa: la policy de products es por
--     tenant_id = current_tenant_id()), repite sin límite y corta la página
--     sobre las filas visibles: el resultado es siempre el de la definición
--     anterior.
--   * El índice products_search_text_trgm_idx ya existe (PLT-49); se repite el
--     "create index if not exists" con la misma definición por si una base no
--     lo tuviera. No se hace por negocio (btree_gin): ver ADR-276.
-- =============================================================================

create index if not exists products_search_text_trgm_idx
  on public.products using gin (public.product_search_text(name, sku, barcode, plu, tags) gin_trgm_ops);

-- -----------------------------------------------------------------------------
-- 1) Ids de la página, sin RLS (SECURITY DEFINER). Cuerpo = product_search de
-- 20270207220000_plt49_busqueda_sin_acentos con `select p.id` en vez de
-- `select p.*`. Los bloques nuevos van marcados OPS-65.
-- -----------------------------------------------------------------------------
create or replace function public.product_search_ids(
  p_q        text,
  p_limit    int     default 200,
  p_for_sale boolean default false
)
returns setof uuid
language plpgsql
stable
security definer  -- OPS-65: sin RLS, para que el GIN trigram pueda entrar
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
    'select p.id from public.products p
      where p.tenant_id = $1
        and p.deleted_at is null
        and ($2 is not true or p.usage <> %L)%s
      order by p.name, p.id
      limit $3',
    'purchase', v_filter
  ) using v_t, p_for_sale, v_limit;
end;
$$;

comment on function public.product_search_ids(text, int, boolean) is
  'OPS-65 (ADR-276): ids de la página de product_search del negocio actual, en orden (nombre, id). SECURITY DEFINER para que el GIN trigram entre; product_search vuelve a leer las filas con RLS.';

revoke all on function public.product_search_ids(text, int, boolean) from public, anon;
grant execute on function public.product_search_ids(text, int, boolean) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2) product_search: misma firma, mismo resultado. Lee las filas de la página
-- con la RLS del que llama.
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
  v_t     uuid := (select current_tenant_id());
  v_limit int := case when p_limit is null then null else greatest(1, least(p_limit, 1000)) end;
  v_ids   uuid[];
  v_seen  int;
begin
  if v_t is null then
    return;
  end if;

  v_ids := array(select public.product_search_ids(p_q, p_limit, p_for_sale));

  -- Filas de la página que la RLS deja ver al que llama.
  select count(*) into v_seen
    from products p
   where p.id = any(v_ids);

  -- Si la RLS escondió alguna, la página se completa con las siguientes que
  -- sí ve: se piden todos los ids (sin límite) y se corta sobre las visibles.
  if v_limit is not null and v_seen < coalesce(array_length(v_ids, 1), 0) then
    v_ids := array(select public.product_search_ids(p_q, null, p_for_sale));
  end if;

  return query
    select p.*
      from products p
     where p.id = any(v_ids)
     order by p.name, p.id
     limit v_limit;
end;
$$;

comment on function public.product_search(text, int, boolean) is
  'PLT-49: búsqueda de artículos sin acentos y con las palabras en cualquier orden (nombre, SKU, código, PLU, etiquetas, marca y códigos alternativos). SECURITY INVOKER. OPS-65 (ADR-276): la página sale de product_search_ids (trigram) y se lee con RLS.';

revoke all on function public.product_search(text, int, boolean) from public, anon;
grant execute on function public.product_search(text, int, boolean) to authenticated, service_role;
