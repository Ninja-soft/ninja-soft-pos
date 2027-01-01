-- =============================================================================
-- 20270214100000_prd18_reversion_importaciones  (PRD-18 · H34 / TX-4, ADR-308)
--
-- Extiende los lotes reversibles de PRD-17 (ADR-306) a las demás
-- importaciones: stock por sucursal, stock por depósito, listas de precios,
-- sucursales, planes de garantía y motivos de devolución. Cada aplicación
-- deja un lote (`import_batches`) y cada fila tocada su imagen previa
-- (`import_batch_rows`); `import_revert` las deshace con dry-run.
--
-- Cómo se revierte cada entidad:
--   • Stock por sucursal (`stock`): la imagen previa es la cantidad anterior
--     y el lote guarda la diferencia que aplicó. Deshacer NUNCA reescribe el
--     saldo: genera un movimiento compensatorio (stock_movements, motivo
--     `import_revert`, reference_id = lote) por la diferencia contraria, así
--     las ventas posteriores se respetan (aviso `later_movements`). Mínimo,
--     máximo y ubicación vuelven a los anteriores si nadie los cambió después
--     (si no, se dejan: aviso `settings_kept`).
--   • Stock por depósito (`warehouse_stock`): igual, con warehouse_apply por
--     la diferencia contraria (valida el disponible del salón) y auditoría.
--   • Listas de precios (`price_lists`): el precio vuelve al anterior si
--     sigue siendo el que dejó el lote; el precio de lista que creó el lote se
--     borra (igual que price_bulk_revert); el precio programado que todavía
--     no se aplicó se cancela (si ya se aplicó: omitido, `schedule_applied`).
--   • Sucursales, garantías y motivos: lo creado pasa a baja lógica
--     (`deleted_at`, nunca DELETE); lo actualizado vuelve campo por campo. Una
--     sucursal creada que ya tiene ventas, turnos o stock no se archiva
--     (`skipped_in_use`).
--   • "Cambiado después" = la imagen actual no tiene el hash que dejó el lote
--     (misma regla que PRD-17) → `skipped_changed`.
--
-- Cambios de esquema:
--   • import_batches.entity admite las 6 entidades nuevas.
--   • import_batch_rows: acciones `adjust` (stock) y `schedule` (precio
--     programado), estado `skipped_in_use`, columnas `meta` (sucursal,
--     depósito, lista, variante, diferencia) y `label` (nombre legible para
--     el historial "Ver detalle").
--   • stock_movements.reason admite `import_revert`.
--
-- Recrea (copias con bloques `-- PRD-18`, mismas firmas):
--   de 20270213120000 (PRD-17): _import_track, _import_with_batch,
--     _import_revert_run, import_revert.
--   de 20261104100100: _import_stock_run, _import_price_lists_run,
--     _import_stores_run, _import_warranty_plans_run,
--     _import_return_reasons_run, import_stock, import_price_lists,
--     import_stores, import_warranty_plans, import_return_reasons.
--   de 20261107200300: _import_warehouse_stock_run, import_warehouse_stock.
-- Funciones nuevas: _import_row_image, _import_row_label, _import_track_row,
--   _import_entity_feature, _import_stock_compensate, _import_revert_other.
-- No toca create_sale, _import_exec ni las funciones de productos/clientes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Esquema
-- -----------------------------------------------------------------------------
alter table import_batches drop constraint if exists import_batches_entity_check;
alter table import_batches
  add constraint import_batches_entity_check
  check (entity in ('products', 'customers', 'stock', 'warehouse_stock', 'price_lists',
                    'stores', 'warranty_plans', 'return_reasons'));

alter table import_batch_rows add column if not exists meta jsonb;
alter table import_batch_rows add column if not exists label text;
alter table import_batch_rows drop constraint if exists import_batch_rows_label_check;
alter table import_batch_rows
  add constraint import_batch_rows_label_check check (label is null or char_length(label) <= 200);

alter table import_batch_rows drop constraint if exists import_batch_rows_action_check;
alter table import_batch_rows
  add constraint import_batch_rows_action_check
  check (action in ('create', 'update', 'adjust', 'schedule'));

-- create / schedule no tienen imagen previa; update / adjust sí.
alter table import_batch_rows drop constraint if exists import_batch_rows_before;
alter table import_batch_rows
  add constraint import_batch_rows_before
  check ((action in ('create', 'schedule')) = (before is null));

alter table import_batch_rows drop constraint if exists import_batch_rows_revert_status_check;
alter table import_batch_rows
  add constraint import_batch_rows_revert_status_check
  check (revert_status is null or revert_status in
         ('reverted', 'skipped_changed', 'skipped_missing', 'skipped_in_use', 'error'));

comment on column import_batch_rows.meta is
  'PRD-18 (ADR-308): datos para revertir la fila: store_id / warehouse_id / list_id / variant_id / schedule_id y, en stock, la diferencia aplicada (delta) y si tocó mínimo/máximo/ubicación (settings).';
comment on column import_batch_rows.label is
  'PRD-18 (ADR-308): nombre legible de la fila (producto · sucursal, sucursal, plan…) para el historial de importaciones.';

-- Motivo del movimiento compensatorio (copia de la lista de 20261022100000 +
-- import_revert). not valid, igual que la anterior.
alter table stock_movements drop constraint if exists stock_movements_reason_check;
alter table stock_movements
  add constraint stock_movements_reason_check
  check (reason in ('purchase','sale','sale_void','adjustment','transfer','loss','return',
                    'production','count','transfer_out','transfer_in','transfer_return',
                    'purchase_return','purchase_void','import_revert'))
  not valid;

