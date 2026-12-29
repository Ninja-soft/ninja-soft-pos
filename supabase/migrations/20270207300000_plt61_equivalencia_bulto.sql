-- =============================================================================
-- 20270207300000_plt61_equivalencia_bulto  (PLT-61 · F24 · H163, ADR-177)
--
-- Equivalencia por bulto en compras y precio por bulto en listas. BASE (sin
-- feature de plan nueva: H163 es BASE; las compras siguen bajo `compras` y
-- los precios por lista bajo `listas_precios`, como hasta ahora).
--
--   A) Renglones de compra con unidad (bulto, caja, pack de
--      product_sale_units): purchase_order_items, supplier_invoice_lines y
--      goods_receipt_items suman sale_unit_id, sale_unit_label,
--      sale_unit_units (coeficiente al momento de cargar: editar el bulto
--      después no cambia lo ya comprado), sale_unit_qty (bultos) y
--      sale_unit_cost (costo del bulto). qty y unit_cost SIGUEN en unidades
--      del artículo: recepciones, anulaciones, devoluciones, pendientes y
--      reportes leen lo de siempre.
--      Contrato de las RPC: en un renglón con sale_unit_id, qty son BULTOS
--      (entero) y unit_cost es el costo del BULTO. El servidor multiplica la
--      cantidad por el coeficiente para el stock y divide el costo por las
--      unidades (4 decimales, como unit_cost). El neto del renglón sale de
--      bultos × costo del bulto (sin arrastre de redondeo).
--      Recrea (copia literal de la última definición + bloques PLT-61):
--        purchase_order_save   (20261016100200_compras_ordenes_recepciones)
--        purchase_receive      (20261016100200_compras_ordenes_recepciones)
--        supplier_invoice_save_full (20270116100000_h167_compras)
--      El pesable no se combina con el bulto (regla de H163): lo corta
--      _purchase_sale_unit al comprar (y el guard de H163 no deja crear un
--      bulto activo en un pesable).
--   B) Precio por bulto en una lista: price_list_sale_unit_prices (lista,
--      bulto, precio), escrita sólo por la RPC price_list_sale_unit_price_set
--      (dueño o encargado, feature listas_precios, audit_logs, baja lógica).
--      Tabla aparte y no una columna en price_list_items a propósito: cada
--      lectura de price_list_items (resolver, catálogo, ML, editor,
--      importación y exportación) supone hoy "un precio unitario por lista,
--      artículo y variante"; una fila de bulto ahí se leería como precio
--      unitario. El POS lo aplica como precio propio del bulto en la lista
--      resuelta; el servidor sigue validando el precio unitario del renglón
--      expandido y cobra la diferencia como descuento del renglón (modelo de
--      ADR-177, sin tocar create_sale ni _resolve_unit_price).
--
-- RLS: la tabla nueva sólo lee el negocio (sin internal_scope ni
-- is_internal); sin insert/update/delete directo.
-- NO aplicada en ningún entorno al commitear.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Columnas de bulto en los renglones de compra.
-- -----------------------------------------------------------------------------
alter table public.purchase_order_items
  add column if not exists sale_unit_id    uuid references public.product_sale_units(id),
  add column if not exists sale_unit_label text,
  add column if not exists sale_unit_units int,
  add column if not exists sale_unit_qty   numeric(12,3),
  add column if not exists sale_unit_cost  numeric(14,4);

alter table public.supplier_invoice_lines
  add column if not exists sale_unit_id    uuid references public.product_sale_units(id),
  add column if not exists sale_unit_label text,
  add column if not exists sale_unit_units int,
  add column if not exists sale_unit_qty   numeric(12,3),
  add column if not exists sale_unit_cost  numeric(14,4);

alter table public.goods_receipt_items
  add column if not exists sale_unit_id    uuid references public.product_sale_units(id),
  add column if not exists sale_unit_label text,
  add column if not exists sale_unit_units int,
  add column if not exists sale_unit_qty   numeric(12,3),
  add column if not exists sale_unit_cost  numeric(14,4);

do $$
declare
  t text;
begin
  foreach t in array array['purchase_order_items', 'supplier_invoice_lines', 'goods_receipt_items'] loop
    if not exists (select 1 from pg_constraint where conname = t || '_sale_unit_chk') then
      execute format(
        'alter table public.%I add constraint %I check ('
        || '(sale_unit_id is null and sale_unit_units is null and sale_unit_qty is null and sale_unit_cost is null)'
        || ' or (sale_unit_id is not null and sale_unit_units between 2 and 10000'
        || ' and sale_unit_qty >= 0 and sale_unit_qty = trunc(sale_unit_qty)'
        || ' and (sale_unit_cost is null or sale_unit_cost >= 0)'
        || ' and (sale_unit_label is null or char_length(sale_unit_label) <= 40)))',
        t, t || '_sale_unit_chk');
    end if;
  end loop;
end;
$$;

create index if not exists purchase_order_items_sale_unit_idx
  on public.purchase_order_items(sale_unit_id) where sale_unit_id is not null;
create index if not exists supplier_invoice_lines_sale_unit_idx
  on public.supplier_invoice_lines(sale_unit_id) where sale_unit_id is not null;
create index if not exists goods_receipt_items_sale_unit_idx
  on public.goods_receipt_items(sale_unit_id) where sale_unit_id is not null;

comment on column public.purchase_order_items.sale_unit_id is
  'PLT-61 (H163): bulto con el que se pidió. qty_ordered y unit_cost siguen en unidades del artículo; sale_unit_qty = bultos, sale_unit_cost = costo del bulto.';
comment on column public.supplier_invoice_lines.sale_unit_id is
  'PLT-61 (H163): bulto facturado. qty y unit_cost en unidades del artículo; sale_unit_qty = bultos, sale_unit_cost = costo del bulto.';
