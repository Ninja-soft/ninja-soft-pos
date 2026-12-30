-- =============================================================================
-- SEC-57 · Tres arreglos menores de la API pública y la ficha del QR (ADR-259)
-- =============================================================================
-- A) _api_from_exception: los errores de datos (SQLSTATE 22xxx / 23xxx salvo
--    23505) devolvían al cliente de la API un pedazo del mensaje del error
--    SQL. Ahora devuelven `validation_error` con un mensaje fijo por clase y
--    `details = {reason, sqlstate}` (reason: required | reference | format |
--    constraint). El texto del error no sale de la base. Firma, volatilidad
--    (IMMUTABLE) y grants iguales.
--
-- B) api_token_issue: un client_id inexistente o revocado respondía 401 sin
--    pasar por el límite y uno existente con secreto equivocado pasaba por el
--    límite del cliente (429 y cabeceras RateLimit-*): la diferencia permitía
--    saber qué client_id existen. Ahora:
--      * antes de buscar la credencial se cuenta el intento por client_id
--        pedido en public_rate_windows (_public_rate_hit de SEC-34, bucket
--        'api_token_issue', 60 por minuto); pasado el tope, 429 sin `rate`,
--        exista o no el client_id;
--      * client_id inexistente, revocado o secreto equivocado → el mismo 401
--        sin `rate` (el hash del secreto se calcula siempre);
--      * el límite del cliente (_api_rate_hit, cabeceras RateLimit-*) se
--        cuenta recién con la credencial válida: un secreto equivocado ya no
--        gasta la cuota de la API del cliente.
--    Firma y grants iguales.
--
-- C) public_product_sheet: ahora exige también la feature `catalogo_publico`
--    del negocio y excluye los insumos (products.usage = 'purchase'), igual
--    que public_catalog (20270115100000_h163_catalogo). Sigue STABLE (sin
--    escrituras). Firma y grants iguales.
--
-- Las tres funciones son copias textuales de su última definición; lo nuevo
-- está marcado `-- SEC-57` (tests/unit/sec57Migration.test.ts).
--
-- Locks: sólo reemplaza tres funciones (lock breve sobre su fila de pg_proc).
-- Segura con la base en uso. Sin Edges para redeployar.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) _api_from_exception: sin el texto del error SQL.
--    Copia de 20261109400200_api_publica_auth.sql.
-- -----------------------------------------------------------------------------
create or replace function _api_from_exception(p_state text, p_message text, p_detail text)
returns jsonb
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  d jsonb;
begin
  if p_message = 'api_fail' and p_detail is not null then
    d := p_detail::jsonb;
    return _api_err((d ->> 'status')::integer, d ->> 'code', d ->> 'message',
                    nullif(d -> 'details', 'null'::jsonb));
  end if;
  if p_message like 'feature_not_in_plan%' then
    return _api_err(403, 'feature_not_in_plan', 'El plan del negocio no incluye esta función: '
                    || btrim(split_part(p_message, ':', 2)));
  end if;
  if p_state = '23505' then
    return _api_err(409, 'conflict', 'Otro pedido modificó los mismos datos al mismo tiempo. Reintentá.');
  end if;
  if p_state like '22%' or p_state like '23%' then
    -- SEC-57 era:     return _api_err(422, 'validation_error', 'Datos inválidos: ' || left(p_message, 200));
    -- SEC-57 >>>
    -- Mensaje y motivo estables por clase de SQLSTATE: el texto del error SQL
    -- (nombres de columnas, constraints, valores) no sale de la base.
    return _api_err(422, 'validation_error',
      case
        when p_state = '23502' then 'Datos inválidos: falta un dato obligatorio.'
        when p_state = '23503' then 'Datos inválidos: hace referencia a un dato que no existe.'
        when p_state like '22%' then 'Datos inválidos: algún dato tiene un formato o un valor fuera de rango.'
        else 'Datos inválidos: algún dato no cumple las reglas del campo.'
      end,
      jsonb_build_object('reason',
        case
          when p_state = '23502' then 'required'
          when p_state = '23503' then 'reference'
          when p_state like '22%' then 'format'
          else 'constraint'
        end,
        'sqlstate', p_state));
    -- <<< SEC-57
  end if;
  return _api_err(500, 'internal_error', 'Error interno. Reintentá más tarde.');
