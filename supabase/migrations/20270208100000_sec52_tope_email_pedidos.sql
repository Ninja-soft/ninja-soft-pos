-- =============================================================================
-- SEC-52 · Tope de emails de confirmación de pedidos del catálogo (ADR-256)
-- =============================================================================
-- public_catalog_order_create encola un email de confirmación a la dirección
-- que escribe el visitante. Sin tope propio, el único freno era el de pedidos
-- (60 por negocio por hora): el mailer de la plataforma podía mandar decenas de
-- emails por hora a direcciones de terceros desde cualquier catálogo.
--
-- Arreglo (en el servidor, donde se encola el email):
--   * sale_orders.confirmation_email: qué pasó con la confirmación del pedido
--     (queued | skipped_recipient_cap | skipped_business_cap | failed; null =
--     sin email o pedido que no es del catálogo).
--   * Tope por destinatario: 3 confirmaciones por dirección (sin el +etiqueta)
--     y negocio cada 24 h.
--   * Tope por negocio: 20 confirmaciones por hora.
--   Pasado cualquiera, el pedido se crea igual, el email no se encola y el
--   motivo queda en la columna. Se cuenta bajo el advisory lock por negocio
--   que la función ya toma para el rate limit de pedidos.
--
-- Cuerpo: copia de 20270202190000_sec51_trusted_client_ip (última definición).
-- Lo agregado va entre "-- SEC-52 >>>" / "-- <<< SEC-52" o con "-- SEC-52";
-- la línea cambiada lleva "-- SEC-52 era: <texto original>"
-- (tests/unit/sec52Migration.test.ts compara la copia). Firma, volatilidad,
-- search_path y grants no cambian.
--
-- La columna nueva no se expone al Data API (sale_orders tiene grants por
-- columna, ADR explicit grants): sólo la escribe esta función SECURITY DEFINER.
--
-- Locks: ADD COLUMN sin default (sólo catálogo) + índice parcial sobre filas
-- 'queued' (todas null al aplicar: build corto, lock SHARE breve sobre
-- sale_orders) + reemplazo de 1 función. Compatible hacia atrás.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Columna e índice
-- -----------------------------------------------------------------------------
alter table public.sale_orders add column if not exists confirmation_email text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'sale_orders_confirmation_email_check') then
    alter table public.sale_orders add constraint sale_orders_confirmation_email_check
      check (confirmation_email is null
             or confirmation_email in ('queued', 'skipped_recipient_cap', 'skipped_business_cap', 'failed'));
  end if;
end;
$$;

comment on column public.sale_orders.confirmation_email is
  'SEC-52 (ADR-256): resultado del email de confirmación del pedido del catálogo: queued | skipped_recipient_cap | skipped_business_cap | failed. null = sin email.';

create index if not exists sale_orders_confirmation_queued_idx
  on public.sale_orders (tenant_id, created_at)
  where confirmation_email = 'queued';