comment on column public.goods_receipt_items.sale_unit_id is
  'PLT-61 (H163): bulto recibido. qty (stock) y unit_cost en unidades del artículo; sale_unit_qty = bultos.';

-- Bulto válido para comprar: del negocio y del artículo, vivo, y el artículo
-- no es pesable ni tiene variantes, series o es un servicio (regla de H163).
-- Devuelve la fila (units = coeficiente).
create or replace function public._purchase_sale_unit(p_tenant uuid, p_product uuid, p_sale_unit uuid)
returns public.product_sale_units
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v   product_sale_units;
  v_p record;
begin
  select * into v from product_sale_units u
   where u.id = p_sale_unit and u.tenant_id = p_tenant and u.product_id = p_product and u.deleted_at is null;
  if v.id is null then
    raise exception 'sale_unit_invalid' using errcode = 'P0001';
  end if;
  select p.unit, p.has_variants, p.is_serialized, p.is_service into v_p
    from products p where p.id = p_product and p.tenant_id = p_tenant;
  if coalesce(v_p.unit, 'un') = 'kg' then
    raise exception 'sale_unit_weighted_not_allowed' using errcode = 'P0001';
  end if;
  if coalesce(v_p.has_variants, false) or coalesce(v_p.is_serialized, false) or coalesce(v_p.is_service, false) then
    raise exception 'sale_unit_not_allowed' using errcode = 'P0001';
  end if;
  return v;
end;
$$;
revoke all on function public._purchase_sale_unit(uuid, uuid, uuid) from public, anon, authenticated;

