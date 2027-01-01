-- =============================================================================
-- 20270215110000_prd16_importar_traslados  (PRD-16 · H34 / TX-4, ADR-313)
--
-- Importar traslados de stock desde XLSX con dry-run, sobre el motor único de
-- importación (ADR-078) y los lotes reversibles (ADR-306 / ADR-308).
--
--   import_stock_transfers(p_rows jsonb, p_apply boolean default false,
--                          p_file_name text default null) returns jsonb
--
-- Cada fila: origen, destino, SKU o código de barras, cantidad, referencia y
-- nota. Las filas se agrupan por (origen, destino, referencia): cada grupo es
-- UN documento.
--   • Entre sucursales → traslado (H95) con transfer_save + transfer_submit:
--     queda "programado" (o "pendiente de aprobación" si el negocio lo pide).
--     Nunca se despacha ni se recibe desde la importación: el stock recién se
--     mueve cuando alguien lo despacha (transfer_dispatch), como siempre.
--   • Dentro de la sucursal (depósito ↔ depósito, o sucursal = su salón) →
--     movimiento interno con warehouse_move_create: queda "en tránsito"
--     (sale del depósito de origen; la recepción sigue siendo manual).
-- Nunca se escribe el saldo directo: todo va por las RPC existentes, que
-- validan rol, plan, sucursal, producto y disponible.
--
-- Cómo se resuelve origen / destino (en este orden):
--   1) sucursal por código o nombre;
--   2) depósito por código;
--   3) "Sucursal / Depósito" (nombre del depósito en esa sucursal;
--      "principal" = el salón de ventas);
--   4) depósito por nombre, si es único en el negocio.
--
-- Guardas: _import_guard (negocio, dueño o encargado, importacion_excel) y,
-- por fila, la feature del caso (traslados + multi_sucursal entre sucursales;
-- depositos dentro de la sucursal) y el acceso a la sucursal del usuario
-- (origen o destino en traslados, como la RLS de stock_transfers; la
-- sucursal del movimiento en depósitos). Las RPC llamadas lo vuelven a
-- validar.
--
-- Dry-run (default): la misma lógica dentro de un bloque que se revierte con
-- SQLSTATE NJDRY (ADR-078). Predice traslados, movimientos y líneas.
-- Aplicar: deja un lote en import_batches (entidad `stock_transfers`) con una
-- fila por documento creado, una entrada `imported` en audit_logs con el
-- batch_id, y cada traslado / movimiento su propio timeline y auditoría.
-- Deshacer el lote (import_revert) cancela el traslado o el movimiento por su
-- RPC (transfer_cancel / warehouse_move_cancel) si nadie lo tocó después
-- (aprobado, despachado, recibido o cancelado a mano → omitido).
--
-- Recrea (copia con bloque `-- PRD-16`, misma firma):
--   _import_revert_other  de 20270214100000_prd18_reversion_importaciones
--     (su última definición): las filas de `stock_transfers` van a
--     _import_revert_transfer. El resto de la función no cambia.
-- Cambia el check import_batches_entity_check (copia de 20270214100000 +
-- `stock_transfers`).
-- Funciones nuevas: _import_transfer_endpoint, _import_transfer_image,
--   _import_track_transfer, _import_stock_transfers_run,
--   _import_revert_transfer, import_stock_transfers.
-- No toca _import_exec, _import_with_batch, import_revert, transfer_* ni
-- warehouse_move_*.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Esquema: entidad nueva en los lotes (copia de 20270214100000 + PRD-16)
-- -----------------------------------------------------------------------------
alter table import_batches drop constraint if exists import_batches_entity_check;
alter table import_batches
  add constraint import_batches_entity_check
  check (entity in ('products', 'customers', 'stock', 'warehouse_stock', 'price_lists',
                    'stores', 'warranty_plans', 'return_reasons',
                    'stock_transfers')); -- PRD-16

-- -----------------------------------------------------------------------------
-- B) Helpers internos (sin grant)
-- -----------------------------------------------------------------------------
-- Origen o destino de una fila: sucursal (warehouse_id null) o depósito.
create or replace function _import_transfer_endpoint(p_tenant uuid, p_value text,
                                                     out store_id uuid, out warehouse_id uuid)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_val   text := nullif(btrim(coalesce(p_value, '')), '');
  v_slash int;
  v_store text;
  v_wh    text;
  v_n     int;
