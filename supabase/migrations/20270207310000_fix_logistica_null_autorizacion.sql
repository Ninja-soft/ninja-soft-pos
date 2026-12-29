-- =============================================================================
-- Logística · autorización NULL-safe en route_detail y route_items
-- =============================================================================
-- route_detail y route_items autorizaban con
--   not (((driver = auth.uid() or helper = auth.uid()) and deliver) or view)
-- Si la hoja no tiene acompañante (helper_user_id null) y quien llama no es
-- el repartidor, la comparación da NULL, `not NULL` es NULL y el IF no
-- corta: un repartidor podía ver hojas de otro repartidor del mismo negocio.
-- Otro negocio no estaba expuesto (la hoja se busca por tenant_id).
--
-- Arreglo: la condición entera va dentro de coalesce(..., false). El resto de
-- cada función es copia exacta de su última definición:
--   route_detail          <- 20261230100000_logistica_l2_flota.sql
--   route_items           <- 20270103100000_logistica_l5_expedicion.sql
-- Las líneas cambiadas llevan "-- FIX null-auth era: <texto original>"
-- (tests/unit/logisticaNullAuthMigration.test.ts compara las copias).
--
-- route_positions_push (20270102100000_logistica_l3_mapa.sql) ya autorizaba
-- con coalesce(..., false) en el repo; se re-aplica sin cambios para que la
-- base quede igual a la migración aunque la definición viva hubiera derivado.
--
-- Mismas firmas, SECURITY DEFINER, search_path y grants.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) route_detail (copia de 20261230100000 + FIX null-auth)
-- -----------------------------------------------------------------------------
create or replace function public.route_detail(p_route uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_r      delivery_routes;
  v_cfg    jsonb;
begin
  select * into v_r from delivery_routes where id = p_route and tenant_id = v_tenant and deleted_at is null;
  if v_r.id is null then
    raise exception 'route_not_found';
  end if;
  if not coalesce(((v_r.driver_user_id = auth.uid() or v_r.helper_user_id = auth.uid())  -- FIX null-auth era:   if not (((v_r.driver_user_id = auth.uid() or v_r.helper_user_id = auth.uid())
           and member_has_capability(v_tenant, 'logistics.deliver'))
          or member_has_capability(v_tenant, 'logistics.view'), false) then  -- FIX null-auth era:           or member_has_capability(v_tenant, 'logistics.view')) then
    raise exception 'forbidden_capability' using errcode = '42501', detail = 'capability:logistics.view';
  end if;
  v_cfg := _logistics_settings(v_tenant);
  return jsonb_build_object(
    'route', to_jsonb(v_r) - 'tenant_id',
    'store', (select jsonb_build_object('id', s.id, 'name', s.name,
                                        'address', concat_ws(', ', nullif(s.address, ''), nullif(s.city, '')))
                from stores s where s.id = v_r.store_id),
    'origin', (select jsonb_build_object('id', o.id, 'name', o.name, 'address_text', o.address_text, 'lat', o.lat, 'lng', o.lng)
                 from logistics_origins o where o.id = v_r.origin_id),
    'vehicle', (select jsonb_build_object('id', v.id, 'name', v.name, 'plate', v.plate, 'kind', v.kind, 'brand', v.brand,
                                          'model', v.model, 'cover_photo_path', v.cover_photo_path,
                                          'capacity_kg', v.capacity_kg, 'capacity_packages', v.capacity_packages)
                  from vehicles v where v.id = v_r.vehicle_id),
    'driver', (select jsonb_build_object('user_id', u.id, 'name', coalesce(nullif(tu.display_name, ''), nullif(u.full_name, ''), u.email))
                 from public.users u left join tenant_users tu on tu.user_id = u.id and tu.tenant_id = v_tenant
                where u.id = v_r.driver_user_id),
    'helper', (select jsonb_build_object('user_id', u.id, 'name', coalesce(nullif(tu.display_name, ''), nullif(u.full_name, ''), u.email))
                 from public.users u left join tenant_users tu on tu.user_id = u.id and tu.tenant_id = v_tenant
                where u.id = v_r.helper_user_id),
    'settings', v_cfg - 'remito_copy_labels' - 'preprinted_offset_x_mm' - 'preprinted_offset_y_mm',
    'stops', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', s.id, 'seq', s.seq, 'kind', s.kind, 'status', s.status, 'customer_id', s.customer_id,
               'address_text', s.address_text, 'ship_to', s.ship_to, 'lat', s.lat, 'lng', s.lng,
               'contact_name', s.contact_name, 'contact_phone', s.contact_phone, 'notes', s.notes,
               'arrived_at', s.arrived_at, 'completed_at', s.completed_at,
               'failure_reason_label', s.failure_reason_label,
               'dispatches', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'id', d.id, 'number', d.number, 'status', d.status, 'outcome', x.outcome,
                          'customer_name', d.customer_name, 'notes', d.notes, 'sale_number', sa.number,
                          'items', coalesce(
                            (select jsonb_agg(jsonb_build_object('name', concat_ws(' · ', di.product_name, nullif(di.variant_label, '')),
                                                                 'qty', di.qty, 'unit', di.unit, 'sku', di.sku) order by di.sort)
                               from dispatch_items di where di.dispatch_id = d.id),
                            (select jsonb_agg(jsonb_build_object('name', si.product_name, 'qty', si.quantity - coalesce(si.returned_qty, 0),
                                                                 'unit', coalesce(si.unit_label, 'un'), 'sku', si.sku) order by si.created_at)
                               from sale_items si where si.sale_id = d.sale_id),
                            '[]'::jsonb),
                          'remito', (select jsonb_build_object('id', rm.id, 'pto_vta', rm.pto_vta, 'number', rm.number,
                                                               'cot_number', rm.cot_number, 'signed_copy_path', rm.signed_copy_path)
                                       from remitos rm
                                      where rm.dispatch_id = d.id and rm.status = 'emitido' and rm.deleted_at is null
                                      limit 1)) order by d.number)
                   from route_stop_dispatches x
                   join dispatches d on d.id = x.dispatch_id
                   left join sales sa on sa.id = d.sale_id
                  where x.stop_id = s.id), '[]'::jsonb),
               'last_event', (select jsonb_build_object('id', e.id, 'type', e.type, 'occurred_at', e.occurred_at,
                                                        'reason_label', e.reason_label, 'note', e.note,
                                                        'lat', e.lat, 'lng', e.lng, 'distance_to_stop_m', e.distance_to_stop_m,
                                                        'photo_paths', to_jsonb(e.photo_paths), 'signature_path', e.signature_path,
                                                        'remito_photo_path', e.remito_photo_path,
                                                        'received_by_name', e.received_by_name, 'received_by_doc', e.received_by_doc)
                                from delivery_events e
                               where e.stop_id = s.id and e.type in ('entregado', 'no_entregado')
                               order by e.occurred_at desc limit 1))
             order by s.seq)
        from route_stops s
       where s.route_id = v_r.id and s.deleted_at is null), '[]'::jsonb));