-- purchase_order_save: copia de 20261016100200_compras_ordenes_recepciones (la
-- única definición) + los bloques PLT-61 (bulto del renglón).
create or replace function purchase_order_save(
  p_id                 uuid,
  p_supplier_id        uuid,
  p_store_id           uuid,
  p_expected_date      date,
  p_currency           text,
  p_fx_rate            numeric,
  p_discount_pct       numeric,
  p_payment_terms_days int,
  p_notes              text,
  p_items              jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := purchase_assert(true);
  v_o       purchase_orders;
  v_number  int;
  v_it      record;
  v_prod    record;
  v_var_id  uuid;
  v_var_lbl text;
  v_var_sku text;
  v_sp_sku  text;
  v_disc    numeric[];
  v_sort    int := 0;
  v_kind    text;
  -- PLT-61 >>> bulto del renglón: qty y unit_cost llegan por bulto.
  v_su      product_sale_units;
  v_qty     numeric;
  v_ucost   numeric;
  v_net     numeric;
  -- <<< PLT-61
  v_cur     text := upper(coalesce(nullif(trim(p_currency), ''), 'ARS'));
  v_fx      numeric := case when upper(coalesce(nullif(trim(p_currency), ''), 'ARS')) = 'ARS'
                            then 1 else coalesce(p_fx_rate, 0) end;
begin
  if p_supplier_id is null or not exists (
    select 1 from suppliers where id = p_supplier_id and tenant_id = v_tenant and deleted_at is null
  ) then
    raise exception 'supplier_not_found';
  end if;
  if p_store_id is null or not exists (
    select 1 from stores where id = p_store_id and tenant_id = v_tenant and deleted_at is null and is_active
  ) then
    raise exception 'store_not_found';
  end if;
  if v_cur !~ '^[A-Z]{3}$' then
    raise exception 'invalid_currency';
  end if;
  if v_fx <= 0 then
    raise exception 'invalid_fx_rate';
  end if;
  if coalesce(p_discount_pct, 0) < 0 or coalesce(p_discount_pct, 0) >= 100 then
    raise exception 'invalid_discount';
  end if;
  if p_items is not null and jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid_items';
  end if;

  if p_id is null then
    perform pg_advisory_xact_lock(hashtext('purchase_order_number:' || v_tenant::text));
    select coalesce(max(number), 0) + 1 into v_number from purchase_orders where tenant_id = v_tenant;
    insert into purchase_orders (tenant_id, number, supplier_id, store_id, status, expected_date, currency,
                                 fx_rate, discount_pct, payment_terms_days, notes, created_by)
    values (v_tenant, v_number, p_supplier_id, p_store_id, 'draft', p_expected_date, v_cur, v_fx,
            coalesce(p_discount_pct, 0), p_payment_terms_days,
            nullif(trim(coalesce(p_notes, '')), ''), auth.uid())
    returning * into v_o;
    v_kind := 'created';
  else
    v_o := purchase_order_lock(v_tenant, p_id);
    if v_o.status <> 'draft' then
      raise exception 'invalid_transition: % -> draft', v_o.status;
    end if;
    update purchase_orders
       set supplier_id = p_supplier_id,
           store_id = p_store_id,
           expected_date = p_expected_date,
           currency = v_cur,
           fx_rate = v_fx,
           discount_pct = coalesce(p_discount_pct, 0),
           payment_terms_days = p_payment_terms_days,
           notes = nullif(trim(coalesce(p_notes, '')), '')
     where id = v_o.id
    returning * into v_o;
    delete from purchase_order_items where order_id = v_o.id;
    v_kind := 'updated';
  end if;

  for v_it in
    select (e.value ->> 'product_id')::uuid as product_id,
           (e.value ->> 'variant_id')::uuid as variant_id,
           (e.value ->> 'qty')::numeric as qty,
           coalesce((e.value ->> 'unit_cost')::numeric, 0) as unit_cost,
           e.value -> 'discounts' as discounts,
           (e.value ->> 'tax_rate')::numeric as tax_rate,
           nullif(trim(coalesce(e.value ->> 'supplier_sku', '')), '') as supplier_sku,
           nullif(trim(coalesce(e.value ->> 'notes', '')), '') as notes,
           (nullif(e.value ->> 'sale_unit_id', ''))::uuid as sale_unit_id -- PLT-61
      from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) as e(value)
  loop
    if v_it.product_id is null or coalesce(v_it.qty, 0) <= 0 then
      raise exception 'invalid_qty';
    end if;
    if v_it.unit_cost < 0 then
      raise exception 'invalid_cost';
    end if;
    select id, name, sku, unit, is_kit, has_variants, tax_rate into v_prod
      from products
     where id = v_it.product_id and tenant_id = v_tenant and deleted_at is null;
    if v_prod.id is null then
      raise exception 'product_not_found';
    end if;
    if coalesce(v_prod.is_kit, false) then
      raise exception 'kit_not_purchasable';
    end if;

    v_var_id := null; v_var_lbl := null; v_var_sku := null;
    if coalesce(v_prod.has_variants, false) then
      if v_it.variant_id is null then
        raise exception 'variant_required';
      end if;
      select id, option1 || coalesce(' / ' || option2, ''), sku
        into v_var_id, v_var_lbl, v_var_sku
        from product_variants
       where id = v_it.variant_id and product_id = v_prod.id and tenant_id = v_tenant and deleted_at is null;
      if v_var_id is null then
        raise exception 'variant_not_found';
      end if;
    elsif v_it.variant_id is not null then
      raise exception 'variant_not_allowed';
    end if;

    v_disc := '{}';
    if v_it.discounts is not null and jsonb_typeof(v_it.discounts) = 'array' then
      select coalesce(array_agg(x.v::numeric order by x.ord), '{}') into v_disc
        from jsonb_array_elements_text(v_it.discounts) with ordinality as x(v, ord)
       where nullif(x.v, '') is not null and x.v::numeric <> 0;
    end if;
    if exists (select 1 from unnest(v_disc) d where d < 0 or d >= 100) then
      raise exception 'invalid_discount';
    end if;

    select sp.supplier_sku into v_sp_sku
      from supplier_products sp
     where sp.supplier_id = p_supplier_id and sp.product_id = v_prod.id
       and sp.variant_id is not distinct from v_var_id and sp.deleted_at is null
     limit 1;

    -- PLT-61 >>> por bulto: el stock y el costo quedan por unidad del
    -- artículo; el neto sale de bultos × costo del bulto.
    v_su := null;
    v_qty := v_it.qty;
    v_ucost := v_it.unit_cost;
    v_net := purchase_line_net(v_it.qty, v_it.unit_cost, v_disc);
    if v_it.sale_unit_id is not null then
      v_su := _purchase_sale_unit(v_tenant, v_prod.id, v_it.sale_unit_id);
      if v_it.qty <> trunc(v_it.qty) then
        raise exception 'sale_unit_quantity_invalid' using errcode = 'P0001';
      end if;
      v_qty := v_it.qty * v_su.units;
      v_ucost := round(v_it.unit_cost / v_su.units, 4);
    end if;
    -- <<< PLT-61

    v_sort := v_sort + 1;
    insert into purchase_order_items (tenant_id, order_id, product_id, variant_id, product_name, variant_label,
                                      sku, supplier_sku, unit, qty_ordered, unit_cost, discounts, tax_rate,
                                      line_net, notes, sort,
                                      sale_unit_id, sale_unit_label, sale_unit_units, sale_unit_qty, sale_unit_cost)
    values (v_tenant, v_o.id, v_prod.id, v_var_id, v_prod.name, v_var_lbl,
            coalesce(v_var_sku, v_prod.sku), coalesce(v_it.supplier_sku, v_sp_sku), coalesce(v_prod.unit, 'un'),
            v_qty, v_ucost, v_disc, coalesce(v_it.tax_rate, v_prod.tax_rate, 21),
            v_net, v_it.notes, v_sort,
            v_su.id, case when v_su.id is not null then left(v_su.label || ' x ' || v_su.units, 40) end,
            v_su.units, case when v_su.id is not null then v_it.qty end,
            case when v_su.id is not null then v_it.unit_cost end);
  end loop;

  v_o := purchase_order_recalc(v_o.id);
  perform purchase_log(v_tenant, 'order', v_o.id, v_kind, case when v_kind = 'created' then null else 'draft' end,
                       'draft', null, jsonb_build_object('number', v_o.number, 'items', v_sort, 'total', v_o.total));
  return v_o.id;
end;
$$;
revoke all on function purchase_order_save(uuid, uuid, uuid, date, text, numeric, numeric, int, text, jsonb) from public, anon;
grant execute on function purchase_order_save(uuid, uuid, uuid, date, text, numeric, numeric, int, text, jsonb) to authenticated;