begin
  if v_val is null then
    return;
  end if;

  -- 1) Sucursal por código o nombre.
  select s.id into store_id
    from stores s
   where s.tenant_id = p_tenant and s.deleted_at is null
     and (lower(s.code) = lower(v_val) or lower(s.name) = lower(v_val))
   order by (lower(s.code) = lower(v_val)) desc nulls last
   limit 1;
  if store_id is not null then
    return;
  end if;

  -- 2) Depósito por código.
  select w.id, w.store_id into warehouse_id, store_id
    from warehouses w
   where w.tenant_id = p_tenant and w.deleted_at is null and lower(w.code) = lower(v_val)
   limit 1;
  if warehouse_id is not null then
    return;
  end if;

  -- 3) "Sucursal / Depósito".
  v_slash := position('/' in v_val);
  if v_slash > 0 then
    v_store := btrim(left(v_val, v_slash - 1));
    v_wh := btrim(substr(v_val, v_slash + 1));
    select w.id, w.store_id into warehouse_id, store_id
      from warehouses w
      join stores s on s.id = w.store_id and s.deleted_at is null
     where w.tenant_id = p_tenant and w.deleted_at is null
       and (lower(s.code) = lower(v_store) or lower(s.name) = lower(v_store))
       and (lower(btrim(w.name)) = lower(v_wh) or (w.kind = 'principal' and lower(v_wh) = 'principal'))
     limit 1;
    if warehouse_id is not null then
      return;
    end if;
  end if;

  -- 4) Depósito por nombre, si es único en el negocio.
  select count(*) into v_n
    from warehouses w
   where w.tenant_id = p_tenant and w.deleted_at is null and lower(btrim(w.name)) = lower(v_val);
  if v_n > 1 then
    raise exception 'import_transfer_ambiguous_warehouse';
  elsif v_n = 1 then
    select w.id, w.store_id into warehouse_id, store_id
      from warehouses w
     where w.tenant_id = p_tenant and w.deleted_at is null and lower(btrim(w.name)) = lower(v_val);
  end if;
end;
$$;
revoke all on function _import_transfer_endpoint(uuid, text) from public, anon, authenticated;