-- -----------------------------------------------------------------------------
-- B) Imagen, nombre y registro de una fila del lote
-- -----------------------------------------------------------------------------
-- Imagen actual de lo que la importación puede tocar (null = ya no existe).
-- Es la que se hashea al aplicar (after_hash) y al revertir.
create or replace function _import_row_image(p_entity text, p_tenant uuid, p_id uuid, p_meta jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_meta  jsonb := coalesce(p_meta, '{}'::jsonb);
  v_var   uuid := nullif(v_meta ->> 'variant_id', '')::uuid;
  v_list  uuid := nullif(v_meta ->> 'list_id', '')::uuid;
  v_img   jsonb;
begin
  if p_entity = 'products' then
    select _import_product_image(p) into v_img from products p where p.id = p_id and p.tenant_id = p_tenant;
  elsif p_entity = 'customers' then
    select _import_customer_image(c) into v_img from customers c where c.id = p_id and c.tenant_id = p_tenant;
  elsif p_entity = 'stock' then
    if not exists (select 1 from products where id = p_id and tenant_id = p_tenant and deleted_at is null) then
      return null;
    end if;
    select jsonb_build_object('min_qty', ps.min_qty, 'max_qty', ps.max_qty, 'location', ps.location)
      into v_img
      from product_stock ps
     where ps.store_id = nullif(v_meta ->> 'store_id', '')::uuid and ps.product_id = p_id
       and ps.variant_id is not distinct from v_var;
    v_img := coalesce(v_img, jsonb_build_object('min_qty', null, 'max_qty', null, 'location', null));
  elsif p_entity = 'warehouse_stock' then
    if not exists (select 1 from products where id = p_id and tenant_id = p_tenant and deleted_at is null)
       or not exists (select 1 from warehouses
                       where id = nullif(v_meta ->> 'warehouse_id', '')::uuid
                         and tenant_id = p_tenant and deleted_at is null) then
      return null;
    end if;
    v_img := '{}'::jsonb;
  elsif p_entity = 'price_lists' then
    if v_meta ? 'schedule_id' then
      select jsonb_build_object('status', s.status) into v_img
        from price_schedules s
       where s.id = nullif(v_meta ->> 'schedule_id', '')::uuid and s.tenant_id = p_tenant;
    elsif v_list is null and v_var is null then
      select jsonb_build_object('price', p.price) into v_img
        from products p where p.id = p_id and p.tenant_id = p_tenant and p.deleted_at is null;
    elsif v_list is null then
      select jsonb_build_object('price', v.price_override) into v_img
        from product_variants v
       where v.id = v_var and v.product_id = p_id and v.tenant_id = p_tenant and v.deleted_at is null;
    else
      select jsonb_build_object('price', i.price) into v_img
        from price_list_items i
        join price_lists l on l.id = i.price_list_id and l.deleted_at is null
       where i.price_list_id = v_list and i.product_id = p_id and i.variant_id is not distinct from v_var
         and i.tenant_id = p_tenant;
    end if;
  elsif p_entity = 'stores' then
    select jsonb_build_object(
      'name', s.name, 'code', s.code, 'short_name', s.short_name, 'address', s.address, 'city', s.city,
      'province', s.province, 'postal_code', s.postal_code, 'phone', s.phone, 'email', s.email,
      'afip_pos_number', s.afip_pos_number, 'notes', s.notes, 'deleted_at', s.deleted_at)
      into v_img
      from stores s where s.id = p_id and s.tenant_id = p_tenant;
  elsif p_entity = 'warranty_plans' then
    select jsonb_build_object(
      'label', w.label, 'months', w.months, 'price', w.price, 'price_pct', w.price_pct,
      'commission_pct', w.commission_pct, 'description', w.description, 'sort', w.sort,
      'is_active', w.is_active, 'deleted_at', w.deleted_at)
      into v_img
      from warranty_plans w where w.id = p_id and w.tenant_id = p_tenant;
  elsif p_entity = 'return_reasons' then
    select jsonb_build_object(
      'label', rr.label, 'code', rr.code, 'stock_destination', rr.stock_destination, 'sort', rr.sort,
      'is_active', rr.is_active, 'deleted_at', rr.deleted_at)
      into v_img
      from return_reasons rr where rr.id = p_id and rr.tenant_id = p_tenant;
  end if;
  return v_img;
end;
$$;
revoke all on function _import_row_image(text, uuid, uuid, jsonb) from public, anon, authenticated;

-- Nombre legible de la fila para el historial (producto · sucursal, etc.).
create or replace function _import_row_label(p_entity text, p_tenant uuid, p_id uuid, p_meta jsonb)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_meta jsonb := coalesce(p_meta, '{}'::jsonb);
  v_name text;
  v_var  text;
  v_ctx  text;
begin
  if p_entity in ('products', 'stock', 'warehouse_stock', 'price_lists') then
    select name into v_name from products where id = p_id and tenant_id = p_tenant;
    select v.option1 || coalesce(' / ' || v.option2, '') into v_var
      from product_variants v where v.id = nullif(v_meta ->> 'variant_id', '')::uuid;
    if v_var is not null then v_name := v_name || ' (' || v_var || ')'; end if;
    if p_entity = 'stock' then
      select coalesce(short_name, name) into v_ctx from stores where id = nullif(v_meta ->> 'store_id', '')::uuid;
    elsif p_entity = 'warehouse_stock' then
      select name into v_ctx from warehouses where id = nullif(v_meta ->> 'warehouse_id', '')::uuid;
    elsif p_entity = 'price_lists' then
      if nullif(v_meta ->> 'list_id', '') is null then
        v_ctx := 'Precio de venta';
      else
        select name into v_ctx from price_lists where id = (v_meta ->> 'list_id')::uuid;
      end if;
    end if;
  elsif p_entity = 'customers' then
    select name into v_name from customers where id = p_id and tenant_id = p_tenant;
  elsif p_entity = 'stores' then
    select name into v_name from stores where id = p_id and tenant_id = p_tenant;
  elsif p_entity = 'warranty_plans' then
    select label into v_name from warranty_plans where id = p_id and tenant_id = p_tenant;
  elsif p_entity = 'return_reasons' then
    select label into v_name from return_reasons where id = p_id and tenant_id = p_tenant;
  end if;
  return left(concat_ws(' · ', v_name, v_ctx), 200);
end;
$$;
revoke all on function _import_row_label(text, uuid, uuid, jsonb) from public, anon, authenticated;

-- Registra una fila aplicada en el lote en curso (ninja.import_batch, local a
-- la transacción). Sin lote (dry-run) no hace nada. La imagen aplicada se lee
-- acá, después de los triggers.
create or replace function _import_track_row(p_tenant uuid, p_id uuid, p_action text,
                                             p_before jsonb, p_meta jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch  uuid := nullif(current_setting('ninja.import_batch', true), '')::uuid;
  v_entity text;
begin
  if v_batch is null then return; end if;
  select entity into v_entity from import_batches where id = v_batch;
  insert into import_batch_rows (tenant_id, batch_id, entity_id, action, before, after_hash, meta, label)
  values (p_tenant, v_batch, p_id, p_action,
          case when p_action in ('update', 'adjust') then p_before end,
          md5(coalesce(_import_row_image(v_entity, p_tenant, p_id, p_meta), '{}'::jsonb)::text),
          p_meta,
          _import_row_label(v_entity, p_tenant, p_id, p_meta));
end;
$$;
revoke all on function _import_track_row(uuid, uuid, text, jsonb, jsonb) from public, anon, authenticated;

-- Copia de 20270213120000 (PRD-17) + el nombre legible de la fila.
create or replace function _import_track(p_tenant uuid, p_id uuid, p_action text,
                                         p_before jsonb, p_after jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch uuid := nullif(current_setting('ninja.import_batch', true), '')::uuid;
begin
  if v_batch is null then return; end if;
  insert into import_batch_rows (tenant_id, batch_id, entity_id, action, before, after_hash,
                                 label) -- PRD-18
  values (p_tenant, v_batch, p_id, p_action,
          case when p_action = 'update' then p_before end, md5(p_after::text),
          -- PRD-18: nombre legible para el historial.
          (select _import_row_label(b.entity, p_tenant, p_id, null) from import_batches b where b.id = v_batch));
end;
$$;
revoke all on function _import_track(uuid, uuid, text, jsonb, jsonb) from public, anon, authenticated;

-- Feature de plan que exige cada entidad (además de importacion_excel).
create or replace function _import_entity_feature(p_entity text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case p_entity
           when 'products' then 'productos'
           when 'customers' then 'clientes'
           when 'stock' then 'stock'
           when 'warehouse_stock' then 'depositos'
           when 'warranty_plans' then 'garantias'
           when 'return_reasons' then 'devoluciones'
           else null -- price_lists y stores: sin feature propia (como al importar)
         end;
$$;
revoke all on function _import_entity_feature(text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- C) Lote: _import_with_batch (copia de 20270213120000 con más entidades)
-- -----------------------------------------------------------------------------
create or replace function _import_with_batch(p_entity text, p_feature text, p_rows jsonb,
                                              p_apply boolean, p_file text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid;
  v_batch  uuid;
  v_res    jsonb;
begin
  -- PRD-18: las entidades con lote reversible.
  if p_entity not in ('products', 'customers', 'stock', 'warehouse_stock', 'price_lists',
                      'stores', 'warranty_plans', 'return_reasons') then
    raise exception 'invalid_entity' using errcode = '22023';
  end if;
  if not coalesce(p_apply, false) then
    return _import_exec(p_entity, p_feature, p_rows, false, p_file);
  end if;
  -- Guardas antes de escribir el lote (_import_exec las vuelve a correr).
  v_tenant := _import_guard(p_feature, p_rows);
  insert into import_batches (tenant_id, entity, file_name, created_by, total_rows)
  values (v_tenant, p_entity, left(nullif(btrim(coalesce(p_file, '')), ''), 255), auth.uid(),
          jsonb_array_length(p_rows))
  returning id into v_batch;

  perform set_config('ninja.import_batch', v_batch::text, true);
  v_res := _import_exec(p_entity, p_feature, p_rows, true, p_file);
  perform set_config('ninja.import_batch', '', true);

  update import_batches
     set created_count = coalesce((v_res ->> 'created')::int, 0),
         updated_count = coalesce((v_res ->> 'updated')::int, 0),
         skipped_count = coalesce((v_res ->> 'skipped')::int, 0),
         error_count   = coalesce((v_res ->> 'errors')::int, 0),
         tracked_count = (select count(*) from import_batch_rows where batch_id = v_batch)
   where id = v_batch;
  return v_res || jsonb_build_object('batch_id', v_batch);
end;
$$;
revoke all on function _import_with_batch(text, text, jsonb, boolean, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) Stock por sucursal (copia de 20261104100100 con bloques PRD-18)
-- -----------------------------------------------------------------------------
create or replace function _import_stock_run(p_tenant uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        jsonb;
  v_out    jsonb := '[]'::jsonb;
  v_row    int;
  v_store  text;
  v_sid    uuid;
  v_item   record;
  v_qty    numeric;
  v_min    numeric;
  v_max    numeric;
  v_loc    text;
  v_cur    product_stock;
  v_has    boolean;
  v_done   boolean;
  v_set    boolean; -- PRD-18
  v_after  numeric; -- PRD-18
begin
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_store := _import_txt(r, 'store');
      v_qty   := _import_num(r, 'qty');
      v_min   := _import_num(r, 'min_qty');
      v_max   := _import_num(r, 'max_qty');
      v_loc   := _import_txt(r, 'location');
      v_done  := false;
      v_set   := false; -- PRD-18

      if v_store is null then
        v_sid := stock_default_store(p_tenant);
      else
        select id into v_sid from stores
         where tenant_id = p_tenant and deleted_at is null
           and (lower(code) = lower(v_store) or lower(name) = lower(v_store))
         order by (lower(code) = lower(v_store)) desc nulls last
         limit 1;
      end if;
      if v_sid is null then raise exception 'import_store_not_found'; end if;

      select * into v_item from _import_find_item(p_tenant, _import_txt(r, 'sku'), _import_txt(r, 'barcode'));
      if v_item.product_id is null then raise exception 'import_product_not_found'; end if;
      if v_qty is null and v_min is null and v_max is null and v_loc is null then
        raise exception 'import_nothing_to_do';
      end if;

      select * into v_cur from product_stock
       where store_id = v_sid and product_id = v_item.product_id
         and variant_id is not distinct from v_item.variant_id;
      v_has := v_cur.id is not null;

      if v_qty is not null and v_qty is distinct from coalesce(v_cur.qty, 0) then
        if v_qty < 0 then raise exception 'invalid_qty'; end if;
        perform adjust_store_stock(v_sid, v_item.product_id, v_item.variant_id, v_qty, 'set',
                                   'adjustment', 'Importación XLSX');
        v_done := true;
      end if;

      if (v_min is not null or v_max is not null or v_loc is not null)
         and (coalesce(v_min, v_cur.min_qty), coalesce(v_max, v_cur.max_qty), coalesce(v_loc, v_cur.location))
             is distinct from (v_cur.min_qty, v_cur.max_qty, v_cur.location) then
        perform set_store_stock_settings(v_sid, v_item.product_id, v_item.variant_id,
                                         coalesce(v_min, v_cur.min_qty), coalesce(v_max, v_cur.max_qty),
                                         coalesce(v_loc, v_cur.location));
        v_done := true;
        v_set := true; -- PRD-18
      end if;

      -- PRD-18: fila del lote. La imagen previa es la cantidad y los ajustes
      -- anteriores; el lote guarda la diferencia aplicada para compensarla.
      if v_done then
        select qty into v_after from product_stock
         where store_id = v_sid and product_id = v_item.product_id
           and variant_id is not distinct from v_item.variant_id;
        perform _import_track_row(p_tenant, v_item.product_id, 'adjust',
          jsonb_build_object('qty', coalesce(v_cur.qty, 0), 'min_qty', v_cur.min_qty,
                             'max_qty', v_cur.max_qty, 'location', v_cur.location),
          jsonb_build_object('store_id', v_sid, 'variant_id', v_item.variant_id,
                             'delta', coalesce(v_after, 0) - coalesce(v_cur.qty, 0), 'settings', v_set));
      end if;

      if not v_done then
        v_out := _import_out(v_out, v_row, 'skip', 'unchanged');
      elsif v_has then
        v_out := _import_out(v_out, v_row, 'update');
      else
        v_out := _import_out(v_out, v_row, 'create');
      end if;
    exception when others then
      v_out := _import_out(v_out, v_row, 'error', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_stock_run(uuid, jsonb) from public, anon, authenticated;

create or replace function import_stock(p_rows jsonb, p_apply boolean default false, p_file_name text default null)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select _import_with_batch('stock', 'stock', p_rows, p_apply, p_file_name); -- PRD-18: con lote
$$;
revoke all on function import_stock(jsonb, boolean, text) from public, anon;
grant execute on function import_stock(jsonb, boolean, text) to authenticated;

-- -----------------------------------------------------------------------------
-- E) Stock por depósito (copia de 20261107200300 con bloques PRD-18)
-- -----------------------------------------------------------------------------
create or replace function _import_warehouse_stock_run(p_tenant uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r      jsonb;
  v_out  jsonb := '[]'::jsonb;
  v_row  int;
  v_sid  uuid;
  v_wid  uuid;
  v_item record;
  v_qty  numeric;
  v_cur  numeric;
begin
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_sid := _import_store(p_tenant, _import_txt(r, 'store'));
      v_wid := _import_warehouse(p_tenant, _import_txt(r, 'warehouse_code'), v_sid, _import_txt(r, 'warehouse'));
      if v_wid is null then raise exception 'import_warehouse_not_found'; end if;
      select * into v_item from _import_find_item(p_tenant, _import_txt(r, 'sku'), _import_txt(r, 'barcode'));
      if v_item.product_id is null then raise exception 'import_product_not_found'; end if;
      v_qty := _import_num(r, 'qty');
      if v_qty is null or v_qty < 0 then raise exception 'invalid_qty'; end if;

      select qty into v_cur from warehouse_stock
       where warehouse_id = v_wid and product_id = v_item.product_id
         and variant_id is not distinct from v_item.variant_id;

      if coalesce(v_cur, 0) = v_qty then
        v_out := _import_out(v_out, v_row, 'skip', 'unchanged');
      else
        perform warehouse_stock_set(v_wid, v_item.product_id, v_item.variant_id, v_qty, 'Importación XLSX');
        -- PRD-18: fila del lote con la cantidad anterior y la diferencia.
        perform _import_track_row(p_tenant, v_item.product_id, 'adjust',
          jsonb_build_object('qty', coalesce(v_cur, 0)),
          jsonb_build_object('warehouse_id', v_wid, 'variant_id', v_item.variant_id,
                             'delta', v_qty - coalesce(v_cur, 0)));
        v_out := _import_out(v_out, v_row, case when v_cur is null then 'create' else 'update' end);
      end if;
    exception when others then
      v_out := _import_out(v_out, v_row, 'error', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_warehouse_stock_run(uuid, jsonb) from public, anon, authenticated;

create or replace function import_warehouse_stock(p_rows jsonb, p_apply boolean default false, p_file_name text default null)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select _import_with_batch('warehouse_stock', 'depositos', p_rows, p_apply, p_file_name); -- PRD-18: con lote
$$;
revoke all on function import_warehouse_stock(jsonb, boolean, text) from public, anon;
grant execute on function import_warehouse_stock(jsonb, boolean, text) to authenticated;

-- -----------------------------------------------------------------------------
-- F) Listas de precios (copia de 20261104100100 con bloques PRD-18)
-- -----------------------------------------------------------------------------
create or replace function _import_price_lists_run(p_tenant uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        jsonb;
  v_out    jsonb := '[]'::jsonb;
  v_row    int;
  v_list   text;
  v_lid    uuid;
  v_item   record;
  v_price  numeric;
  v_eff    timestamptz;
  v_cur    numeric;
  v_exists boolean;
  v_sched  uuid; -- PRD-18
begin
  perform set_config('ninja.price_source', 'import', true);
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_list  := _import_txt(r, 'list');
      v_price := round(_import_num(r, 'price'), 2);
      v_eff   := nullif(btrim(coalesce(r ->> 'effective_at', '')), '')::timestamptz;
      if v_price is null or v_price < 0 then raise exception 'import_price_invalid'; end if;

      v_lid := null;
      if v_list is not null and lower(v_list) not in ('precio de venta', 'precio base', 'base') then
        select id into v_lid from price_lists
         where tenant_id = p_tenant and deleted_at is null and lower(name) = lower(v_list)
         order by created_at limit 1;
        if v_lid is null then raise exception 'import_list_not_found'; end if;
        if not tenant_has_feature_for(p_tenant, 'listas_precios') then
          raise exception 'feature_not_in_plan: listas_precios';
        end if;
      end if;

      select * into v_item from _import_find_item(p_tenant, _import_txt(r, 'sku'), _import_txt(r, 'barcode'));
      if v_item.product_id is null then raise exception 'import_product_not_found'; end if;

      v_exists := true;
      if v_lid is null then
        if v_item.variant_id is null then
          select price into v_cur from products where id = v_item.product_id;
        else
          select price_override into v_cur from product_variants where id = v_item.variant_id;
        end if;
      else
        select price into v_cur from price_list_items
         where price_list_id = v_lid and product_id = v_item.product_id
           and variant_id is not distinct from v_item.variant_id;
        v_exists := found;
      end if;

      if v_eff is not null and v_eff > now() then
        insert into price_schedules (tenant_id, list_id, product_id, variant_id, price, effective_at, status, source)
        values (p_tenant, v_lid, v_item.product_id, v_item.variant_id, v_price, v_eff, 'scheduled', 'import')
        returning id into v_sched; -- PRD-18
        -- PRD-18: precio programado en el lote (se cancela al deshacer).
        perform _import_track_row(p_tenant, v_item.product_id, 'schedule', null,
          jsonb_build_object('list_id', v_lid, 'variant_id', v_item.variant_id, 'schedule_id', v_sched));
        v_out := _import_out(v_out, v_row, 'update', 'scheduled');
      elsif v_exists and v_cur is not distinct from v_price then
        v_out := _import_out(v_out, v_row, 'skip', 'unchanged');
      else
        perform _price_write(p_tenant, v_lid, v_item.product_id, v_item.variant_id, v_price);
        -- PRD-18: precio anterior (o creado por el lote) en el lote.
        perform _import_track_row(p_tenant, v_item.product_id,
          case when v_exists then 'update' else 'create' end,
          case when v_exists then jsonb_build_object('price', v_cur) end,
          jsonb_build_object('list_id', v_lid, 'variant_id', v_item.variant_id));
        v_out := _import_out(v_out, v_row, case when v_exists then 'update' else 'create' end);
      end if;
    exception when others then
      v_out := _import_out(v_out, v_row, 'error', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_price_lists_run(uuid, jsonb) from public, anon, authenticated;

create or replace function import_price_lists(p_rows jsonb, p_apply boolean default false, p_file_name text default null)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select _import_with_batch('price_lists', null, p_rows, p_apply, p_file_name); -- PRD-18: con lote
$$;
revoke all on function import_price_lists(jsonb, boolean, text) from public, anon;
grant execute on function import_price_lists(jsonb, boolean, text) to authenticated;

-- -----------------------------------------------------------------------------
-- G) Sucursales (copia de 20261104100100 con bloques PRD-18)
-- -----------------------------------------------------------------------------
create or replace function _import_stores_run(p_tenant uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r       jsonb;
  v_out   jsonb := '[]'::jsonb;
  v_row   int;
  v_name  text;
  v_code  text;
  v_short text;
  v_addr  text;
  v_city  text;
  v_prov  text;
  v_cp    text;
  v_phone text;
  v_email text;
  v_pos   int;
  v_notes text;
  v_id    uuid;
  v_old   stores;
  v_before jsonb; -- PRD-18
begin
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_name  := _import_txt(r, 'name');
      v_code  := _import_txt(r, 'code');
      v_short := _import_txt(r, 'short_name');
      v_addr  := _import_txt(r, 'address');
      v_city  := _import_txt(r, 'city');
      v_prov  := _import_txt(r, 'province');
      v_cp    := _import_txt(r, 'postal_code');
      v_phone := _import_txt(r, 'phone');
      v_email := _import_txt(r, 'email');
      v_pos   := _import_num(r, 'afip_pos_number')::int;
      v_notes := _import_txt(r, 'notes');

      v_id := null;
      if v_code is not null then
        select id into v_id from stores
         where tenant_id = p_tenant and deleted_at is null and lower(code) = lower(v_code) limit 1;
      end if;
      if v_id is null and v_name is not null then
        select id into v_id from stores
         where tenant_id = p_tenant and deleted_at is null and lower(name) = lower(v_name)
         order by created_at limit 1;
      end if;

      if v_id is null then
        if v_name is null then raise exception 'import_name_required'; end if;
        insert into stores (tenant_id, name, code, short_name, address, city, province, postal_code,
                            phone, email, afip_pos_number, notes)
        values (p_tenant, v_name, v_code, v_short, v_addr, v_city, v_prov, v_cp, v_phone, v_email,
                v_pos, v_notes)
        returning id into v_id; -- PRD-18
        perform _import_track_row(p_tenant, v_id, 'create', null, null); -- PRD-18
        v_out := _import_out(v_out, v_row, 'create');
      else
        select * into v_old from stores where id = v_id for update;
        if (v_old.name, v_old.code, v_old.short_name, v_old.address, v_old.city, v_old.province,
            v_old.postal_code, v_old.phone, v_old.email, v_old.afip_pos_number, v_old.notes)
           is not distinct from
           (coalesce(v_name, v_old.name), coalesce(v_code, v_old.code), coalesce(v_short, v_old.short_name),
            coalesce(v_addr, v_old.address), coalesce(v_city, v_old.city), coalesce(v_prov, v_old.province),
            coalesce(v_cp, v_old.postal_code), coalesce(v_phone, v_old.phone), coalesce(v_email, v_old.email),
            coalesce(v_pos, v_old.afip_pos_number), coalesce(v_notes, v_old.notes)) then
          v_out := _import_out(v_out, v_row, 'skip', 'unchanged');
        else
          v_before := _import_row_image('stores', p_tenant, v_id, null); -- PRD-18
          update stores
             set name            = coalesce(v_name, name),
                 code            = coalesce(v_code, code),
                 short_name      = coalesce(v_short, short_name),
                 address         = coalesce(v_addr, address),
                 city            = coalesce(v_city, city),
                 province        = coalesce(v_prov, province),
                 postal_code     = coalesce(v_cp, postal_code),
                 phone           = coalesce(v_phone, phone),
                 email           = coalesce(v_email, email),
                 afip_pos_number = coalesce(v_pos, afip_pos_number),
                 notes           = coalesce(v_notes, notes)
           where id = v_id and tenant_id = p_tenant;
          perform _import_track_row(p_tenant, v_id, 'update', v_before, null); -- PRD-18
          v_out := _import_out(v_out, v_row, 'update');
        end if;
      end if;
    exception when others then
      v_out := _import_out(v_out, v_row, 'error', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_stores_run(uuid, jsonb) from public, anon, authenticated;

create or replace function import_stores(p_rows jsonb, p_apply boolean default false, p_file_name text default null)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select _import_with_batch('stores', null, p_rows, p_apply, p_file_name); -- PRD-18: con lote
$$;
revoke all on function import_stores(jsonb, boolean, text) from public, anon;
grant execute on function import_stores(jsonb, boolean, text) to authenticated;

-- -----------------------------------------------------------------------------
-- H) Planes de garantía extendida (copia de 20261104100100 con bloques PRD-18)
-- -----------------------------------------------------------------------------
create or replace function _import_warranty_plans_run(p_tenant uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        jsonb;
  v_out    jsonb := '[]'::jsonb;
  v_row    int;
  v_label  text;
  v_months int;
  v_price  numeric;
  v_pct    numeric;
  v_comm   numeric;
  v_desc   text;
  v_sort   int;
  v_active boolean;
  v_id     uuid;
  v_old    warranty_plans;
  v_before jsonb; -- PRD-18
begin
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_label  := _import_txt(r, 'label');
      v_months := _import_num(r, 'months')::int;
      v_price  := _import_num(r, 'price');
      v_pct    := _import_num(r, 'price_pct');
      v_comm   := _import_num(r, 'commission_pct');
      v_desc   := _import_txt(r, 'description');
      v_sort   := _import_num(r, 'sort')::int;
      v_active := _import_bool(r, 'is_active');

      if v_label is null then raise exception 'import_name_required'; end if;
      if v_months is not null and v_months < 0 then raise exception 'import_months_invalid'; end if;
      if v_price is not null and v_price < 0 then raise exception 'import_price_invalid'; end if;
      if (v_pct is not null and (v_pct < 0 or v_pct > 100))
         or (v_comm is not null and (v_comm < 0 or v_comm > 100)) then
        raise exception 'import_pct_invalid';
      end if;

      -- PRD-18: sólo planes vivos (deshacer un alta deja el plan dado de baja;
      -- una importación posterior crea uno nuevo en vez de editar el borrado).
      select id into v_id from warranty_plans
       where tenant_id = p_tenant and lower(label) = lower(v_label) and deleted_at is null
       order by created_at limit 1;

      if v_id is null then
        insert into warranty_plans (tenant_id, label, months, price, price_pct, commission_pct,
                                    description, sort, is_active)
        values (p_tenant, v_label, coalesce(v_months, 0), coalesce(v_price, 0), coalesce(v_pct, 0),
                coalesce(v_comm, 0), v_desc, coalesce(v_sort, 0), coalesce(v_active, true))
        returning id into v_id; -- PRD-18
        perform _import_track_row(p_tenant, v_id, 'create', null, null); -- PRD-18
        v_out := _import_out(v_out, v_row, 'create');
      else
        select * into v_old from warranty_plans where id = v_id for update;
        if (v_old.months, v_old.price, v_old.price_pct, v_old.commission_pct, v_old.description,
            v_old.sort, v_old.is_active)
           is not distinct from
           (coalesce(v_months, v_old.months), coalesce(v_price, v_old.price), coalesce(v_pct, v_old.price_pct),
            coalesce(v_comm, v_old.commission_pct), coalesce(v_desc, v_old.description),
            coalesce(v_sort, v_old.sort), coalesce(v_active, v_old.is_active)) then
          v_out := _import_out(v_out, v_row, 'skip', 'unchanged');
        else
          v_before := _import_row_image('warranty_plans', p_tenant, v_id, null); -- PRD-18
          update warranty_plans
             set months         = coalesce(v_months, months),
                 price          = coalesce(v_price, price),
                 price_pct      = coalesce(v_pct, price_pct),
                 commission_pct = coalesce(v_comm, commission_pct),
                 description    = coalesce(v_desc, description),
                 sort           = coalesce(v_sort, sort),
                 is_active      = coalesce(v_active, is_active)
           where id = v_id and tenant_id = p_tenant;
          perform _import_track_row(p_tenant, v_id, 'update', v_before, null); -- PRD-18
          v_out := _import_out(v_out, v_row, 'update');
        end if;
      end if;
    exception when others then
      v_out := _import_out(v_out, v_row, 'error', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_warranty_plans_run(uuid, jsonb) from public, anon, authenticated;

create or replace function import_warranty_plans(p_rows jsonb, p_apply boolean default false, p_file_name text default null)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select _import_with_batch('warranty_plans', 'garantias', p_rows, p_apply, p_file_name); -- PRD-18: con lote
$$;
revoke all on function import_warranty_plans(jsonb, boolean, text) from public, anon;
grant execute on function import_warranty_plans(jsonb, boolean, text) to authenticated;

-- -----------------------------------------------------------------------------
-- I) Motivos de devolución (copia de 20261104100100 con bloques PRD-18)
-- -----------------------------------------------------------------------------
create or replace function _import_return_reasons_run(p_tenant uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        jsonb;
  v_out    jsonb := '[]'::jsonb;
  v_row    int;
  v_label  text;
  v_code   text;
  v_dest   text;
  v_sort   int;
  v_active boolean;
  v_id     uuid;
  v_old    return_reasons;
  v_before jsonb; -- PRD-18
begin
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_label  := _import_txt(r, 'label');
      v_code   := lower(_import_txt(r, 'code'));
      v_dest   := _import_txt(r, 'stock_destination');
      v_sort   := _import_num(r, 'sort')::int;
      v_active := _import_bool(r, 'is_active');

      if v_dest is not null and v_dest not in ('resale', 'warehouse', 'loss', 'review') then
        raise exception 'import_destination_invalid';
      end if;

      v_id := null;
      if v_code is not null then
        select id into v_id from return_reasons
         where tenant_id = p_tenant and deleted_at is null and lower(code) = v_code limit 1;
      end if;
      if v_id is null and v_label is not null then
        select id into v_id from return_reasons
         where tenant_id = p_tenant and deleted_at is null and lower(label) = lower(v_label)
         order by created_at limit 1;
      end if;

      if v_id is null then
        if v_label is null then raise exception 'import_name_required'; end if;
        insert into return_reasons (tenant_id, label, code, stock_destination, sort, is_active)
        values (p_tenant, v_label, v_code, coalesce(v_dest, 'resale'), coalesce(v_sort, 0),
                coalesce(v_active, true))
        returning id into v_id; -- PRD-18
        perform _import_track_row(p_tenant, v_id, 'create', null, null); -- PRD-18
        v_out := _import_out(v_out, v_row, 'create');
      else
        select * into v_old from return_reasons where id = v_id for update;
        if (v_old.label, v_old.code, v_old.stock_destination, v_old.sort, v_old.is_active)
           is not distinct from
           (coalesce(v_label, v_old.label), coalesce(v_code, v_old.code), coalesce(v_dest, v_old.stock_destination),
            coalesce(v_sort, v_old.sort), coalesce(v_active, v_old.is_active)) then
          v_out := _import_out(v_out, v_row, 'skip', 'unchanged');
        else
          v_before := _import_row_image('return_reasons', p_tenant, v_id, null); -- PRD-18
          update return_reasons
             set label             = coalesce(v_label, label),
                 code              = coalesce(v_code, code),
                 stock_destination = coalesce(v_dest, stock_destination),
                 sort              = coalesce(v_sort, sort),
                 is_active         = coalesce(v_active, is_active)
           where id = v_id and tenant_id = p_tenant;
          perform _import_track_row(p_tenant, v_id, 'update', v_before, null); -- PRD-18
          v_out := _import_out(v_out, v_row, 'update');
        end if;
      end if;
    exception when others then
      v_out := _import_out(v_out, v_row, 'error', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_return_reasons_run(uuid, jsonb) from public, anon, authenticated;

create or replace function import_return_reasons(p_rows jsonb, p_apply boolean default false, p_file_name text default null)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select _import_with_batch('return_reasons', 'devoluciones', p_rows, p_apply, p_file_name); -- PRD-18: con lote
$$;
revoke all on function import_return_reasons(jsonb, boolean, text) from public, anon;
grant execute on function import_return_reasons(jsonb, boolean, text) to authenticated;

-- -----------------------------------------------------------------------------
-- J) Revertir: movimiento compensatorio de stock y entidades nuevas
-- -----------------------------------------------------------------------------
-- Movimiento compensatorio por sucursal: mismo camino que adjust_store_stock
-- (total del producto o variante + stock_movements, que mueve product_stock
-- por trigger) con motivo import_revert y el lote como referencia. Nunca
-- escribe el saldo directo.
create or replace function _import_stock_compensate(p_tenant uuid, p_store uuid, p_product uuid,
                                                    p_variant uuid, p_delta numeric, p_batch uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(p_delta, 0) = 0 then return; end if;
  if not exists (select 1 from stores where id = p_store and tenant_id = p_tenant) then
    raise exception 'store_not_found';
  end if;
  if p_variant is null then
    update products
       set stock = stock + p_delta, updated_by = auth.uid(), updated_at = now()
     where id = p_product and tenant_id = p_tenant;
  else
    update product_variants
       set stock = stock + p_delta, updated_at = now()
     where id = p_variant and tenant_id = p_tenant;
  end if;
  insert into stock_movements (tenant_id, product_id, variant_id, store_id, delta, reason,
                               reference_id, notes, created_by)
  values (p_tenant, p_product, p_variant, p_store, p_delta, 'import_revert',
          p_batch, 'Deshacer importación', auth.uid());
end;
$$;
revoke all on function _import_stock_compensate(uuid, uuid, uuid, uuid, numeric, uuid) from public, anon, authenticated;

-- Revierte una fila de las entidades de PRD-18. Devuelve { status, message }.
-- Los errores se propagan: _import_revert_run los atrapa por fila (y deshace
-- lo que la fila haya escrito).
create or replace function _import_revert_other(b import_batches, r import_batch_rows)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_meta  jsonb := coalesce(r.meta, '{}'::jsonb);
  v_var   uuid := nullif(v_meta ->> 'variant_id', '')::uuid;
  v_list  uuid := nullif(v_meta ->> 'list_id', '')::uuid;
  v_store uuid := nullif(v_meta ->> 'store_id', '')::uuid;
  v_delta numeric := coalesce((v_meta ->> 'delta')::numeric, 0);
  v_img   jsonb;
  v_cur   numeric;
  v_msg   text;
  v_wh    warehouses;
  v_sched price_schedules;
begin
  -- Stock por sucursal: movimiento compensatorio (nunca reescribe el saldo).
  if b.entity = 'stock' then
    if not exists (select 1 from products where id = r.entity_id and tenant_id = b.tenant_id
                      and deleted_at is null) then
      return jsonb_build_object('status', 'skipped_missing');
    end if;
    if v_delta <> 0 then
      select qty into v_cur from product_stock
       where store_id = v_store and product_id = r.entity_id and variant_id is not distinct from v_var
       for update;
      if coalesce(v_cur, 0) is distinct from coalesce((r.before ->> 'qty')::numeric, 0) + v_delta then
        v_msg := 'later_movements';
      end if;
      perform _import_stock_compensate(b.tenant_id, v_store, r.entity_id, v_var, -v_delta, b.id);
    end if;
    if coalesce((v_meta ->> 'settings')::boolean, false) then
      v_img := _import_row_image('stock', b.tenant_id, r.entity_id, v_meta);
      if md5(v_img::text) = r.after_hash then
        perform set_store_stock_settings(v_store, r.entity_id, v_var,
                                         (r.before ->> 'min_qty')::numeric, (r.before ->> 'max_qty')::numeric,
                                         r.before ->> 'location');
      else
        v_msg := 'settings_kept';
      end if;
    end if;
    return jsonb_build_object('status', 'reverted', 'message', v_msg);
  end if;

  -- Stock por depósito: la diferencia contraria, validando el disponible.
  if b.entity = 'warehouse_stock' then
    select * into v_wh from warehouses
     where id = nullif(v_meta ->> 'warehouse_id', '')::uuid and tenant_id = b.tenant_id and deleted_at is null;
    if v_wh.id is null or not exists (select 1 from products where id = r.entity_id
                                         and tenant_id = b.tenant_id and deleted_at is null) then
      return jsonb_build_object('status', 'skipped_missing');
    end if;
    if v_delta <> 0 then
      perform 1 from product_stock
        where store_id = v_wh.store_id and product_id = r.entity_id and variant_id is not distinct from v_var
        for update;
      select qty into v_cur from warehouse_stock
       where warehouse_id = v_wh.id and product_id = r.entity_id and variant_id is not distinct from v_var;
      if coalesce(v_cur, 0) is distinct from coalesce((r.before ->> 'qty')::numeric, 0) + v_delta then
        v_msg := 'later_movements';
      end if;
      if -v_delta > 0 and warehouse_principal_qty(v_wh.store_id, r.entity_id, v_var) < -v_delta then
        raise exception 'insufficient_warehouse_stock';
      end if;
      perform warehouse_apply(b.tenant_id, v_wh.id, r.entity_id, v_var, -v_delta);
      perform warehouse_audit(b.tenant_id, 'warehouse_stock', r.entity_id, 'warehouse_import_reverted',
                              jsonb_build_object('warehouse_id', v_wh.id, 'variant_id', v_var, 'qty', coalesce(v_cur, 0)),
                              jsonb_build_object('warehouse_id', v_wh.id, 'variant_id', v_var,
                                                 'qty', coalesce(v_cur, 0) - v_delta, 'delta', -v_delta,
                                                 'batch_id', b.id),
                              'Deshacer importación');
    end if;
    return jsonb_build_object('status', 'reverted', 'message', v_msg);
  end if;

  -- Precio programado: se cancela si todavía no se aplicó.
  if b.entity = 'price_lists' and r.action = 'schedule' then
    select * into v_sched from price_schedules
     where id = nullif(v_meta ->> 'schedule_id', '')::uuid and tenant_id = b.tenant_id
     for update;
    if not found then
      return jsonb_build_object('status', 'skipped_missing');
    end if;
    if v_sched.status in ('scheduled', 'pending') then
      update price_schedules set status = 'cancelled' where id = v_sched.id;
    elsif v_sched.status = 'applied' then
      return jsonb_build_object('status', 'skipped_changed', 'message', 'schedule_applied');
    end if;
    return jsonb_build_object('status', 'reverted');
  end if;

  -- Precios, sucursales, garantías y motivos: mismo hash que dejó el lote.
  v_img := _import_row_image(b.entity, b.tenant_id, r.entity_id, v_meta);
  if v_img is null then
    return jsonb_build_object('status', 'skipped_missing');
  end if;
  if md5(v_img::text) <> r.after_hash then
    return jsonb_build_object('status', 'skipped_changed');
  end if;

  if b.entity = 'price_lists' then
    if r.action = 'create' then
      -- Precio de lista creado por el lote: se borra (como price_bulk_revert).
      delete from price_list_items
       where price_list_id = v_list and product_id = r.entity_id
         and variant_id is not distinct from v_var and tenant_id = b.tenant_id;
    else
      perform _price_write(b.tenant_id, v_list, r.entity_id, v_var, (r.before ->> 'price')::numeric);
    end if;

  elsif b.entity = 'stores' then
    if r.action = 'create' then
      if exists (select 1 from sales where store_id = r.entity_id)
         or exists (select 1 from cash_shifts where store_id = r.entity_id)
         or exists (select 1 from product_stock where store_id = r.entity_id and qty <> 0) then
        return jsonb_build_object('status', 'skipped_in_use', 'message', 'store_in_use');
      end if;
      update stores set deleted_at = now(), archived_reason = 'Deshacer importación'
       where id = r.entity_id and tenant_id = b.tenant_id;
    else
      update stores
         set name            = r.before ->> 'name',
             code            = r.before ->> 'code',
             short_name      = r.before ->> 'short_name',
             address         = r.before ->> 'address',
             city            = r.before ->> 'city',
             province        = r.before ->> 'province',
             postal_code     = r.before ->> 'postal_code',
             phone           = r.before ->> 'phone',
             email           = r.before ->> 'email',
             afip_pos_number = (r.before ->> 'afip_pos_number')::int,
             notes           = r.before ->> 'notes'
       where id = r.entity_id and tenant_id = b.tenant_id;
    end if;

  elsif b.entity = 'warranty_plans' then
    if r.action = 'create' then
      if exists (select 1 from sale_items si where si.warranty_plan_id = r.entity_id) then
        v_msg := 'had_sales';
      end if;
      update warranty_plans set deleted_at = now()
       where id = r.entity_id and tenant_id = b.tenant_id;
    else
      update warranty_plans
         set label          = r.before ->> 'label',
             months         = (r.before ->> 'months')::int,
             price          = (r.before ->> 'price')::numeric,
             price_pct      = (r.before ->> 'price_pct')::numeric,
             commission_pct = (r.before ->> 'commission_pct')::numeric,
             description    = r.before ->> 'description',
             sort           = (r.before ->> 'sort')::int,
             is_active      = (r.before ->> 'is_active')::boolean
       where id = r.entity_id and tenant_id = b.tenant_id;
    end if;

  elsif b.entity = 'return_reasons' then
    if r.action = 'create' then
      update return_reasons set deleted_at = now()
       where id = r.entity_id and tenant_id = b.tenant_id;
    else
      update return_reasons
         set label             = r.before ->> 'label',
             code              = r.before ->> 'code',
             stock_destination = r.before ->> 'stock_destination',
             sort              = (r.before ->> 'sort')::int,
             is_active         = (r.before ->> 'is_active')::boolean
       where id = r.entity_id and tenant_id = b.tenant_id;
    end if;

  else
    raise exception 'invalid_entity';
  end if;

  return jsonb_build_object('status', 'reverted', 'message', v_msg);
end;
$$;
revoke all on function _import_revert_other(import_batches, import_batch_rows) from public, anon, authenticated;

-- Copia de 20270213120000 (PRD-17) con bloques PRD-18: las entidades nuevas
-- van por _import_revert_other; cada fila devuelve también id y nombre.
create or replace function _import_revert_run(p_batch uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  b        import_batches;
  r        import_batch_rows;
  v_p      products;
  v_c      customers;
  v_img    jsonb;
  v_out    jsonb := '[]'::jsonb;
  v_status text;
  v_msg    text;
  v_one    jsonb; -- PRD-18
begin
  select * into b from import_batches where id = p_batch;
  for r in
    select * from import_batch_rows
     where batch_id = p_batch and deleted_at is null
       and revert_status is distinct from 'reverted'
     order by seq desc
  loop
    v_status := null;
    v_msg := null;
    begin
      if b.entity = 'products' then
        select * into v_p from products where id = r.entity_id and tenant_id = b.tenant_id for update;
        if not found then
          v_status := 'skipped_missing';
        else
          v_img := _import_product_image(v_p);
          if md5(v_img::text) <> r.after_hash then
            v_status := 'skipped_changed';
          elsif r.action = 'create' then
            if exists (select 1 from sale_items si where si.product_id = r.entity_id) then
              v_msg := 'had_sales';
            end if;
            update products
               set deleted_at = now(), updated_by = auth.uid(), updated_at = now()
             where id = r.entity_id and tenant_id = b.tenant_id;
            v_status := 'reverted';
          else
            update products
               set name        = r.before ->> 'name',
                   sku         = r.before ->> 'sku',
                   barcode     = r.before ->> 'barcode',
                   price       = (r.before ->> 'price')::numeric,
                   cost        = (r.before ->> 'cost')::numeric,
                   tax_rate    = (r.before ->> 'tax_rate')::numeric,
                   unit        = r.before ->> 'unit',
                   stock_min   = (r.before ->> 'stock_min')::numeric,
                   track_stock = (r.before ->> 'track_stock')::boolean,
                   category_id = (r.before ->> 'category_id')::uuid,
                   brand_id    = (r.before ->> 'brand_id')::uuid,
                   updated_by  = auth.uid(),
                   updated_at  = now()
             where id = r.entity_id and tenant_id = b.tenant_id;
            v_status := 'reverted';
          end if;
        end if;
      elsif b.entity = 'customers' then -- PRD-18: antes `else`
        select * into v_c from customers where id = r.entity_id and tenant_id = b.tenant_id for update;
        if not found then
          v_status := 'skipped_missing';
        else
          v_img := _import_customer_image(v_c);
          if md5(v_img::text) <> r.after_hash then
            v_status := 'skipped_changed';
          elsif r.action = 'create' then
            if exists (select 1 from sales s where s.customer_id = r.entity_id) then
              v_msg := 'had_sales';
            end if;
            update customers set deleted_at = now()
             where id = r.entity_id and tenant_id = b.tenant_id;
            v_status := 'reverted';
          else
            update customers
               set name            = r.before ->> 'name',
                   document_type   = r.before ->> 'document_type',
                   document_number = r.before ->> 'document_number',
                   iva_condition   = r.before ->> 'iva_condition',
                   email           = r.before ->> 'email',
                   phone           = r.before ->> 'phone',
                   address         = r.before ->> 'address',
                   notes           = r.before ->> 'notes'
             where id = r.entity_id and tenant_id = b.tenant_id;
            v_status := 'reverted';
          end if;
        end if;
      else
        -- PRD-18: stock, depósitos, precios, sucursales, garantías y motivos.
        v_one := _import_revert_other(b, r);
        v_status := v_one ->> 'status';
        v_msg := v_one ->> 'message';
      end if;
    exception when others then
      v_status := 'error';
      v_msg := sqlerrm;
    end;
    update import_batch_rows
       set revert_status  = v_status,
           revert_message = v_msg,
           reverted_at    = case when v_status = 'reverted' then now() end
     where id = r.id;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'entity_id', r.entity_id, 'action', r.action, 'status', v_status, 'message', v_msg,
      'row_id', r.id, 'label', r.label)); -- PRD-18: id y nombre de la fila
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_revert_run(uuid) from public, anon, authenticated;

-- import_revert(p_batch_id, p_apply = false): copia de 20270213120000 con
-- bloques PRD-18 (feature por entidad, skipped_in_use, avisos genéricos).
--   { applied, batch_id, entity, status, already_reverted, reverted, skipped_changed,
--     skipped_missing, skipped_in_use, errors, warnings,
--     rows: [{ row_id, entity_id, label, action, status, message }] }
create or replace function import_revert(p_batch_id uuid, p_apply boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- Guardas primero (negocio, rol, importacion_excel), antes de leer el lote.
  v_tenant uuid := _import_guard(null, '[]'::jsonb);
  v_apply  boolean := coalesce(p_apply, false);
  b        import_batches;
  v_out    jsonb;
  v_res    jsonb;
  v_done   int;
  v_total  int;
  v_status text;
  v_feat   text; -- PRD-18
begin
  select * into b from import_batches
   where id = p_batch_id and tenant_id = v_tenant and deleted_at is null
   for update;
  if not found then
    raise exception 'import_batch_not_found' using errcode = 'P0002';
  end if;
  -- PRD-18: la feature de la entidad, igual que para importarla.
  v_feat := _import_entity_feature(b.entity);
  if v_feat is not null and not tenant_has_feature_for(v_tenant, v_feat) then
    raise exception 'feature_not_in_plan: %', v_feat
      using errcode = 'check_violation';
  end if;

  if b.status = 'reverted' then
    return jsonb_build_object(
      'applied', false, 'already_reverted', true, 'batch_id', b.id, 'entity', b.entity,
      'status', b.status, 'reverted', 0, 'skipped_changed', 0, 'skipped_missing', 0,
      'skipped_in_use', 0, -- PRD-18
      'errors', 0, 'warnings', 0, 'rows', '[]'::jsonb);
  end if;
  if b.created_at < now() - interval '30 days' then
    raise exception 'import_revert_expired' using errcode = 'P0001';
  end if;

  perform set_config('ninja.price_source', 'import', true);
  begin
    v_out := _import_revert_run(b.id);
    if not v_apply then
      raise exception 'dry_run' using errcode = 'NJDRY';
    end if;
  exception when sqlstate 'NJDRY' then
    null;
  end;

  select jsonb_build_object(
    'reverted',        count(*) filter (where e ->> 'status' = 'reverted'),
    'skipped_changed', count(*) filter (where e ->> 'status' = 'skipped_changed'),
    'skipped_missing', count(*) filter (where e ->> 'status' = 'skipped_missing'),
    'skipped_in_use',  count(*) filter (where e ->> 'status' = 'skipped_in_use'), -- PRD-18
    'errors',          count(*) filter (where e ->> 'status' = 'error'),
    -- PRD-18: aviso = fila revertida con mensaje (had_sales, later_movements, settings_kept).
    'warnings',        count(*) filter (where e ->> 'status' = 'reverted' and e ->> 'message' is not null),
    'rows',            coalesce(jsonb_agg(e), '[]'::jsonb))
    into v_res
    from jsonb_array_elements(coalesce(v_out, '[]'::jsonb)) e;

  v_status := b.status;
  if v_apply then
    select count(*) filter (where revert_status = 'reverted'), count(*)
      into v_done, v_total
      from import_batch_rows where batch_id = b.id and deleted_at is null;
    v_status := case when v_done = v_total then 'reverted'
                     when v_done > 0 then 'partially_reverted'
                     else b.status end;
    update import_batches
       set status         = v_status,
           reverted_count = v_done,
           reverted_by    = case when (v_res ->> 'reverted')::int > 0 or v_status <> b.status
                                 then auth.uid() else reverted_by end,
           reverted_at    = case when (v_res ->> 'reverted')::int > 0 or v_status <> b.status
                                 then now() else reverted_at end,
           revert_result  = v_res - 'rows'
     where id = b.id;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), b.entity, b.id, 'import_reverted',
            jsonb_build_object(
              'batch_id', b.id,
              'file', b.file_name,
              'status', v_status,
              'reverted', (v_res ->> 'reverted')::int,
              'skipped_changed', (v_res ->> 'skipped_changed')::int,
              'skipped_missing', (v_res ->> 'skipped_missing')::int,
              'skipped_in_use', (v_res ->> 'skipped_in_use')::int, -- PRD-18
              'errors', (v_res ->> 'errors')::int,
              'warnings', (v_res ->> 'warnings')::int));
  end if;

  return v_res || jsonb_build_object(
    'applied', v_apply, 'already_reverted', false, 'batch_id', b.id,
    'entity', b.entity, 'status', v_status);
end;
$$;
revoke all on function import_revert(uuid, boolean) from public, anon;
grant execute on function import_revert(uuid, boolean) to authenticated;