-- purchase_receive: copia de 20261016100200_compras_ordenes_recepciones (la
-- única definición) + los bloques PLT-61 (bulto del renglón).
create or replace function purchase_receive(
  p_order_id      uuid,
  p_store_id      uuid,
  p_supplier_id   uuid,
  p_received_date date,
  p_remito_number text,
  p_currency      text,
  p_fx_rate       numeric,
  p_items         jsonb,
  p_close         boolean default false,
  p_notes         text default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant   uuid := purchase_assert(false);
  v_role     text := stock_my_role();
  v_set      purchase_settings;
  v_o        purchase_orders;
  v_r        goods_receipts;
  v_number   int;
  v_store    uuid;
  v_supplier uuid;
  v_cur      text;
  v_fx       numeric;
  v_in       record;
  v_oi       purchase_order_items;
  v_prod     record;
  v_var_id   uuid;
  v_var_lbl  text;
  v_var_sku  text;
  v_cost     numeric;
  v_cost_ars numeric;
  v_stock    numeric;
  v_avg      numeric;
  v_item_id  uuid;
  v_sort     int := 0;
  v_units    numeric := 0;
  v_value    numeric := 0;
  v_open     boolean;
  v_to       text;
  v_from     text;
  -- PLT-61 >>> bulto del renglón: qty y unit_cost llegan por bulto.
  v_su       product_sale_units;
  v_su_qty   numeric;
  v_su_cost  numeric;
  -- <<< PLT-61
begin
  v_set := purchase_settings_for(v_tenant);
  if not (v_role in ('owner', 'manager') or (v_role = 'cashier' and v_set.cashier_can_receive)) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid_items';
  end if;

  if p_order_id is not null then
    v_o := purchase_order_lock(v_tenant, p_order_id);
    if v_o.status not in ('sent', 'partially_received') then
      raise exception 'invalid_transition: % -> received', v_o.status;
    end if;
    v_from := v_o.status;
    v_store := v_o.store_id;
    v_supplier := v_o.supplier_id;
    v_cur := v_o.currency;
    v_fx := case when v_o.currency = 'ARS' then 1 else coalesce(nullif(p_fx_rate, 0), v_o.fx_rate) end;
  else
    if not v_set.allow_free_receipts and v_role <> 'owner' then
      raise exception 'free_receipt_not_allowed';
    end if;
    v_store := p_store_id;
    v_supplier := p_supplier_id;
    v_cur := upper(coalesce(nullif(trim(p_currency), ''), 'ARS'));
    v_fx := case when v_cur = 'ARS' then 1 else coalesce(p_fx_rate, 0) end;
    if v_supplier is not null and not exists (
      select 1 from suppliers where id = v_supplier and tenant_id = v_tenant and deleted_at is null
    ) then
      raise exception 'supplier_not_found';
    end if;
  end if;

  if v_cur !~ '^[A-Z]{3}$' then
    raise exception 'invalid_currency';
  end if;
  if v_fx <= 0 then
    raise exception 'invalid_fx_rate';
  end if;
  if v_store is null or not exists (
    select 1 from stores where id = v_store and tenant_id = v_tenant and deleted_at is null
  ) then
    raise exception 'store_not_found';
  end if;
  if v_role <> 'owner' and not user_can_access_store(v_store) then
    raise exception 'store_forbidden' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('goods_receipt_number:' || v_tenant::text));
  select coalesce(max(number), 0) + 1 into v_number from goods_receipts where tenant_id = v_tenant;
  insert into goods_receipts (tenant_id, number, order_id, supplier_id, store_id, received_date, remito_number,
                              currency, fx_rate, notes, created_by)
  values (v_tenant, v_number, p_order_id, v_supplier, v_store, coalesce(p_received_date, current_date),
          nullif(trim(coalesce(p_remito_number, '')), ''), v_cur, v_fx,
          nullif(trim(coalesce(p_notes, '')), ''), auth.uid())
  returning * into v_r;

  perform set_config('ninja.cost_source', 'receipt', true);
  perform set_config('ninja.cost_reference', v_r.id::text, true);

  for v_in in
    select (x.value ->> 'order_item_id')::uuid as order_item_id,
           (x.value ->> 'product_id')::uuid as product_id,
           (x.value ->> 'variant_id')::uuid as variant_id,
           coalesce((x.value ->> 'qty')::numeric, 0) as qty,
           (x.value ->> 'unit_cost')::numeric as unit_cost,
           nullif(trim(coalesce(x.value ->> 'reason', '')), '') as reason,
           nullif(trim(coalesce(x.value ->> 'lot_code', '')), '') as lot_code,
           (nullif(x.value ->> 'expires_on', ''))::date as expires_on,
           (x.value ->> 'weight_kg')::numeric as weight_kg,
           (x.value ->> 'volume_m3')::numeric as volume_m3,
           nullif(trim(coalesce(x.value ->> 'notes', '')), '') as notes,
           (nullif(x.value ->> 'sale_unit_id', ''))::uuid as sale_unit_id -- PLT-61
      from jsonb_array_elements(p_items) as x(value)
  loop
    if v_in.qty < 0 then
      raise exception 'invalid_qty';
    end if;
    v_oi := null;
    if v_in.order_item_id is not null then
      if p_order_id is null then
        raise exception 'order_item_without_order';
      end if;
      select * into v_oi from purchase_order_items
       where id = v_in.order_item_id and order_id = p_order_id
       for update;
      if v_oi.id is null then
        raise exception 'item_not_found';
      end if;
      if v_oi.qty_received + v_in.qty > v_oi.qty_ordered and not v_set.allow_over_receive then
        raise exception 'over_receive_not_allowed: %', v_oi.product_name;
      end if;
    elsif v_in.product_id is null then
      raise exception 'product_required';
    end if;

    -- PLT-61 >>> por bulto: desde acá qty y unit_cost quedan en unidades del
    -- artículo (stock = bultos × coeficiente; costo = costo del bulto /
    -- coeficiente). El control de sobre-recepción de arriba corrió con los
    -- bultos (nunca más que las unidades): se repite con las unidades.
    v_su := null;
    v_su_qty := null;
    v_su_cost := null;
    if v_in.sale_unit_id is not null then
      v_su := _purchase_sale_unit(v_tenant, coalesce(v_oi.product_id, v_in.product_id), v_in.sale_unit_id);
      if v_in.qty <> trunc(v_in.qty) then
        raise exception 'sale_unit_quantity_invalid' using errcode = 'P0001';
      end if;
      v_su_qty := v_in.qty;
      v_in.qty := v_in.qty * v_su.units;
      if v_in.unit_cost is not null then
        v_su_cost := v_in.unit_cost;
        v_in.unit_cost := round(v_in.unit_cost / v_su.units, 4);
      end if;
      if v_oi.id is not null and v_oi.qty_received + v_in.qty > v_oi.qty_ordered and not v_set.allow_over_receive then
        raise exception 'over_receive_not_allowed: %', v_oi.product_name;
      end if;
    end if;
    -- <<< PLT-61

    select id, name, sku, unit, is_kit, has_variants, track_stock, stock, last_cost, avg_cost, cost, tax_rate
      into v_prod
      from products
     where id = coalesce(v_oi.product_id, v_in.product_id) and tenant_id = v_tenant and deleted_at is null
     for update;
    if v_prod.id is null then
      raise exception 'product_not_found';
    end if;
    if coalesce(v_prod.is_kit, false) then
      raise exception 'kit_not_purchasable';
    end if;

    v_var_id := coalesce(v_oi.variant_id, v_in.variant_id);
    v_var_lbl := v_oi.variant_label;
    v_var_sku := null;
    if coalesce(v_prod.has_variants, false) then
      if v_var_id is null then
        raise exception 'variant_required';
      end if;
      select id, option1 || coalesce(' / ' || option2, ''), sku
        into v_var_id, v_var_lbl, v_var_sku
        from product_variants
       where id = v_var_id and product_id = v_prod.id and tenant_id = v_tenant;
      if v_var_id is null then
        raise exception 'variant_not_found';
      end if;
    elsif v_var_id is not null then
      raise exception 'variant_not_allowed';
    end if;

    v_cost := coalesce(v_in.unit_cost,
                       case when v_oi.id is not null
                            then purchase_unit_net(v_oi.unit_cost, v_oi.discounts, v_o.discount_pct) end,
                       0);
    -- PLT-61 >>> la OC se pidió por bulto: el costo por unidad sale del
    -- costo del bulto (sin el redondeo intermedio de unit_cost).
    if v_in.unit_cost is null and v_oi.id is not null and v_oi.sale_unit_cost is not null
       and coalesce(v_oi.sale_unit_units, 0) > 0 then
      v_cost := round(purchase_unit_net(v_oi.sale_unit_cost, v_oi.discounts, v_o.discount_pct) / v_oi.sale_unit_units, 4);
    end if;
    if v_su.id is not null and v_su_cost is null then
      -- El bulto de la OC: su costo neto, sin pasar por el costo por unidad.
      if v_oi.id is not null and v_oi.sale_unit_cost is not null and v_oi.sale_unit_units = v_su.units then
        v_su_cost := purchase_unit_net(v_oi.sale_unit_cost, v_oi.discounts, v_o.discount_pct);
      else
        v_su_cost := round(v_cost * v_su.units, 4);
      end if;
    end if;
    -- <<< PLT-61
    if v_cost < 0 then
      raise exception 'invalid_cost';
    end if;
    v_cost_ars := round(v_cost * v_fx, 4);

    -- Stock total antes de esta línea (para el promedio ponderado).
    if coalesce(v_prod.has_variants, false) then
      select coalesce(sum(stock), 0) into v_stock
        from product_variants where product_id = v_prod.id and deleted_at is null;
    else
      v_stock := coalesce(v_prod.stock, 0);
    end if;

    v_sort := v_sort + 1;
    insert into goods_receipt_items (tenant_id, receipt_id, order_item_id, product_id, variant_id, product_name,
                                     variant_label, sku, unit, qty_expected, qty, difference_reason, unit_cost,
                                     unit_cost_ars, valued_unit_cost, tax_rate, weight_kg, volume_m3, lot_code,
                                     expires_on, notes, sort)
    values (v_tenant, v_r.id, v_oi.id, v_prod.id, v_var_id, v_prod.name, v_var_lbl,
            coalesce(v_var_sku, v_oi.sku, v_prod.sku), coalesce(v_prod.unit, 'un'),
            case when v_oi.id is not null then greatest(v_oi.qty_ordered - v_oi.qty_received, 0) end,
            v_in.qty, v_in.reason, v_cost, v_cost_ars, v_cost_ars,
            coalesce(v_oi.tax_rate, v_prod.tax_rate, 21), v_in.weight_kg, v_in.volume_m3, v_in.lot_code,
            v_in.expires_on, v_in.notes, v_sort)
    returning id into v_item_id;

    -- PLT-61 >>>
    if v_su.id is not null then
      update goods_receipt_items
         set sale_unit_id = v_su.id,
             sale_unit_label = left(v_su.label || ' x ' || v_su.units, 40),
             sale_unit_units = v_su.units,
             sale_unit_qty = v_su_qty,
             sale_unit_cost = v_su_cost
       where id = v_item_id;
    end if;
    -- <<< PLT-61

    if v_oi.id is not null then
      update purchase_order_items
         set qty_received = qty_received + v_in.qty
       where id = v_oi.id;
    end if;

    if v_in.qty > 0 then
      -- Stock: total consolidado + movimiento con sucursal (ADR-046).
      if coalesce(v_prod.track_stock, true) then
        if v_var_id is null then
          update products set stock = stock + v_in.qty, updated_at = now() where id = v_prod.id;
        else
          update product_variants set stock = stock + v_in.qty, updated_at = now() where id = v_var_id;
        end if;
        insert into stock_movements (tenant_id, product_id, variant_id, store_id, delta, reason, reference_id,
                                     notes, created_by)
        values (v_tenant, v_prod.id, v_var_id, v_store, v_in.qty, 'purchase', v_r.id,
                'Recepción REC-' || lpad(v_number::text, 6, '0')
                  || case when v_o.id is not null then ' (OC-' || lpad(v_o.number::text, 6, '0') || ')' else '' end,
                auth.uid());
        v_avg := purchase_weighted_avg(v_stock, coalesce(v_prod.avg_cost, v_prod.last_cost, v_prod.cost),
                                       v_in.qty, v_cost_ars);
      else
        v_avg := v_cost_ars;
      end if;

      update products
         set last_cost = v_cost_ars, avg_cost = v_avg, updated_at = now()
       where id = v_prod.id;

      -- Último costo del producto en este proveedor (en la moneda de la compra).
      if v_supplier is not null then
        update supplier_products
           set last_cost = v_cost, currency = v_cur, last_cost_at = now()
         where supplier_id = v_supplier and product_id = v_prod.id
           and variant_id is not distinct from v_var_id and deleted_at is null;
        if not found then
          insert into supplier_products (tenant_id, supplier_id, product_id, variant_id, supplier_sku,
                                         last_cost, currency, last_cost_at)
          values (v_tenant, v_supplier, v_prod.id, v_var_id, v_oi.supplier_sku, v_cost, v_cur, now());
        end if;
      end if;

      if v_in.lot_code is not null or v_in.expires_on is not null then
        insert into product_lots (tenant_id, product_id, variant_id, store_id, receipt_item_id, lot_code,
                                  expires_on, qty_received, unit_cost)
        values (v_tenant, v_prod.id, v_var_id, v_store, v_item_id, v_in.lot_code, v_in.expires_on,
                v_in.qty, v_cost_ars);
      end if;

      v_units := v_units + v_in.qty;
      v_value := v_value + v_in.qty * v_cost_ars;
    end if;
  end loop;

  perform set_config('ninja.cost_source', '', true);
  perform set_config('ninja.cost_reference', '', true);

  if v_sort = 0 then
    raise exception 'receipt_empty';
  end if;
  if v_units <= 0 and not (p_order_id is not null and p_close) then
    raise exception 'nothing_to_receive';
  end if;

  update goods_receipts
     set total_units = v_units, total_cost = round(v_value, 2)
   where id = v_r.id
  returning * into v_r;

  if p_order_id is not null then
    v_o := purchase_order_recalc(p_order_id);
    select exists (
      select 1 from purchase_order_items where order_id = p_order_id and qty_received < qty_ordered
    ) into v_open;

    if p_close or not v_open then
      if v_set.require_difference_reason and exists (
        select 1 from purchase_order_items oi
         where oi.order_id = p_order_id and oi.qty_received <> oi.qty_ordered
           and not exists (select 1 from goods_receipt_items gi
                            where gi.order_item_id = oi.id and gi.difference_reason is not null)
      ) then
        raise exception 'difference_reason_required';
      end if;
      v_to := 'received';
    else
      v_to := 'partially_received';
    end if;

    update purchase_orders
       set status = v_to,
           received_at = case when v_to = 'received' then now() else received_at end,
           close_reason = case when v_to = 'received' and v_open
                               then coalesce(nullif(trim(coalesce(p_notes, '')), ''), 'Cerrada con faltante')
                               else close_reason end
     where id = p_order_id;
    if v_to is distinct from v_from then
      perform purchase_log(v_tenant, 'order', p_order_id, v_to, v_from, v_to, null,
                           jsonb_build_object('receipt_id', v_r.id, 'units', v_units));
    end if;
  end if;

  perform purchase_log(v_tenant, 'receipt', v_r.id, 'created', null, 'posted', p_notes,
                       jsonb_build_object('number', v_number, 'order_id', p_order_id, 'store_id', v_store,
                                          'units', v_units, 'value', round(v_value, 2)));
  return v_r.id;