end;
$$;
revoke all on function public.route_detail(uuid) from public, anon;
grant execute on function public.route_detail(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- B) route_items (copia de 20270103100000 + FIX null-auth)
-- -----------------------------------------------------------------------------
create or replace function public.route_items(p_route uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_r      delivery_routes;
begin
  select * into v_r from delivery_routes where id = p_route and tenant_id = v_tenant and deleted_at is null;
  if v_r.id is null then
    raise exception 'route_not_found';
  end if;
  if not coalesce(((v_r.driver_user_id = auth.uid() or v_r.helper_user_id = auth.uid())  -- FIX null-auth era:   if not (((v_r.driver_user_id = auth.uid() or v_r.helper_user_id = auth.uid())
           and member_has_capability(v_tenant, 'logistics.deliver'))
          or member_has_capability(v_tenant, 'logistics.view'), false) then  -- FIX null-auth era:           or member_has_capability(v_tenant, 'logistics.view')) then
    raise exception 'forbidden_capability' using errcode = '42501', detail = 'capability:logistics.view';
  end if;
  return jsonb_build_object(
    'route_id', v_r.id,
    'settings', _expedition_settings(v_tenant) - 'saved',
    'load_checked_at', v_r.load_checked_at,
    'dispatches', coalesce((
      select jsonb_agg(jsonb_build_object(
               'dispatch_id', d.id, 'number', d.number, 'stop_id', x.stop_id, 'outcome', x.outcome,
               'items', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'id', di.id, 'product_id', di.product_id, 'variant_id', di.variant_id,
                          'name', concat_ws(' · ', di.product_name, nullif(di.variant_label, '')),
                          'qty', di.qty, 'unit', di.unit,
                          'codes', to_jsonb(_exp_item_codes(di.product_id, di.variant_id)),
                          'load', (select jsonb_build_object('scanned', c.qty_scanned, 'reason', c.difference_reason)
                                     from dispatch_item_checks c where c.dispatch_item_id = di.id and c.stage = 'carga'),
                          'delivery', (select jsonb_build_object('scanned', c.qty_scanned, 'reason', c.difference_reason)
                                         from dispatch_item_checks c where c.dispatch_item_id = di.id and c.stage = 'entrega'))
                          order by di.sort, di.id)
                   from dispatch_items di where di.dispatch_id = d.id and di.qty > 0), '[]'::jsonb))
             order by d.number)
        from route_stop_dispatches x
        join dispatches d on d.id = x.dispatch_id
       where x.route_id = v_r.id and x.outcome <> 'quitado'), '[]'::jsonb));