end;
$$;
revoke all on function _api_from_exception(text, text, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- B) api_token_issue: client_id conocido y desconocido responden igual.
--    Copia de 20261228100000_api_portal_sandbox.sql.
-- -----------------------------------------------------------------------------
create or replace function api_token_issue(p_client_id text, p_client_secret text, p_scope text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_client api_clients;
  v_rate   jsonb;
  v_req    text[];
  v_scopes text[];
  v_token  text;
  v_tok_id uuid;
  v_secret_hash text := _api_sha256(coalesce(p_client_secret, ''));  -- SEC-57
begin
  -- SEC-57 >>>
  -- Intentos por client_id pedido, ANTES de saber si existe: el 429 y el 401
  -- son iguales para un client_id conocido y para uno inexistente.
  if not _public_rate_hit('api_token_issue', 'cid:' || btrim(coalesce(p_client_id, '')), 60, interval '1 minute') then
    return _api_err(429, 'rate_limited', 'Demasiadas solicitudes. Esperá y reintentá.');
  end if;
  -- <<< SEC-57
  select * into v_client from api_clients c where c.client_id = btrim(coalesce(p_client_id, ''));
  if v_client.id is null or v_client.revoked_at is not null  -- SEC-57 era:   if v_client.id is null or v_client.revoked_at is not null then
     or v_secret_hash is distinct from v_client.secret_hash then  -- SEC-57
    return _api_err(401, 'invalid_client', 'Credenciales inválidas.');
  end if;

  -- SEC-57 era:   -- El límite también frena los intentos con secreto equivocado.
  -- Límite por cliente, ya autenticado (SEC-57).
  v_rate := _api_rate_hit(v_client.tenant_id, v_client.id, v_client.rate_limit_per_min);
  if not (v_rate ->> 'allowed')::boolean then
    return _api_err(429, 'rate_limited', 'Demasiadas solicitudes. Esperá y reintentá.')
           || jsonb_build_object('rate', v_rate);
  end if;

  -- SEC-57 era:   if _api_sha256(coalesce(p_client_secret, '')) <> v_client.secret_hash then
  -- SEC-57 era:     return _api_err(401, 'invalid_client', 'Credenciales inválidas.') || jsonb_build_object('rate', v_rate);
  -- SEC-57 era:   end if;
  if not _api_tenant_ok(v_client.tenant_id) then
    return _api_err(403, 'tenant_inactive', 'El negocio no está activo.') || jsonb_build_object('rate', v_rate);
  end if;
  if not tenant_has_feature_for(v_client.tenant_id, 'api_publica') then
    return _api_err(403, 'feature_not_in_plan', 'El plan del negocio no incluye la API pública (Enterprise).')
           || jsonb_build_object('rate', v_rate);
  end if;

  v_req := array(select distinct s from regexp_split_to_table(btrim(coalesce(p_scope, '')), '\s+') s where s <> '');
  if cardinality(v_req) = 0 then
    v_scopes := v_client.scopes;
  elsif v_req <@ v_client.scopes then
    v_scopes := array(select s from unnest(v_req) s order by s);
  else
    return _api_err(400, 'invalid_scope', 'La credencial no tiene alguno de los alcances pedidos.',
                    jsonb_build_object('allowed', to_jsonb(v_client.scopes)))
           || jsonb_build_object('rate', v_rate);
  end if;

  -- Limpieza: tokens vencidos hace más de un día.
  delete from api_access_tokens t
   where t.client_id = v_client.id and t.tenant_id = v_client.tenant_id
     and t.expires_at < now() - interval '1 day';

  v_token := 'nsat_' || _api_env_prefix(v_client.environment) || encode(gen_random_bytes(32), 'hex');
  insert into api_access_tokens (tenant_id, client_id, token_hash, scopes, expires_at)
  values (v_client.tenant_id, v_client.id, _api_sha256(v_token), v_scopes, now() + interval '1 hour')
  returning id into v_tok_id;

  update api_clients c set last_used_at = now()
   where c.id = v_client.id and c.tenant_id = v_client.tenant_id;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_client.tenant_id, null, 'api_client', v_client.id, 'api_token_issued', null,
          jsonb_build_object('token_id', v_tok_id, 'scopes', to_jsonb(v_scopes),
                             'environment', v_client.environment));

  return jsonb_build_object(
    'status', 200,
    'body', jsonb_build_object('access_token', v_token, 'token_type', 'Bearer', 'expires_in', 3600,
                               'scope', array_to_string(v_scopes, ' '),
                               'environment', v_client.environment),
    'rate', v_rate);
end;
$$;
revoke all on function api_token_issue(text, text, text) from public, authenticated;
grant execute on function api_token_issue(text, text, text) to anon;