end;
$$;
revoke all on function purchase_receive(uuid, uuid, uuid, date, text, text, numeric, jsonb, boolean, text) from public, anon;
grant execute on function purchase_receive(uuid, uuid, uuid, date, text, text, numeric, jsonb, boolean, text) to authenticated;

-- supplier_invoice_save_full: copia de 20270116100000_h167_compras (la única
-- definición) + los bloques PLT-61 (bulto del renglón).
create or replace function public.supplier_invoice_save_full(
  p_id uuid, p jsonb, p_receipt_ids uuid[] default null, p_lines jsonb default null, p_store_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := _purchase_write_assert();
  v_before  supplier_invoices;
  v_inv     supplier_invoices;
  v_id      uuid;
  v_l       record;
  v_sort    int := 0;
  v_net     numeric;
  v_sum     numeric := 0;
  v_items   jsonb := '[]'::jsonb;
  v_rec     uuid;
  v_cae     text := nullif(regexp_replace(coalesce(p ->> 'cae', ''), '\D', '', 'g'), '');
  v_source  text := coalesce(nullif(p ->> 'source', ''), 'manual');
  v_has_items boolean := false;
  -- PLT-61 >>> bulto del renglón: qty y unit_cost llegan por bulto.
  v_su      product_sale_units;
  -- <<< PLT-61
begin
  if p_lines is not null and jsonb_typeof(p_lines) <> 'array' then
    raise exception 'invalid_lines';
  end if;
  if p_lines is not null then
    select exists (select 1 from jsonb_array_elements(p_lines) x where x ->> 'kind' = 'item') into v_has_items;
  end if;
  if p_id is not null then
    select * into v_before from supplier_invoices where id = p_id and tenant_id = v_tenant;
    if v_has_items then
      raise exception 'invoice_items_only_on_create';
    end if;
  end if;

  v_id := supplier_invoice_save(p_id, p, p_receipt_ids);

  update supplier_invoices
     set cae = v_cae,
         cae_due = (nullif(p ->> 'cae_due', ''))::date,
         source = case when p_id is null then v_source else source end
   where id = v_id
  returning * into v_inv;

  if p_lines is not null then
    update supplier_invoice_lines set deleted_at = now()
     where invoice_id = v_id and kind = 'expense' and deleted_at is null;
    select coalesce(max(sort), 0) into v_sort from supplier_invoice_lines where invoice_id = v_id;

    for v_l in
      select x.kind, x.product_id, x.variant_id, nullif(btrim(coalesce(x.description, '')), '') as description,
             x.qty, x.unit_cost, coalesce(x.vat_rate, 21) as vat_rate, x.net, x.account_id,
             x.sale_unit_id -- PLT-61
        from jsonb_to_recordset(p_lines)
          as x(kind text, product_id uuid, variant_id uuid, description text, qty numeric, unit_cost numeric,
               vat_rate numeric, net numeric, account_id uuid,
               sale_unit_id uuid) -- PLT-61
    loop
      if v_l.kind not in ('item', 'expense') then
        raise exception 'invalid_lines';
      end if;
      if v_l.vat_rate not in (0, 2.5, 5, 10.5, 21, 27) then
        raise exception 'invalid_vat_rate';
      end if;
      if v_l.kind = 'item' then
        if v_l.product_id is null or coalesce(v_l.qty, 0) <= 0 or coalesce(v_l.unit_cost, -1) < 0 then
          raise exception 'invalid_lines';
        end if;
        v_net := round(v_l.qty * v_l.unit_cost, 2);
        v_items := v_items || jsonb_build_array(jsonb_build_object(
          'product_id', v_l.product_id, 'variant_id', v_l.variant_id, 'qty', v_l.qty, 'unit_cost', v_l.unit_cost));
        -- PLT-61 >>> por bulto: el neto es bultos × costo del bulto (lo que
        -- dice la factura); purchase_receive recibe el bulto y convierte a
        -- unidades del artículo.
        v_su := null;
        if v_l.sale_unit_id is not null then
          v_su := _purchase_sale_unit(v_tenant, v_l.product_id, v_l.sale_unit_id);
          if v_l.qty <> trunc(v_l.qty) then
            raise exception 'sale_unit_quantity_invalid' using errcode = 'P0001';
          end if;
          v_items := jsonb_set(v_items, array[(jsonb_array_length(v_items) - 1)::text, 'sale_unit_id'], to_jsonb(v_su.id));
        end if;
        -- <<< PLT-61
      else
        v_net := round(coalesce(v_l.net, 0), 2);
        if v_net <= 0 or v_l.description is null then
          raise exception 'invalid_lines';
        end if;
        if v_l.account_id is not null and not exists (
          select 1 from acc_accounts a
           where a.id = v_l.account_id and a.tenant_id = v_tenant and a.deleted_at is null and a.imputable
        ) then
          raise exception 'account_not_imputable';
        end if;
      end if;
      v_sort := v_sort + 1;
      v_sum := v_sum + v_net;
      insert into supplier_invoice_lines (tenant_id, invoice_id, kind, product_id, variant_id, description, qty,
                                          unit_cost, vat_rate, net, account_id, sort)
      values (v_tenant, v_id, v_l.kind, v_l.product_id, v_l.variant_id, left(v_l.description, 200),
              case when v_l.kind = 'item' then v_l.qty end, case when v_l.kind = 'item' then v_l.unit_cost end,
              v_l.vat_rate, v_net, case when v_l.kind = 'expense' then v_l.account_id end, v_sort);
      -- PLT-61 >>> el renglón queda por unidad del artículo, con el bulto.
      if v_l.kind = 'item' and v_su.id is not null then
        update supplier_invoice_lines
           set qty = v_l.qty * v_su.units,
               unit_cost = round(v_l.unit_cost / v_su.units, 4),
               sale_unit_id = v_su.id,
               sale_unit_label = left(v_su.label || ' x ' || v_su.units, 40),
               sale_unit_units = v_su.units,
               sale_unit_qty = v_l.qty,
               sale_unit_cost = v_l.unit_cost
         where invoice_id = v_id and sort = v_sort and deleted_at is null;
      end if;
      -- <<< PLT-61
    end loop;

    -- Lo que suman los renglones no puede superar el neto del comprobante.
    select coalesce(sum(l.net), 0) into v_sum
      from supplier_invoice_lines l
     where l.invoice_id = v_id and l.deleted_at is null;
    if v_sum > v_inv.net_total + v_inv.exempt_amount + v_inv.non_taxed_amount + 0.01 then
      raise exception 'lines_exceed_invoice';
    end if;

    if jsonb_array_length(v_items) > 0 then
      if p_store_id is null then
        raise exception 'store_required';
      end if;
      v_rec := purchase_receive(null, p_store_id, v_inv.supplier_id, v_inv.issue_date, null, v_inv.currency,
                                v_inv.fx_rate, v_items, false,
                                'Factura ' || v_inv.letter || ' ' || lpad(v_inv.point_of_sale::text, 5, '0') || '-'
                                  || lpad(v_inv.number::text, 8, '0'));
      update goods_receipts set invoice_id = v_id where id = v_rec;
      -- Cada renglón con su ítem de la recepción (mismo orden).
      update supplier_invoice_lines l
         set receipt_item_id = ri.id
        from (select g.id, row_number() over (order by g.sort) as rn
                from goods_receipt_items g where g.receipt_id = v_rec) ri
        join (select l2.id, row_number() over (order by l2.sort) as rn
                from supplier_invoice_lines l2
               where l2.invoice_id = v_id and l2.kind = 'item' and l2.deleted_at is null) li on li.rn = ri.rn
       where l.id = li.id;
    end if;

    -- Edición que sólo cambia los gastos: el trigger del asiento no se
    -- dispara (no cambian los importes), se rehace acá.
    if p_id is not null and acc_tenant_active(v_tenant)
       and (v_before.total, v_before.vat_lines, v_before.other_taxes, v_before.issue_date, v_before.kind,
            v_before.fx_rate, v_before.supplier_id, v_before.letter, v_before.point_of_sale, v_before.number)
           is not distinct from
           (v_inv.total, v_inv.vat_lines, v_inv.other_taxes, v_inv.issue_date, v_inv.kind, v_inv.fx_rate,
            v_inv.supplier_id, v_inv.letter, v_inv.point_of_sale, v_inv.number) then
      perform acc_sync_safe(v_tenant, 'supplier_invoice', v_id, true);
    end if;

    perform purchase_log(v_tenant, 'invoice', v_id, 'lines_saved', 'posted', 'posted', null,
                         jsonb_build_object('lines', v_sort, 'receipt_id', v_rec, 'lines_net', v_sum));
  end if;
  return v_id;
end;
$$;
revoke all on function public.supplier_invoice_save_full(uuid, jsonb, uuid[], jsonb, uuid) from public, anon;
grant execute on function public.supplier_invoice_save_full(uuid, jsonb, uuid[], jsonb, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- B) Precio por bulto en una lista de precios.
-- -----------------------------------------------------------------------------
create table if not exists public.price_list_sale_unit_prices (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references public.tenants(id) on delete cascade,
  price_list_id uuid not null references public.price_lists(id) on delete cascade,
  sale_unit_id  uuid not null references public.product_sale_units(id) on delete cascade,
  price         numeric(12,2) not null check (price > 0),
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  deleted_at    timestamptz
);

comment on table public.price_list_sale_unit_prices is
  'PLT-61 (H163): precio de un bulto (product_sale_units) en una lista. Sin fila = el bulto se deriva como siempre (precio propio o N × unitario con descuento). Se escribe sólo con price_list_sale_unit_price_set.';

create unique index if not exists uq_price_list_sale_unit_prices
  on public.price_list_sale_unit_prices(price_list_id, sale_unit_id) where deleted_at is null;
create index if not exists price_list_sale_unit_prices_tenant_idx
  on public.price_list_sale_unit_prices(tenant_id);
create index if not exists price_list_sale_unit_prices_unit_idx
  on public.price_list_sale_unit_prices(sale_unit_id);

drop trigger if exists set_updated_at_price_list_sale_unit_prices on public.price_list_sale_unit_prices;
create trigger set_updated_at_price_list_sale_unit_prices
  before update on public.price_list_sale_unit_prices
  for each row execute function set_updated_at();

alter table public.price_list_sale_unit_prices enable row level security;
drop policy if exists price_list_sale_unit_prices_select on public.price_list_sale_unit_prices;
create policy price_list_sale_unit_prices_select on public.price_list_sale_unit_prices
  for select to authenticated
  using (tenant_id = (select current_tenant_id()));

revoke all on table public.price_list_sale_unit_prices from anon, authenticated;
grant select on table public.price_list_sale_unit_prices to authenticated;

-- Fija (o quita, con p_price null) el precio del bulto en la lista. Dueño o
-- encargado, con la feature listas_precios (la misma que pide escribir en
-- price_list_items). Audita antes de responder.
create or replace function public.price_list_sale_unit_price_set(p_list uuid, p_sale_unit uuid, p_price numeric)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_before price_list_sale_unit_prices;
  v_after  price_list_sale_unit_prices;
  v_unit   product_sale_units;
begin
  if v_tenant is null or coalesce(stock_my_role() in ('owner', 'manager'), false) is not true then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'listas_precios') then
    raise exception 'feature_not_in_plan: listas_precios' using errcode = 'P0001';
  end if;
  if p_list is null or not exists (
    select 1 from price_lists l where l.id = p_list and l.tenant_id = v_tenant and l.deleted_at is null
  ) then
    raise exception 'price_list_not_found' using errcode = 'P0001';
  end if;
  select * into v_unit from product_sale_units u
   where u.id = p_sale_unit and u.tenant_id = v_tenant and u.deleted_at is null;
  if v_unit.id is null then
    raise exception 'sale_unit_invalid' using errcode = 'P0001';
  end if;
  if p_price is not null and (p_price <= 0 or p_price >= 10000000000) then
    raise exception 'invalid_price' using errcode = 'P0001';
  end if;

  perform pg_advisory_xact_lock(hashtext('price_list_sale_unit:' || p_list::text || ':' || p_sale_unit::text));
  select * into v_before from price_list_sale_unit_prices x
   where x.price_list_id = p_list and x.sale_unit_id = p_sale_unit and x.deleted_at is null
   for update;

  if p_price is null then
    if v_before.id is null then
      return null;
    end if;
    update price_list_sale_unit_prices set deleted_at = now() where id = v_before.id
    returning * into v_after;
  elsif v_before.id is not null then
    update price_list_sale_unit_prices set price = round(p_price, 2) where id = v_before.id
    returning * into v_after;
  else
    insert into price_list_sale_unit_prices (tenant_id, price_list_id, sale_unit_id, price)
    values (v_tenant, p_list, p_sale_unit, round(p_price, 2))
    returning * into v_after;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'price_list_sale_unit_prices', v_after.id,
          case when p_price is null then 'price_list_sale_unit_price_removed'
               when v_before.id is null then 'price_list_sale_unit_price_created'
               else 'price_list_sale_unit_price_updated' end,
          case when v_before.id is null then null
               else jsonb_build_object('price', v_before.price) end,
          jsonb_build_object('price_list_id', p_list, 'sale_unit_id', p_sale_unit, 'product_id', v_unit.product_id,
                             'units', v_unit.units, 'price', case when p_price is null then null else v_after.price end));
  return v_after.id;
end;
$$;
revoke all on function public.price_list_sale_unit_price_set(uuid, uuid, numeric) from public, anon;
grant execute on function public.price_list_sale_unit_price_set(uuid, uuid, numeric) to authenticated;