-- Imagen de un documento creado por la importación (null = ya no existe). Es
-- la que se hashea al aplicar y al deshacer: si cambió (aprobado, despachado,
-- recibido, cancelado), deshacer lo omite.
create or replace function _import_transfer_image(p_kind text, p_tenant uuid, p_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_img jsonb;
begin
  if p_kind = 'transfer' then
    select jsonb_build_object('status', t.status, 'deleted_at', t.deleted_at)
      into v_img
      from stock_transfers t
     where t.id = p_id and t.tenant_id = p_tenant;
  elsif p_kind = 'move' then
    select jsonb_build_object(
             'status', m.status,
             'received', (select coalesce(sum(i.qty_received), 0) from warehouse_move_items i where i.move_id = m.id))
      into v_img
      from warehouse_moves m
     where m.id = p_id and m.tenant_id = p_tenant;
  end if;
  return v_img;
end;
$$;
revoke all on function _import_transfer_image(text, uuid, uuid) from public, anon, authenticated;

-- Registra un documento creado en el lote en curso (ninja.import_batch, local
-- a la transacción). Sin lote (dry-run) no hace nada.
create or replace function _import_track_transfer(p_tenant uuid, p_id uuid, p_kind text, p_label text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch uuid := nullif(current_setting('ninja.import_batch', true), '')::uuid;
begin
  if v_batch is null then return; end if;
  insert into import_batch_rows (tenant_id, batch_id, entity_id, action, before, after_hash, meta, label)
  values (p_tenant, v_batch, p_id, 'create', null,
          md5(coalesce(_import_transfer_image(p_kind, p_tenant, p_id), '{}'::jsonb)::text),
          jsonb_build_object('kind', p_kind),
          left(p_label, 200));
end;
$$;
revoke all on function _import_track_transfer(uuid, uuid, text, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- C) Run: valida cada fila, agrupa y crea cada documento por su RPC.
--    Cada fila del resultado: { row, action, message, kind, group, doc }.
-- -----------------------------------------------------------------------------
create or replace function _import_stock_transfers_run(p_tenant uuid, p_rows jsonb, p_file text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        jsonb;
  v_out    jsonb := '[]'::jsonb;
  v_lines  jsonb := '[]'::jsonb;
  v_row    int;
  v_o      record;
  v_d      record;
  v_item   record;
  v_info   record;
  v_kind   text;
  v_oid    uuid;
  v_did    uuid;
  v_qty    numeric;
  v_ref    text;
  g        record;
  x        jsonb;
  v_items  jsonb;
  v_note   text;
  v_id     uuid;
  v_status text;
  v_doc    text;
  v_label  text;
  v_group  int := 0;
  v_have   numeric;
  v_msg    text;
  v_file   text := nullif(btrim(coalesce(p_file, '')), '');
begin
  -- 1) Validación por fila (un error frena sólo esa fila).
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      select * into v_o from _import_transfer_endpoint(p_tenant, _import_txt(r, 'origin'));
      if v_o.store_id is null then raise exception 'import_transfer_origin_not_found'; end if;
      select * into v_d from _import_transfer_endpoint(p_tenant, _import_txt(r, 'dest'));
      if v_d.store_id is null then raise exception 'import_transfer_dest_not_found'; end if;

      if v_o.warehouse_id is null and v_d.warehouse_id is null then
        -- Entre sucursales: traslado (H95).
        if v_o.store_id = v_d.store_id then raise exception 'same_store'; end if;
        if not tenant_has_feature_for(p_tenant, 'multi_sucursal') then
          raise exception 'feature_not_in_plan: multi_sucursal' using errcode = 'check_violation';
        end if;
        if not tenant_has_feature_for(p_tenant, 'traslados') then
          raise exception 'feature_not_in_plan: traslados' using errcode = 'check_violation';
        end if;
        if not (user_can_access_store(v_o.store_id) or user_can_access_store(v_d.store_id)) then
          raise exception 'store_forbidden' using errcode = '42501';
        end if;
        v_kind := 'transfer';
        v_oid := v_o.store_id;
        v_did := v_d.store_id;
      else
        -- Dentro de la sucursal: movimiento entre depósitos (ADR-085).
        if v_o.store_id <> v_d.store_id then raise exception 'different_store'; end if;
        if not tenant_has_feature_for(p_tenant, 'depositos') then
          raise exception 'feature_not_in_plan: depositos' using errcode = 'check_violation';
        end if;
        if not user_can_access_store(v_o.store_id) then
          raise exception 'store_forbidden' using errcode = '42501';
        end if;
        v_kind := 'move';
        -- La sucursal sola = su salón de ventas (depósito principal).
        v_oid := coalesce(v_o.warehouse_id, warehouse_ensure_principal(p_tenant, v_o.store_id));
        v_did := coalesce(v_d.warehouse_id, warehouse_ensure_principal(p_tenant, v_d.store_id));
        if v_oid = v_did then raise exception 'same_warehouse'; end if;
      end if;

      select * into v_item from _import_find_item(p_tenant, _import_txt(r, 'sku'), _import_txt(r, 'barcode'));
      if v_item.product_id is null then raise exception 'import_product_not_found'; end if;
      -- Mismas reglas que transfer_save / warehouse_move_create (kit, sin
      -- control de stock, variante), pero con el error en la fila.
      select * into v_info from warehouse_item_info(p_tenant, v_item.product_id, v_item.variant_id);

      v_qty := _import_num(r, 'qty');
      if v_qty is null or v_qty <= 0 then raise exception 'import_transfer_qty_invalid'; end if;

      v_ref := _import_txt(r, 'reference');
      v_lines := v_lines || jsonb_build_array(jsonb_build_object(
        'row', v_row,
        'key', v_kind || ':' || v_oid || ':' || v_did || ':' || lower(coalesce(v_ref, '')),
        'kind', v_kind, 'origin', v_oid, 'dest', v_did, 'ref', v_ref,
        'product_id', v_item.product_id, 'variant_id', v_item.variant_id, 'qty', v_qty,
        'notes', left(_import_txt(r, 'notes'), 200)));
    exception when others then
      v_out := v_out || jsonb_build_array(jsonb_build_object(
        'row', v_row, 'action', 'error', 'message', sqlerrm, 'kind', null, 'group', null, 'doc', null));
    end;
  end loop;

  -- 2) Un documento por (origen, destino, referencia), en el orden del archivo.
  for g in
    select l ->> 'key' as key,
           min(l ->> 'kind') as kind,
           min(l ->> 'origin') as origin,
           min(l ->> 'dest') as dest,
           min(l ->> 'ref') as ref,
           jsonb_agg(l order by (l ->> 'row')::int) as lines
      from jsonb_array_elements(v_lines) l
     group by l ->> 'key'
     order by min((l ->> 'row')::int)
  loop
    v_group := v_group + 1;
    begin
      select jsonb_agg(jsonb_build_object(
               'product_id', x2 ->> 'product_id',
               'variant_id', nullif(x2 ->> 'variant_id', ''),
               'qty', (x2 ->> 'qty')::numeric,
               'notes', x2 ->> 'notes'))
        into v_items
        from jsonb_array_elements(g.lines) x2;
      v_note := left(concat_ws(' · ',
                               'Importado de Excel' || coalesce(' (' || v_file || ')', ''),
                               'Ref. ' || g.ref), 500);

      if g.kind = 'transfer' then
        v_id := transfer_save(null, g.origin::uuid, g.dest::uuid, null, v_note, v_items, null);
        v_status := transfer_submit(v_id);
        select 'R-' || lpad(t.number::text, 6, '0') into v_doc from stock_transfers t where t.id = v_id;
        select concat('Traslado ', v_doc, ' · ', coalesce(o.short_name, o.name), ' → ', coalesce(d.short_name, d.name))
          into v_label
          from stores o, stores d
         where o.id = g.origin::uuid and d.id = g.dest::uuid;
      else
        v_id := warehouse_move_create(g.origin::uuid, g.dest::uuid, v_items, 'reposicion', v_note, false);
        v_status := 'in_transit';
        select 'M-' || lpad(m.number::text, 6, '0') into v_doc from warehouse_moves m where m.id = v_id;
        select concat('Movimiento ', v_doc, ' · ', o.name, ' → ', d.name)
          into v_label
          from warehouses o, warehouses d
         where o.id = g.origin::uuid and d.id = g.dest::uuid;
      end if;

      perform _import_track_transfer(p_tenant, v_id, g.kind, v_label);

      for x in select * from jsonb_array_elements(g.lines) loop
        v_msg := case when v_status = 'pending_approval' then 'transfer_pending_approval' end;
        if v_msg is null and g.kind = 'transfer' then
          -- Aviso (no frena): hoy no alcanza el stock del origen para despacharlo.
          select ps.qty into v_have
            from product_stock ps
           where ps.store_id = g.origin::uuid and ps.product_id = (x ->> 'product_id')::uuid
             and ps.variant_id is not distinct from nullif(x ->> 'variant_id', '')::uuid;
          if coalesce(v_have, 0) < (x ->> 'qty')::numeric then
            v_msg := 'origin_stock_short';
          end if;
        end if;
        v_out := v_out || jsonb_build_array(jsonb_build_object(
          'row', (x ->> 'row')::int, 'action', 'create', 'message', v_msg,
          'kind', g.kind, 'group', v_group, 'doc', v_doc));
      end loop;
    exception when others then
      -- El documento entero no se pudo crear: error en todas sus filas.
      for x in select * from jsonb_array_elements(g.lines) loop
        v_out := v_out || jsonb_build_array(jsonb_build_object(
          'row', (x ->> 'row')::int, 'action', 'error', 'message', sqlerrm,
          'kind', g.kind, 'group', null, 'doc', null));
      end loop;
    end;
  end loop;

  -- Orden del archivo.
  select coalesce(jsonb_agg(e order by (e ->> 'row')::int), '[]'::jsonb) into v_out
    from jsonb_array_elements(v_out) e;
  return v_out;
end;
$$;
revoke all on function _import_stock_transfers_run(uuid, jsonb, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) RPC pública: dry-run por defecto; al aplicar, lote + auditoría.
--    Devuelve el resumen de siempre ({ applied, created, updated, skipped,
--    errors, rows }) + { entity, transfers, moves, lines, batch_id }.
-- -----------------------------------------------------------------------------
create or replace function import_stock_transfers(p_rows jsonb, p_apply boolean default false,
                                                  p_file_name text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- Guardas antes de todo: negocio, dueño o encargado, importacion_excel, filas.
  v_tenant uuid := _import_guard(null, p_rows);
  v_apply  boolean := coalesce(p_apply, false);
  v_batch  uuid;
  v_out    jsonb;
  v_res    jsonb;
begin
  if v_apply then
    insert into import_batches (tenant_id, entity, file_name, created_by, total_rows)
    values (v_tenant, 'stock_transfers', left(nullif(btrim(coalesce(p_file_name, '')), ''), 255),
            auth.uid(), jsonb_array_length(p_rows))
    returning id into v_batch;
    perform set_config('ninja.import_batch', v_batch::text, true);
  end if;

  begin
    v_out := _import_stock_transfers_run(v_tenant, p_rows, p_file_name);
    if not v_apply then
      -- Dry-run: todo lo escrito arriba se revierte; v_out (variable) queda.
      raise exception 'dry_run' using errcode = 'NJDRY';
    end if;
  exception when sqlstate 'NJDRY' then
    null;
  end;

  v_res := _import_summary(v_out) || (
    select jsonb_build_object(
      'transfers', count(distinct e ->> 'group') filter (where e ->> 'action' = 'create' and e ->> 'kind' = 'transfer'),
      'moves',     count(distinct e ->> 'group') filter (where e ->> 'action' = 'create' and e ->> 'kind' = 'move'),
      'lines',     count(*) filter (where e ->> 'action' = 'create'))
      from jsonb_array_elements(coalesce(v_out, '[]'::jsonb)) e);

  if v_apply then
    -- Una entrada `imported` por llamada, con el batch_id (ADR-306).
    perform _import_audit(v_tenant, 'stock_transfers', p_file_name, v_res);
    perform set_config('ninja.import_batch', '', true);
    update import_batches
       set created_count = coalesce((v_res ->> 'created')::int, 0),
           updated_count = 0,
           skipped_count = coalesce((v_res ->> 'skipped')::int, 0),
           error_count   = coalesce((v_res ->> 'errors')::int, 0),
           tracked_count = (select count(*) from import_batch_rows where batch_id = v_batch)
     where id = v_batch;
  end if;

  return v_res || jsonb_build_object('applied', v_apply, 'entity', 'stock_transfers', 'batch_id', v_batch);
end;
$$;
revoke all on function import_stock_transfers(jsonb, boolean, text) from public, anon;
grant execute on function import_stock_transfers(jsonb, boolean, text) to authenticated;

-- -----------------------------------------------------------------------------
-- E) Deshacer un documento importado: cancelarlo por su RPC.
-- -----------------------------------------------------------------------------
-- Si nadie lo tocó después (mismo hash), transfer_cancel / warehouse_move_cancel
-- (que validan plan, rol y sucursal y dejan su auditoría). El traslado
-- programado no movió stock; el movimiento en tránsito vuelve al depósito de
-- origen. Lo aprobado, despachado, recibido o cancelado a mano se omite.
create or replace function _import_revert_transfer(b import_batches, r import_batch_rows)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_kind text := coalesce(r.meta, '{}'::jsonb) ->> 'kind';
  v_img  jsonb;
begin
  v_img := _import_transfer_image(v_kind, b.tenant_id, r.entity_id);
  if v_img is null then
    return jsonb_build_object('status', 'skipped_missing');
  end if;
  if md5(v_img::text) <> r.after_hash then
    return jsonb_build_object('status', 'skipped_changed', 'message', 'transfer_changed');
  end if;
  if v_kind = 'transfer' then
    perform transfer_cancel(r.entity_id, 'Deshacer importación');
  elsif v_kind = 'move' then
    perform warehouse_move_cancel(r.entity_id, 'Deshacer importación');
  else
    raise exception 'invalid_entity';
  end if;
  return jsonb_build_object('status', 'reverted');
end;
$$;
revoke all on function _import_revert_transfer(import_batches, import_batch_rows) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- F) _import_revert_other: copia de 20270214100000 (su última definición) con
--    el bloque PRD-16 al principio. Nada más cambia.
-- -----------------------------------------------------------------------------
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
  -- PRD-16: traslados y movimientos entre depósitos importados.
  if b.entity = 'stock_transfers' then
    return _import_revert_transfer(b, r);
  end if;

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