end;
$$;
revoke all on function public.route_items(uuid) from public, anon;
grant execute on function public.route_items(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- C) route_positions_push (copia exacta de 20270102100000, ya NULL-safe)
-- -----------------------------------------------------------------------------
create or replace function public.route_positions_push(p_route uuid, p_points jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := _logi_assert('logistics.deliver');
  v_r      delivery_routes;
  v_cfg    jsonb;
  v_ok     jsonb;
  v_n      int := 0;
  v_valid  int := 0;
  v_last   record;
  v_prev   route_positions_last;
  v_off    int;
  v_since  timestamptz;
  v_alert  uuid;
  v_new    boolean := false;
  v_dev_m  int;
  v_dev_min int;
  v_veh    vehicles;
begin
  select * into v_r from delivery_routes where id = p_route and tenant_id = v_tenant and deleted_at is null;
  if v_r.id is null then
    raise exception 'route_not_found';
  end if;
  if not coalesce(v_r.driver_user_id = auth.uid() or v_r.helper_user_id = auth.uid(), false) then
    raise exception 'forbidden_capability' using errcode = '42501', detail = 'capability:logistics.deliver';
  end if;
  if v_r.status not in ('en_curso', 'cerrada') or v_r.started_at is null then
    raise exception 'route_not_started';
  end if;
  v_cfg := _route_tracking_cfg(v_tenant);
  if not (v_cfg ->> 'enabled')::boolean then
    return jsonb_build_object('ok', true, 'accepted', 0, 'disabled', true);
  end if;
  if jsonb_typeof(p_points) is distinct from 'array' then
    raise exception 'invalid_points';
  end if;
  if jsonb_array_length(p_points) > 300 then
    raise exception 'too_many_points';
  end if;

  -- Puntos válidos: ids del teléfono, coordenadas reales y hora dentro de la
  -- hoja (nunca futura).
  select coalesce(jsonb_agg(pt order by pt ->> 't'), '[]'::jsonb), count(*)
    into v_ok, v_valid
    from (
      select jsonb_build_object(
               'id', _uuid_or_null(x ->> 'id'),
               't', _ts_or_null(x ->> 't'),
               'lat', _num_or_null(x ->> 'lat'),
               'lng', _num_or_null(x ->> 'lng'),
               'acc', case when _num_or_null(x ->> 'acc') between 0 and 100000 then round(_num_or_null(x ->> 'acc'))::int end,
               'spd', case when _num_or_null(x ->> 'spd') between 0 and 120 then round(_num_or_null(x ->> 'spd')::numeric, 2) end,
               'hdg', case when _num_or_null(x ->> 'hdg') between 0 and 360 then round(_num_or_null(x ->> 'hdg'))::int end,
               'bat', case when _num_or_null(x ->> 'bat') between 0 and 100 then round(_num_or_null(x ->> 'bat'))::int end,
               'chg', case when x ->> 'chg' in ('true', 'false') then (x ->> 'chg')::boolean end,
               'dev', left(nullif(x ->> 'dev', ''), 80)) as pt
        from jsonb_array_elements(p_points) x
       where jsonb_typeof(x) = 'object'
    ) q
   where (pt ->> 'id') is not null
     and (pt ->> 't') is not null
     and (pt ->> 'lat')::double precision between -90 and 90
     and (pt ->> 'lng')::double precision between -180 and 180
     and not ((pt ->> 'lat')::double precision = 0 and (pt ->> 'lng')::double precision = 0)
     and (pt ->> 't')::timestamptz <= now() + interval '2 minutes'
     and (pt ->> 't')::timestamptz >= v_r.started_at - interval '5 minutes'
     and (v_r.closed_at is null or (pt ->> 't')::timestamptz <= v_r.closed_at + interval '2 minutes');

  if v_valid = 0 then
    return jsonb_build_object('ok', true, 'accepted', 0, 'ignored', jsonb_array_length(p_points));
  end if;

  insert into route_positions (id, tenant_id, route_id, user_id, recorded_at, lat, lng, accuracy_m, speed_mps,
                               heading, battery, charging, device_id)
  select (e ->> 'id')::uuid, v_tenant, v_r.id, auth.uid(), (e ->> 't')::timestamptz,
         (e ->> 'lat')::double precision, (e ->> 'lng')::double precision,
         (e ->> 'acc')::int, (e ->> 'spd')::numeric, (e ->> 'hdg')::smallint, (e ->> 'bat')::smallint,
         (e ->> 'chg')::boolean, e ->> 'dev'
    from jsonb_array_elements(v_ok) e
  on conflict (id) do nothing;
  get diagnostics v_n = row_count;

  -- La más nueva del lote.
  select (e ->> 't')::timestamptz as t, (e ->> 'lat')::double precision as lat, (e ->> 'lng')::double precision as lng,
         (e ->> 'acc')::int as acc, (e ->> 'spd')::numeric as spd, (e ->> 'hdg')::smallint as hdg,
         (e ->> 'bat')::smallint as bat, (e ->> 'chg')::boolean as chg
    into v_last
    from jsonb_array_elements(v_ok) e
   order by (e ->> 't')::timestamptz desc
   limit 1;

  select * into v_prev from route_positions_last where route_id = v_r.id for update;
  if v_prev.route_id is not null and v_last.t <= v_prev.recorded_at then
    update route_positions_last set points = points + v_n where route_id = v_r.id;
    return jsonb_build_object('ok', true, 'accepted', v_n, 'off_route_m', v_prev.off_route_m,
                              'alert', v_prev.alert_id is not null);
  end if;

  v_since := v_prev.off_route_since;
  v_alert := v_prev.alert_id;
  v_off := v_prev.off_route_m;
  if v_r.status = 'en_curso' then
    v_dev_m := (v_cfg ->> 'deviation_m')::int;
    v_dev_min := (v_cfg ->> 'deviation_minutes')::int;
    -- Con mala precisión no se juzga el desvío.
    if v_last.acc is null or v_last.acc <= 200 then
      v_off := _path_distance_m(v_last.lat, v_last.lng, _route_path(v_r.id));
      if v_off is not null and v_off > v_dev_m then
        v_since := coalesce(v_since, v_last.t);
        if v_alert is null and v_last.t - v_since >= make_interval(mins => v_dev_min) then
          insert into route_alerts (tenant_id, route_id, kind, started_at, max_distance_m, lat, lng)
          values (v_tenant, v_r.id, 'desvio', v_since, v_off, v_last.lat, v_last.lng)
          returning id into v_alert;
          v_new := true;
          select * into v_veh from vehicles where id = v_r.vehicle_id;
          insert into notifications (target_tenant_id, target_role, type, severity, title, body, action_label, action_url,
                                     requires_ack, expires_at)
          select v_tenant, role, 'pedidos', 'warning',
                 'Un camión se desvió de la ruta',
                 'Hoja N° ' || v_r.number
                   || coalesce(' (' || v_veh.name || coalesce(' ' || v_veh.plate, '') || ')', '')
                   || ': está a ' || case when v_off >= 1000 then replace(round(v_off / 1000.0, 1)::text, '.', ',') || ' km'
                                  else v_off::text || ' m' end
                   || ' de la ruta planificada desde hace ' || v_dev_min || ' minutos o más.',
                 'Ver en el mapa', '/logistica/mapa?hoja=' || v_r.id::text,
                 false, now() + interval '12 hours'
            from unnest(array['owner', 'manager']) role;
          insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
          values (v_tenant, auth.uid(), 'delivery_routes', v_r.id, 'route_deviation_detected',
                  jsonb_build_object('alert_id', v_alert, 'distance_m', v_off, 'since', v_since,
                                     'lat', v_last.lat, 'lng', v_last.lng), v_r.store_id);
        elsif v_alert is not null then
          update route_alerts set max_distance_m = greatest(coalesce(max_distance_m, 0), v_off)
           where id = v_alert;
        end if;
      elsif v_off is not null then
        -- Volvió a la ruta: se cierra el desvío.
        if v_alert is not null then
          update route_alerts set ended_at = v_last.t where id = v_alert and ended_at is null;
        end if;
        v_since := null;
        v_alert := null;
      end if;
    end if;
  else
    -- Hoja cerrada: no hay desvío abierto.
    if v_alert is not null then
      update route_alerts set ended_at = coalesce(v_r.closed_at, now()) where id = v_alert and ended_at is null;
    end if;
    v_since := null;
    v_alert := null;
  end if;

  insert into route_positions_last (route_id, tenant_id, user_id, lat, lng, accuracy_m, speed_mps, heading, battery, charging,
                                    recorded_at, received_at, points, off_route_m, off_route_since, alert_id)
  values (v_r.id, v_tenant, auth.uid(), v_last.lat, v_last.lng, v_last.acc, v_last.spd, v_last.hdg, v_last.bat, v_last.chg,
          v_last.t, now(), v_n, v_off, v_since, v_alert)
  on conflict (route_id) do update set
    user_id = excluded.user_id, lat = excluded.lat, lng = excluded.lng, accuracy_m = excluded.accuracy_m,
    speed_mps = excluded.speed_mps, heading = excluded.heading,
    battery = coalesce(excluded.battery, route_positions_last.battery),
    charging = coalesce(excluded.charging, route_positions_last.charging),
    recorded_at = excluded.recorded_at, received_at = excluded.received_at,
    points = route_positions_last.points + excluded.points,
    off_route_m = excluded.off_route_m, off_route_since = excluded.off_route_since, alert_id = excluded.alert_id;

  return jsonb_build_object('ok', true, 'accepted', v_n, 'off_route_m', v_off, 'alert', v_alert is not null,
                            'new_alert', v_new);
end;
$$;
revoke all on function public.route_positions_push(uuid, jsonb) from public, anon;
grant execute on function public.route_positions_push(uuid, jsonb) to authenticated;