-- -----------------------------------------------------------------------------
-- C) public_product_sheet: sin insumos y con catalogo_publico.
--    Copia de 20261216100000_etiquetas_pro.sql.
-- -----------------------------------------------------------------------------
create or replace function public.public_product_sheet(p_slug text, p_product uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $function$
declare
  v_t record;
  v_p record;
  v_list_id uuid;
  v_list_adj numeric;
  v_price numeric;
  v_ordering boolean;
  v_catalog boolean;
begin
  if p_slug is null or p_product is null then
    return null;
  end if;

  select t.id, t.name, t.slug into v_t
    from tenants t
   where t.slug = p_slug and t.deleted_at is null and t.status in ('trial', 'active')
     and tenant_has_feature_for(t.id, 'etiquetas_pro')
     and tenant_has_feature_for(t.id, 'catalogo_publico')  -- SEC-57
   limit 1;
  if not found then
    return null;
  end if;

  select p.id, p.name, p.description, p.price, p.unit, p.image_url, p.has_variants,
         p.net_content, p.net_content_unit, b.name as brand, c.name as category
    into v_p
    from products p
    left join brands b on b.id = p.brand_id
    left join categories c on c.id = p.category_id
   where p.id = p_product and p.tenant_id = v_t.id and p.deleted_at is null and p.is_active  -- SEC-57 era:    where p.id = p_product and p.tenant_id = v_t.id and p.deleted_at is null and p.is_active;
     and coalesce(p.usage, 'both') <> 'purchase';  -- SEC-57
  if not found then
    return null;
  end if;

  select pl.id, pl.adjustment_pct into v_list_id, v_list_adj
    from price_lists pl
   where pl.tenant_id = v_t.id and pl.channel = 'catalogo' and pl.is_active and pl.deleted_at is null
   limit 1;
  v_price := _catalog_unit_price(v_list_id, v_list_adj, v_p.id, null, v_p.price);
  v_catalog := tenant_has_feature_for(v_t.id, 'catalogo_publico');
  v_ordering := _catalog_ordering(v_t.id);

  return jsonb_build_object(
    'tenant', jsonb_build_object('name', v_t.name, 'slug', v_t.slug),
    'branding', (
      select jsonb_build_object('logo_url', tb.logo_url, 'accent', tb.accent, 'legal_name', tb.legal_name,
                                'trade_name', tb.trade_name, 'phone', tb.phone, 'address', tb.address)
        from tenant_branding tb where tb.tenant_id = v_t.id
    ),
    'product', jsonb_build_object(
      'id', v_p.id,
      'name', v_p.name,
      'description', v_p.description,
      'brand', v_p.brand,
      'category', v_p.category,
      'unit', v_p.unit,
      'price', v_price,
      'net_content', v_p.net_content,
      'net_content_unit', v_p.net_content_unit,
      'images', coalesce((
        select jsonb_agg(x.url order by x.is_primary desc, x.sort, x.created_at)
          from (
            select pi.url, pi.is_primary, pi.sort, pi.created_at
              from product_images pi
             where pi.tenant_id = v_t.id and pi.product_id = v_p.id and pi.deleted_at is null
               and pi.url is not null
             limit 8
          ) x
      ), case when v_p.image_url is not null then jsonb_build_array(v_p.image_url) else '[]'::jsonb end),
      'variants', case when v_p.has_variants then (
        select jsonb_agg(jsonb_build_object(
                 'label', nullif(btrim(concat_ws(' / ', nullif(pv.option1, ''), nullif(pv.option2, ''))), ''),
                 'price', _catalog_unit_price(v_list_id, v_list_adj, v_p.id, pv.id, coalesce(pv.price_override, v_p.price)))
               order by pv.option1, pv.option2)
          from product_variants pv
         where pv.product_id = v_p.id and pv.tenant_id = v_t.id and pv.deleted_at is null
      ) end
    ),
    'payments', jsonb_build_object(
      'methods', coalesce((
        select jsonb_agg(jsonb_build_object('key', pp.key, 'name', pp.name, 'kind', pp.kind,
                                            'surcharge_pct', coalesce(tpm.surcharge_pct, 0))
                         order by tpm.sort, pp.sort)
          from tenant_payment_methods tpm
          join payment_providers pp on pp.key = tpm.provider_key and pp.is_active
         where tpm.tenant_id = v_t.id and tpm.enabled
      ), '[]'::jsonb),
      'plans', coalesce((
        select jsonb_agg(jsonb_build_object('label', pl.label, 'base', pl.base, 'brand', pl.brand,
                                            'installments', pl.installments, 'surcharge_pct', pl.surcharge_pct,
                                            'provider_key', pl.provider_key)
                         order by pl.sort, pl.installments)
          from payment_plans pl
         where pl.tenant_id = v_t.id and pl.is_active and pl.store_id is null
           and (pl.valid_from is null or pl.valid_from <= current_date)
           and (pl.valid_until is null or pl.valid_until >= current_date)
      ), '[]'::jsonb)
    ),
    'catalog', jsonb_build_object('enabled', v_catalog, 'ordering', coalesce(v_ordering, false))
  );
end;
$function$;
revoke all on function public.public_product_sheet(text, uuid) from public;
grant execute on function public.public_product_sheet(text, uuid) to anon, authenticated;
