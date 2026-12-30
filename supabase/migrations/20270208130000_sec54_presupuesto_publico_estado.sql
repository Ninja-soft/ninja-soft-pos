-- =============================================================================
-- SEC-54 / SEC-55 · Links públicos de presupuestos y seguimiento de pedidos (ADR-257)
-- =============================================================================
-- quote_public_get / quote_public_respond y public_catalog_order_status
-- (anon) respondían con sólo el token: no miraban el estado del negocio ni la
-- feature del plan, el link de un presupuesto se podía leer para siempre y
-- quote_public_respond aceptaba presupuestos en borrador.
--
-- SEC-54:
--   * Negocio: tenants.deleted_at null y status 'trial' | 'active' (el mismo
--     criterio que public_catalog y public_catalog_order_create). Suspendido,
--     cancelado, moroso o dado de baja → el link deja de responder.
--   * Feature: 'presupuestos' (quote_public_*) y 'catalogo_pedidos'
--     (public_catalog_order_status), con tenant_has_feature_for.
--   * Vencimiento de lectura del presupuesto: con validez, hasta
--     valid_until + 30 días (el cliente puede volver a ver uno vencido un
--     tiempo); sin vencimiento (valid_until null), hasta 180 días después de
--     la última modificación (updated_at: la edición, el envío o la
--     respuesta lo renuevan). Pasado eso, el link no abre.
--   Cualquier bloqueo devuelve lo mismo que un token inexistente: null en las
--   lecturas y quote_not_found en quote_public_respond, para no revelar el
--   estado del negocio.
-- SEC-55:
--   * quote_public_respond sólo responde presupuestos en 'sent'. Un borrador
--     (quote_email_prepare ya generó el token pero el envío falló, o el negocio
--     lo editó después de enviarlo y volvió a borrador) da quote_not_found.
--     quote_share ya pasa draft → sent (sin cambios).
--
-- Cuerpos: copias de 20270201100000_sec34_public_rpc_rate_limit (última
-- definición de las tres). Lo agregado va entre "-- SEC-54 >>>" / "-- <<< SEC-54"
-- y "-- SEC-55 >>>" / "-- <<< SEC-55" (tests/unit/sec54Migration.test.ts
-- compara la copia). Firma, volatilidad, search_path y grants no cambian
-- (se re-declaran).
--
-- Locks: reemplaza 3 funciones (lock breve sobre su fila de pg_proc); no toca
-- tablas. Segura con la base en uso.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) quote_public_get (copia de 20270201100000_sec34_public_rpc_rate_limit)
-- -----------------------------------------------------------------------------
create or replace function quote_public_get(p_token text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_q  quotes%rowtype;
  v_b  record;
  v_t  record;
  v_s  record;
begin
  -- SEC-34: 60/min por IP (sin cabecera de IP no limita).
  if not _public_rate_hit('quote_get:ip', _public_request_ip(), 60, interval '1 minute') then
    raise exception 'rate_limited';
  end if;
  if p_token is null or char_length(p_token) < 32 or char_length(p_token) > 80 then
    return null;
  end if;
  select * into v_q from quotes where public_token = p_token and deleted_at is null;
  if not found then
    return null;
  end if;
  -- SEC-54 >>>
  -- Negocio activo o en prueba, feature presupuestos y link de lectura vigente:
  -- vencimiento + 30 días, o 180 días sin cambios si no vence. Si no, null.
  if not (exists (select 1 from tenants t
                    where t.id = v_q.tenant_id and t.deleted_at is null and t.status in ('trial', 'active'))
          and tenant_has_feature_for(v_q.tenant_id, 'presupuestos')
          and (case when v_q.valid_until is not null then v_q.valid_until + 30 >= _quote_today()
                    else v_q.updated_at >= now() - interval '180 days' end)) then
    return null;
  end if;
  -- <<< SEC-54
  select b.legal_name, b.logo_url, b.accent, b.cuit, b.address, b.phone, b.iva_condition,
         b.trade_name, b.invoice_style ->> 'trade_name' as style_trade_name
    into v_b from tenant_branding b where b.tenant_id = v_q.tenant_id;
  select t.name into v_t from tenants t where t.id = v_q.tenant_id;
  select s.contact_email, s.contact_phone into v_s from quote_settings s where s.tenant_id = v_q.tenant_id;
  return jsonb_build_object(
    'pto_vta', v_q.pto_vta,
    'number', v_q.number,
    'version', v_q.version,
    'status', quote_effective_status(v_q.status, v_q.valid_until),
    'issue_date', v_q.issue_date,
    'valid_until', v_q.valid_until,
    'no_expiry', v_q.valid_until is null,
    'issued_by_name', v_q.created_by_name,
    'customer_name', v_q.customer_name,
    'customer_doc', v_q.customer_doc,
    'customer_address', v_q.customer_address,
    'customer_iva', v_q.customer_iva,
    'terms', v_q.terms,
    'notes', v_q.notes,
    'service_from', v_q.service_from,
    'service_to', v_q.service_to,
    'subtotal', v_q.subtotal,
    'discount_total', v_q.discount_total,
    'total', v_q.total,
    'show_signature', v_q.show_signature,
    'accepted_at', v_q.accepted_at,
    'accepted_by_name', v_q.accepted_by_name,
    'rejected_at', v_q.rejected_at,
    'issuer', jsonb_build_object(
      'name', coalesce(nullif(btrim(v_b.legal_name), ''), v_t.name),
      -- ADR-124: override del comprobante > fantasía de la marca > nombre de la cuenta.
      'trade_name', coalesce(nullif(btrim(v_b.style_trade_name), ''), nullif(btrim(v_b.trade_name), ''), v_t.name),
      'logo_url', v_b.logo_url,
      'accent', v_b.accent,
      'cuit', v_b.cuit,
      'address', v_b.address,
      'phone', coalesce(nullif(btrim(v_s.contact_phone), ''), v_b.phone),
      'email', nullif(btrim(v_s.contact_email), ''),
      'iva_condition', v_b.iva_condition),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'name', i.name, 'sku', i.sku, 'quantity', i.quantity, 'unit_price', i.unit_price,
               'discount', i.discount, 'subtotal', i.subtotal, 'is_service', i.is_service,
               'unit_label', i.unit_label, 'service_type_name', i.service_type_name,
               'variant_label', i.variant_label, 'line_detail', i.line_detail, 'line_note', i.line_note,
               'line_clarifications', i.line_clarifications) order by i.sort)
        from quote_items i where i.quote_id = v_q.id and i.deleted_at is null), '[]'::jsonb)
  );