-- -----------------------------------------------------------------------------
-- B) public_catalog_order_create: tope de confirmaciones
--    (copia de 20270202190000_sec51_trusted_client_ip)
-- -----------------------------------------------------------------------------
create or replace function public_catalog_order_create(p_slug text, p_order jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  c_ip_max      constant int := 5;    -- pedidos por IP y negocio cada 10 minutos
  c_tenant_max  constant int := 60;   -- pedidos por negocio por hora
  v_tenant   uuid;
  v_slug     text;
  v_id       uuid;
  v_token    text := p_order ->> 'token';
  v_thash    text;
  v_existing sale_orders;
  v_ip       text;
  v_iphash   text;
  v_store    uuid;
  v_cfg      jsonb;
  v_type     text := nullif(btrim(coalesce(p_order ->> 'delivery_type', '')), '');
  v_ful      uuid;
  v_name     text := nullif(btrim(regexp_replace(coalesce(p_order ->> 'customer_name', ''), '\s+', ' ', 'g')), '');
  v_phone    text := nullif(btrim(coalesce(p_order ->> 'customer_phone', '')), '');
  v_email    text := lower(nullif(btrim(coalesce(p_order ->> 'customer_email', '')), ''));
  v_addr     text := nullif(btrim(coalesce(p_order ->> 'ship_address', '')), '');
  v_notes    text := nullif(btrim(coalesce(p_order ->> 'notes', '')), '');
  v_pay      text := coalesce(nullif(btrim(coalesce(p_order ->> 'payment_preference', '')), ''), 'al_retirar');
  v_list     uuid;
  v_adj      numeric;
  v_number   int;
  v_it       record;
  v_p        products;
  v_vlabel   text;
  v_vsku     text;
  v_vbase    numeric;
  v_price    numeric;
  v_exp      numeric;
  v_tracks   boolean;
  v_avail    numeric;
  v_lines    jsonb := '[]'::jsonb;
  v_resv_its jsonb := '[]'::jsonb;
  v_n        int := 0;
  v_total    numeric := 0;
  v_count    numeric := 0;
  v_code     text;
  v_hash     text;
  v_until    timestamptz;
  v_resv     uuid;
  v_rnum     int;
  v_info     record;
  v_units    numeric := 0;
  v_value    numeric := 0;
  v_r        record;
  v_disp     text;
  v_brand    record;
  v_store_name text;
  v_ful_name text;
  v_ful_addr text;
  v_link     text;
  v_html     text;
  v_u        record;
  -- SEC-52 >>>
  c_mail_rcpt_max   constant int := 3;   -- confirmaciones por destinatario y negocio cada 24 h
  c_mail_tenant_max constant int := 20;  -- confirmaciones por negocio por hora
  v_mail     text;                       -- queued | skipped_* | failed (sale_orders.confirmation_email)
  v_rcpt     text;
  -- <<< SEC-52
begin
  -- Honeypot: un bot que completa el campo oculto recibe un "ok" sin pedido.
  if nullif(btrim(coalesce(p_order ->> 'website', '')), '') is not null then
    return jsonb_build_object('ok', true, 'number', null);
  end if;
  if p_order is null or jsonb_typeof(p_order) <> 'object' then
    raise exception 'invalid_order';
  end if;

  select t.id, t.slug into v_tenant, v_slug from tenants t
   where t.slug = p_slug and t.deleted_at is null and t.status in ('trial', 'active')
   limit 1;
  if v_tenant is null or not _catalog_ordering(v_tenant) then
    raise exception 'catalog_orders_unavailable';
  end if;
  v_store := _catalog_order_store(v_tenant);
  if v_store is null then
    raise exception 'catalog_orders_unavailable';
  end if;

  if coalesce(p_order ->> 'id', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception 'id_required';
  end if;
  v_id := (p_order ->> 'id')::uuid;
  if coalesce(v_token, '') !~ '^[A-Za-z0-9_-]{32,128}$' then
    raise exception 'token_required';
  end if;
  v_thash := encode(digest(convert_to(v_token, 'UTF8'), 'sha256'), 'hex');

  -- Reintento: el mismo pedido (mismo negocio, id y token) vuelve sin código.
  select * into v_existing from sale_orders where id = v_id;
  if v_existing.id is not null then
    if v_existing.tenant_id <> v_tenant or v_existing.public_token_hash is distinct from v_thash then
      raise exception 'order_conflict';
    end if;
    return jsonb_build_object('ok', true, 'number', v_existing.number, 'total', v_existing.total,
                              'item_count', v_existing.item_count, 'delivery_type', v_existing.delivery_type,
                              'pickup_code', null, 'reserved_until', v_existing.reserved_until,
                              'payment_preference', v_existing.payment_preference, 'already', true);
  end if;

  -- Rate limit por IP (hash con el negocio) y por negocio.
  -- SEC-51 (ADR-216): la IP sale de _public_request_ip() (cf-connecting-ip, que
  -- fija Cloudflare; nunca el x-forwarded-for, al que el cliente le antepone lo
  -- que quiera). Sin IP confiable no hay tope por IP: queda el tope por negocio.
  v_ip := _public_request_ip();
  v_iphash := encode(digest(convert_to(coalesce(v_ip, 'sin-ip') || ':' || v_tenant::text, 'UTF8'), 'sha256'), 'hex');
  perform pg_advisory_xact_lock(hashtext('catalog_order_rate:' || v_tenant::text));
  delete from catalog_order_attempts where tenant_id = v_tenant and created_at < now() - interval '1 day';
  if (v_ip is not null and (select count(*) from catalog_order_attempts
       where tenant_id = v_tenant and ip_hash = v_iphash and created_at > now() - interval '10 minutes') >= c_ip_max)
     or (select count(*) from catalog_order_attempts
          where tenant_id = v_tenant and created_at > now() - interval '1 hour') >= c_tenant_max then
    raise exception 'rate_limited';
  end if;

  -- Datos del cliente.
  if v_name is null or char_length(v_name) < 2 or char_length(v_name) > 120 then
    raise exception 'customer_name_required';
  end if;
  if v_phone is null or char_length(v_phone) > 40
     or char_length(regexp_replace(v_phone, '[^0-9]', '', 'g')) not between 8 and 15
     or v_phone !~ '^[0-9+()\s.-]+$' then
    raise exception 'customer_phone_invalid';
  end if;
  if v_email is not null and (char_length(v_email) > 160 or v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$') then
    raise exception 'customer_email_invalid';
  end if;
  if v_notes is not null and char_length(v_notes) > 500 then
    raise exception 'notes_too_long';
  end if;
  if v_addr is not null and char_length(v_addr) > 300 then
    raise exception 'ship_address_too_long';
  end if;

  -- Entrega: sólo retiro o envío (el retiro inmediato es del mostrador).
  if v_type is null or v_type not in ('retiro', 'envio') then
    raise exception 'invalid_delivery_type';
  end if;
  v_ful := _order_delivery_check(v_tenant, v_store, v_type,
                                 case when v_type = 'retiro'
                                      then nullif(p_order ->> 'pickup_store_id', '')::uuid end,
                                 v_addr);
  if v_ful <> v_store and not exists (
    select 1 from stores where id = v_ful and tenant_id = v_tenant and deleted_at is null and coalesce(is_active, true)
  ) then
    raise exception 'store_not_found';
  end if;
  if v_pay not in ('al_retirar', 'link') then
    raise exception 'invalid_payment_preference';
  end if;
  if v_pay = 'link' and not _catalog_link_ready(v_tenant) then
    raise exception 'payment_link_unavailable';
  end if;

  if jsonb_typeof(p_order -> 'items') <> 'array' or jsonb_array_length(p_order -> 'items') = 0 then
    raise exception 'cart_required';
  end if;
  if jsonb_array_length(p_order -> 'items') > 50 then
    raise exception 'too_many_items';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_order -> 'items') e
     where jsonb_typeof(e) <> 'object'
        or coalesce(e ->> 'product_id', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        or (nullif(e ->> 'variant_id', '') is not null
            and e ->> 'variant_id' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
        or coalesce(e ->> 'qty', '') !~ '^[0-9]{1,4}(\.[0-9]{1,3})?$'
  ) then
    raise exception 'invalid_quantity';
  end if;

  v_cfg := pos_order_config(v_tenant);
  select pl.id, pl.adjustment_pct into v_list, v_adj from price_lists pl
   where pl.tenant_id = v_tenant and pl.channel = 'catalogo' and pl.is_active and pl.deleted_at is null
   limit 1;

  perform pg_advisory_xact_lock(hashtext('sale_order_number:' || v_tenant::text));
  select coalesce(max(number), 0) + 1 into v_number from sale_orders where tenant_id = v_tenant;

  -- Mismo lock que las reservas y los pedidos de la sucursal (ADR-091/129).
  perform pg_advisory_xact_lock(hashtext('stock_reservation:' || v_store::text));
  perform stock_reservations_expire_due(v_tenant);

  for v_it in
    select (a.e ->> 'product_id')::uuid as product_id, nullif(a.e ->> 'variant_id', '')::uuid as variant_id,
           sum((a.e ->> 'qty')::numeric) as qty
      from jsonb_array_elements(p_order -> 'items') with ordinality as a(e, ord)
     group by 1, 2
     order by min(a.ord)
  loop
    if v_it.product_id is null or v_it.qty is null or v_it.qty <= 0 or v_it.qty > 999 then
      raise exception 'invalid_quantity';
    end if;
    select * into v_p from products p
     where p.id = v_it.product_id and p.tenant_id = v_tenant and p.is_active and p.deleted_at is null;
    if v_p.id is null then
      raise exception 'product_unavailable';
    end if;
    if coalesce(v_p.unit, 'un') <> 'kg' and v_it.qty <> trunc(v_it.qty) then
      raise exception 'invalid_quantity';
    end if;
    v_vlabel := null;
    v_vsku := null;
    v_vbase := v_p.price;
    if coalesce(v_p.has_variants, false) then
      if v_it.variant_id is null then
        raise exception 'variant_required: %', v_p.name;
      end if;
      select coalesce(nullif(concat_ws(' / ', nullif(btrim(v.option1), ''), nullif(btrim(v.option2), '')), ''), 'Única'),
             v.sku, coalesce(v.price_override, v_p.price)
        into v_vlabel, v_vsku, v_vbase
        from product_variants v
       where v.id = v_it.variant_id and v.product_id = v_p.id and v.tenant_id = v_tenant and v.deleted_at is null;
      if not found then
        raise exception 'variant_unavailable: %', v_p.name;
      end if;
    elsif v_it.variant_id is not null then
      raise exception 'variant_unavailable: %', v_p.name;
    end if;

    -- Precio del servidor (lista del catálogo); nunca el del cliente.
    v_price := round(_catalog_unit_price(v_list, v_adj, v_p.id, v_it.variant_id, v_vbase), 2);
    -- Precio que la caja va a esperar: si difiere, la línea viaja como cambio
    -- de precio con motivo (ADR-056) y create_sale la valida al cobrar.
    v_exp := round(coalesce(_resolve_unit_price(v_tenant, v_p.id, v_it.variant_id, v_it.qty, null, v_store), v_price), 2);

    -- Disponible: lo que controla stock nunca se pide de más desde la web
    -- (aunque el negocio venda en negativo en el mostrador).
    v_tracks := coalesce(v_p.track_stock, true) and not coalesce(v_p.is_kit, false) and not coalesce(v_p.is_service, false);
    if v_tracks then
      v_avail := coalesce((select ps.qty from product_stock ps
                            where ps.store_id = v_store and ps.product_id = v_p.id
                              and ps.variant_id is not distinct from v_it.variant_id), 0)
               - stock_reserved_qty(v_store, v_p.id, v_it.variant_id, null);
      if v_avail < v_it.qty then
        raise exception 'insufficient_available_stock: %', v_p.name || coalesce(' (' || v_vlabel || ')', '');
      end if;
      v_resv_its := v_resv_its || jsonb_build_array(jsonb_build_object(
        'product_id', v_p.id, 'variant_id', v_it.variant_id, 'qty', v_it.qty, 'price', v_price));
    end if;

    v_n := v_n + 1;
    v_lines := v_lines || jsonb_build_array(
      jsonb_build_object(
        'lineId', 'web-' || v_number || '-' || v_n,
        'productId', v_p.id,
        'categoryId', v_p.category_id,
        'name', v_p.name,
        'sku', coalesce(v_vsku, v_p.sku),
        'unitPrice', v_price,
        'quantity', v_it.qty,
        'discount', 0,
        'unit', coalesce(v_p.unit, 'un'),
        'variantId', v_it.variant_id,
        'warrantyMonths', coalesce(v_p.warranty_months, 0)
      )
      || case when v_vlabel is not null then jsonb_build_object('variantLabel', v_vlabel) else '{}'::jsonb end
      || case when abs(v_price - v_exp) > 0.01
              then jsonb_build_object('priceOverride', true, 'listPrice', v_exp,
                                      'overrideReason', 'Precio del catálogo web (pedido N° ' || v_number || ')')
              else '{}'::jsonb end
    );
    v_total := v_total + round(v_price * v_it.qty, 2);
    v_count := v_count + v_it.qty;
  end loop;

  if v_type = 'retiro' and (v_cfg -> 'delivery_types' -> 'retiro' ->> 'pickup_code')::boolean then
    v_code := otp_random_digits(6);
    v_hash := stock_reservation_code_hash(v_id, v_code);
  end if;
  v_until := now() + make_interval(mins => (v_cfg ->> 'reservation_minutes')::int);

  insert into sale_orders (
    id, tenant_id, number, store_id, fulfillment_store_id, delivery_type, customer_name, customer_phone,
    customer_email, pickup_name, pickup_code_hash, ship_address, notes, seller_name, cart, total, item_count,
    reserved_until, source, payment_preference, public_token_hash
  ) values (
    v_id, v_tenant, v_number, v_store, v_ful, v_type, left(v_name, 120), left(v_phone, 40),
    v_email, case when v_type = 'retiro' then left(v_name, 120) end, v_hash,
    case when v_type = 'envio' then left(v_addr, 300) end, left(v_notes, 500), 'Catálogo web',
    jsonb_build_object('v', 1, 'lines', v_lines, 'discountTotal', 0, 'couponCode', null,
                       'customer', null, 'offeredWarrantyId', '',
                       'pricing', jsonb_build_object('listId', null, 'termId', null), 'notes', null),
    round(v_total, 2), v_count, v_until, 'catalogo_publico', v_pay, v_thash
  );

  -- Reserva del stock (ADR-091) con la feature, igual que sale_order_create.
  if tenant_has_feature_for(v_tenant, 'reservas_stock') and jsonb_array_length(v_resv_its) > 0 then
    perform pg_advisory_xact_lock(hashtext('stock_reservation_number:' || v_tenant::text));
    select coalesce(max(number), 0) + 1 into v_rnum from stock_reservations where tenant_id = v_tenant;
    v_resv := gen_random_uuid();
    insert into stock_reservations (
      id, tenant_id, number, store_id, channel, customer_name, customer_phone,
      pickup_code_hash, expires_at, notes, sale_order_id, created_by
    ) values (
      v_resv, v_tenant, v_rnum, v_store, 'pedido', left(v_name, 120), left(v_phone, 40),
      -- El retiro de un pedido se valida al levantarlo: este código no se usa.
      stock_reservation_code_hash(v_resv, gen_random_uuid()::text),
      v_until, 'Pedido del catálogo web N° ' || v_number, v_id, null
    );
    for v_r in
      select (e ->> 'product_id')::uuid as product_id, nullif(e ->> 'variant_id', '')::uuid as variant_id,
             (e ->> 'qty')::numeric as qty, (e ->> 'price')::numeric as price, ord
        from jsonb_array_elements(v_resv_its) with ordinality as a(e, ord)
    loop
      select * into v_info from warehouse_item_info(v_tenant, v_r.product_id, v_r.variant_id);
      insert into stock_reservation_items (
        tenant_id, reservation_id, store_id, product_id, variant_id, product_name, variant_label,
        sku, unit, qty, unit_price, sort
      ) values (
        v_tenant, v_resv, v_store, v_r.product_id, v_r.variant_id, v_info.product_name,
        v_info.variant_label, v_info.sku, v_info.unit, v_r.qty, v_r.price, v_r.ord - 1
      );
      v_units := v_units + v_r.qty;
      v_value := v_value + v_r.qty * v_r.price;
    end loop;
    update stock_reservations set total_units = v_units, total_value = round(v_value, 2) where id = v_resv;
    update sale_orders set reservation_id = v_resv where id = v_id;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
    values (v_tenant, null, 'stock_reservations', v_resv, 'stock_reservation_created',
            jsonb_build_object('number', v_rnum, 'store_id', v_store, 'channel', 'pedido',
                               'sale_order_id', v_id, 'total_units', v_units, 'expires_at', v_until,
                               'source', 'catalogo_publico'),
            v_store);
  end if;

  insert into catalog_order_attempts (tenant_id, ip_hash) values (v_tenant, v_iphash);

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
  values (v_tenant, null, 'sale_orders', v_id, 'sale_order_created',
          jsonb_build_object('number', v_number, 'store_id', v_store, 'fulfillment_store_id', v_ful,
                             'delivery_type', v_type, 'total', round(v_total, 2), 'reservation_id', v_resv,
                             'reserved_until', v_until, 'customer_name', v_name,
                             'source', 'catalogo_publico', 'payment_preference', v_pay),
          v_store);

  -- Aviso al negocio (centro de notificaciones): quien opera la sucursal del
  -- pedido o la de entrega. Nunca rompe el pedido.
  begin
    select coalesce(nullif(btrim(s.short_name), ''), s.name) into v_store_name from stores s where s.id = v_store;
    select coalesce(nullif(btrim(s.short_name), ''), s.name), s.address into v_ful_name, v_ful_addr
      from stores s where s.id = v_ful;
    v_disp := case when v_type = 'envio' then 'Envío a domicilio' else 'Retira en ' || coalesce(v_ful_name, 'la sucursal') end;
    for v_u in
      select tu.user_id, tu.role from tenant_users tu
       where tu.tenant_id = v_tenant and tu.status = 'active' and tu.role in ('owner', 'manager', 'cashier')
    loop
      if v_store = any (staff_allowed_store_ids(v_tenant, v_u.user_id, null, v_u.role, null))
         or v_ful = any (staff_allowed_store_ids(v_tenant, v_u.user_id, null, v_u.role, null)) then
        insert into notifications (target_tenant_id, target_user_id, type, severity, title, body,
                                   action_label, action_url, expires_at)
        values (v_tenant, v_u.user_id, 'pedidos', 'info',
                'Pedido nuevo del catálogo N° ' || v_number,
                v_name || ' · ' || _catalog_money(v_total) || ' · ' || v_disp
                  || case when v_pay = 'link' then ' · Quiere pagar con link' else '' end,
                'Ver pedidos', '/pedidos', now() + interval '7 days');
      end if;
    end loop;
  exception when others then
    raise warning 'catalog order notify: %', sqlerrm;
  end;

  -- Confirmación por email (cola del sistema, mailer de plataforma). Nunca
  -- rompe el pedido.
  -- SEC-52 >>>
  -- Tope de confirmaciones (ADR-256): por destinatario (sin el +etiqueta) y
  -- negocio cada 24 h y por negocio por hora. Pasado el tope el pedido sigue
  -- y el email no se encola; el motivo queda en sale_orders.confirmation_email.
  -- Corre bajo el advisory lock del negocio tomado arriba (sin carreras).
  if v_email is not null then
    v_rcpt := regexp_replace(v_email, '\+[^@]*@', '@');
    if (select count(*) from sale_orders o
         where o.tenant_id = v_tenant and o.confirmation_email = 'queued'
           and o.created_at > now() - interval '1 hour') >= c_mail_tenant_max then
      v_mail := 'skipped_business_cap';
    elsif (select count(*) from sale_orders o
            where o.tenant_id = v_tenant and o.confirmation_email = 'queued'
              and o.created_at > now() - interval '24 hours'
              and regexp_replace(o.customer_email, '\+[^@]*@', '@') = v_rcpt) >= c_mail_rcpt_max then
      v_mail := 'skipped_recipient_cap';
    end if;
  end if;
  -- <<< SEC-52
  if v_email is not null and v_mail is null then  -- SEC-52 era:   if v_email is not null then
    begin
      select coalesce(nullif(btrim(b.trade_name), ''), t.name) as name, b.logo_url, b.phone
        into v_brand
        from tenants t left join tenant_branding b on b.tenant_id = t.id
       where t.id = v_tenant;
      v_link := 'https://pos.soft.ninja/c/' || v_slug || '/pedido/' || v_token;
      v_html :=
        '<div style="font-family:-apple-system,BlinkMacSystemFont,''Segoe UI'',Roboto,Helvetica,Arial,sans-serif;'
        || 'background:#f3f2f8;padding:24px;color:#09051C">'
        || '<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:24px">'
        || '<p style="margin:0 0 4px;font-size:13px;color:#6b7280">' || _catalog_html(v_brand.name) || '</p>'
        || '<h1 style="margin:0 0 12px;font-size:20px">Recibimos tu pedido N° ' || v_number || '</h1>'
        || '<p style="margin:0 0 16px;font-size:14px">Hola ' || _catalog_html(split_part(v_name, ' ', 1))
        || ', el negocio ya tiene tu pedido. '
        || case when v_type = 'envio' then 'Te lo enviamos a ' || _catalog_html(v_addr) || '.'
                else 'Lo retirás en ' || _catalog_html(coalesce(v_ful_name, 'la sucursal'))
                     || coalesce(' (' || _catalog_html(v_ful_addr) || ')', '') || '.' end
        || '</p>'
        || coalesce((
             select '<table style="width:100%;border-collapse:collapse;font-size:14px">'
                    || string_agg('<tr><td style="padding:6px 0;border-bottom:1px solid #ebe9f2">'
                                  || _catalog_html((l ->> 'quantity')) || ' × ' || _catalog_html(l ->> 'name')
                                  || coalesce(' (' || _catalog_html(l ->> 'variantLabel') || ')', '')
                                  || '</td><td style="padding:6px 0;border-bottom:1px solid #ebe9f2;text-align:right">'
                                  || _catalog_money((l ->> 'unitPrice')::numeric * (l ->> 'quantity')::numeric)
                                  || '</td></tr>', '' order by o)
                    || '</table>'
               from jsonb_array_elements(v_lines) with ordinality as a(l, o)), '')
        || '<p style="margin:12px 0 0;font-size:16px;font-weight:700;text-align:right">Total '
        || _catalog_money(v_total) || '</p>'
        || case when v_code is not null
                then '<p style="margin:16px 0 0;font-size:14px">Código de retiro: <strong style="font-size:18px;letter-spacing:2px">'
                     || v_code || '</strong></p>' else '' end
        || '<p style="margin:16px 0 0;font-size:14px">'
        || case when v_pay = 'link' then 'El negocio te va a mandar el link de pago.'
                when v_type = 'envio' then 'Pagás cuando lo recibís.' else 'Pagás al retirar.' end
        || '</p>'
        || '<p style="margin:20px 0 0"><a href="' || _catalog_html(v_link)
        || '" style="display:inline-block;background:#09051C;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:8px;font-size:14px">Ver mi pedido</a></p>'
        || '</div></div>';
      perform enqueue_system_email(v_tenant, v_email, 'catalog_order_received',
                                   jsonb_build_object('number', v_number, 'business', v_brand.name, 'link', v_link),
                                   'Tu pedido N° ' || v_number || ' en ' || v_brand.name, v_html);
      v_mail := 'queued';  -- SEC-52
    exception when others then
      v_mail := 'failed';  -- SEC-52
      raise warning 'catalog order email: %', sqlerrm;
    end;
  end if;

  -- SEC-52 >>>
  if v_mail is not null then
    update sale_orders set confirmation_email = v_mail where id = v_id;
  end if;
  -- <<< SEC-52

  return jsonb_build_object('ok', true, 'number', v_number, 'total', round(v_total, 2), 'item_count', v_count,
                            'delivery_type', v_type, 'pickup_code', v_code, 'reserved_until', v_until,
                            'payment_preference', v_pay);
end;
$$;
revoke all on function public_catalog_order_create(text, jsonb) from public;
grant execute on function public_catalog_order_create(text, jsonb) to anon, authenticated;