end;
$$;
revoke all on function quote_public_get(text) from public;
grant execute on function quote_public_get(text) to anon, authenticated;

-- -----------------------------------------------------------------------------
-- B) quote_public_respond (copia de 20270201100000_sec34_public_rpc_rate_limit)
-- -----------------------------------------------------------------------------
create or replace function quote_public_respond(p_token text, p_accept boolean, p_name text default null, p_comment text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_q    quotes%rowtype;
  v_name text := left(nullif(btrim(coalesce(p_name, '')), ''), 160);
  v_err  text;
begin
  -- SEC-34: 20/min por IP y 5/min por token (sin cabecera de IP, sólo token).
  if not _public_rate_hit('quote_respond:ip', _public_request_ip(), 20, interval '1 minute') then
    raise exception 'rate_limited';
  end if;
  if p_token is not null and char_length(p_token) between 32 and 80
     and not _public_rate_hit('quote_respond:token', p_token, 5, interval '1 minute') then
    raise exception 'rate_limited';
  end if;

  if p_token is null or char_length(p_token) < 32 or char_length(p_token) > 80 or p_accept is null then
    v_err := 'quote_not_found';
  else
    select * into v_q from quotes where public_token = p_token and deleted_at is null for update;
    if not found then
      v_err := 'quote_not_found';
    -- SEC-54 >>>
    -- Mismo criterio que quote_public_get: negocio, feature y link vigente.
    elsif not (exists (select 1 from tenants t
                    where t.id = v_q.tenant_id and t.deleted_at is null and t.status in ('trial', 'active'))
               and tenant_has_feature_for(v_q.tenant_id, 'presupuestos')
               and (case when v_q.valid_until is not null then v_q.valid_until + 30 >= _quote_today()
                         else v_q.updated_at >= now() - interval '180 days' end)) then
      v_err := 'quote_not_found';
    -- <<< SEC-54
    elsif v_q.status not in ('draft', 'sent') then
      v_err := 'quote_already_answered';
    -- SEC-55 >>>
    -- Sólo un presupuesto enviado se responde: un borrador (nunca enviado o en
    -- edición después de enviarlo) todavía no es la oferta del negocio.
    elsif v_q.status <> 'sent' then
      v_err := 'quote_not_found';
    -- <<< SEC-55
    elsif quote_effective_status(v_q.status, v_q.valid_until) = 'expired' then
      v_err := 'quote_expired';
    elsif p_accept and v_name is null then
      v_err := 'quote_name_required';
    end if;
  end if;
  if v_err is not null then
    perform set_config('response.status', '400', true);
    return jsonb_build_object('code', 'P0001', 'message', v_err, 'details', null, 'hint', null);
  end if;

  if p_accept then
    update quotes
       set status = 'accepted', accepted_at = now(), accepted_via = 'link', accepted_by_name = v_name
     where id = v_q.id;
  else
    update quotes
       set status = 'rejected', rejected_at = now(),
           rejection_reason = left(concat_ws(': ', v_name, nullif(btrim(coalesce(p_comment, '')), '')), 500)
     where id = v_q.id;
  end if;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_q.tenant_id, null, 'quote', v_q.id,
          case when p_accept then 'quote_accepted_by_link' else 'quote_rejected_by_link' end,
          jsonb_build_object('status', v_q.status),
          jsonb_build_object('status', case when p_accept then 'accepted' else 'rejected' end,
                             'name', v_name, 'comment', left(p_comment, 500)));
  return jsonb_build_object('status', case when p_accept then 'accepted' else 'rejected' end);
end;
$$;
revoke all on function quote_public_respond(text, boolean, text, text) from public;
grant execute on function quote_public_respond(text, boolean, text, text) to anon, authenticated;

-- -----------------------------------------------------------------------------
-- C) public_catalog_order_status (copia de 20270201100000_sec34_public_rpc_rate_limit)
-- -----------------------------------------------------------------------------
create or replace function public_catalog_order_status(p_token text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_o sale_orders;
  v_d record;
begin
  -- SEC-34: 300/min por IP (la página de seguimiento llama desde el servidor:
  -- la IP es la de Vercel) y 60/min por token.
  if not _public_rate_hit('order_status:ip', _public_request_ip(), 300, interval '1 minute') then
    raise exception 'rate_limited';
  end if;
  if coalesce(p_token, '') !~ '^[A-Za-z0-9_-]{32,128}$' then
    return null;
  end if;
  if not _public_rate_hit('order_status:token', p_token, 60, interval '1 minute') then
    raise exception 'rate_limited';
  end if;
  select * into v_o from sale_orders o
   where o.public_token_hash = encode(digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex')
     and o.source = 'catalogo_publico' and o.deleted_at is null;
  if v_o.id is null then
    return null;
  end if;
  -- SEC-54 >>>
  -- Negocio activo o en prueba y feature catalogo_pedidos; si no, la misma
  -- respuesta que un token inexistente.
  if not (exists (select 1 from tenants t
                    where t.id = v_o.tenant_id and t.deleted_at is null and t.status in ('trial', 'active'))
          and tenant_has_feature_for(v_o.tenant_id, 'catalogo_pedidos')) then
    return null;
  end if;
  -- <<< SEC-54
  select d.status, d.tracking, d.ready_at, d.delivered_at, d.sent_at, d.arrived_at into v_d
    from dispatches d
   where d.sale_order_id = v_o.id and d.deleted_at is null
   order by (d.status <> 'cancelado') desc, d.created_at desc
   limit 1;

  return jsonb_build_object(
    'number', v_o.number,
    'status', v_o.status,
    'delivery_type', v_o.delivery_type,
    'created_at', v_o.created_at,
    'paid_at', v_o.paid_at,
    'total', v_o.total,
    'item_count', v_o.item_count,
    'customer_name', v_o.customer_name,
    'ship_address', v_o.ship_address,
    'payment_preference', v_o.payment_preference,
    'reserved_until', v_o.reserved_until,
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'name', l ->> 'name', 'variant', l ->> 'variantLabel',
               'qty', (l ->> 'quantity')::numeric, 'unit_price', (l ->> 'unitPrice')::numeric,
               'unit', coalesce(l ->> 'unit', 'un')) order by o)
        from jsonb_array_elements(case when jsonb_typeof(v_o.cart -> 'lines') = 'array' then v_o.cart -> 'lines' else '[]'::jsonb end)
             with ordinality as a(l, o)
    ), '[]'::jsonb),
    'dispatch', case when v_d.status is not null then jsonb_build_object(
      'status', v_d.status, 'tracking', v_d.tracking, 'ready_at', v_d.ready_at,
      'sent_at', v_d.sent_at, 'arrived_at', v_d.arrived_at, 'delivered_at', v_d.delivered_at) end,
    'pickup_store', (
      select jsonb_build_object('name', coalesce(nullif(btrim(s.short_name), ''), s.name), 'address', s.address, 'phone', s.phone)
        from stores s where s.id = v_o.fulfillment_store_id),
    'business', (
      select jsonb_build_object('name', t.name, 'slug', t.slug, 'logo_url', b.logo_url, 'accent', b.accent,
                                'legal_name', b.legal_name, 'trade_name', nullif(btrim(b.trade_name), ''),
                                'phone', b.phone)
        from tenants t left join tenant_branding b on b.tenant_id = t.id
       where t.id = v_o.tenant_id)
  );
end;
$$;
revoke all on function public_catalog_order_status(text) from public;
grant execute on function public_catalog_order_status(text) to anon, authenticated;
