-- =============================================================================
-- OPS-27b · El guard de rol corre antes que la búsqueda de la fila (ADR-267)
-- =============================================================================
-- Seguimiento de OPS-27 (ADR-219). La matriz de RPC × rol
-- (tests/integration/rpc-matriz-roles.test.ts) llama cada RPC de escritura como
-- `viewer` con IDs de relleno. En estas funciones la búsqueda de la fila
-- (turno, venta, despacho, cobro en espera, ajuste, parada…) o una validación
-- de argumentos corría antes que el control de rol, así que el viewer recibía
-- `*_not_found` / `invalid_*` y la matriz no podía probar que el guard exista.
-- En algunas (cobros en espera, ajustes) el único corte para el viewer era el
-- trigger role_write_guard de la tabla que escriben, o ninguno.
--
-- Arreglo: cada función es copia de su ÚLTIMA definición (archivo indicado en
-- cada bloque) más un guard al principio marcado "-- OPS-27b", con el mismo
-- errcode y mensaje que el guard que ya cortaba después:
--   * cobros en espera, caja, devolución, vale, producción:
--       member_role_in(negocio) = 'viewer' → 'forbidden_read_only' (42501),
--       igual que trg_role_write_guard. Sólo corta al viewer: staff interno
--       sin membresía, cron y service_role (sin rol) siguen como antes.
--   * logística (_dispatch_lock, dispatch_*, route_remove_stop):
--       stock_my_role() null o viewer → 'forbidden' (42501), igual que
--       _dispatch_lock / _order_assert / _logi_assert, por los que pasan todos
--       los caminos de esas funciones. _dispatch_lock cubre también las que lo
--       llaman en el declare (dispatch_advance, _deliver, _ship, _stock_status,
--       _damage_report, _issue_resolve, _partial_deliver, _request_stock).
--       dispatch_cancel además adelanta 'cancel_requires_manager'.
--   * config_override_copy / _set: is_tenant_manager() → 'forbidden' (42501),
--       el mismo de _config_scope_check, antes de validar argumentos.
--   * stock_adjustment_decide / _decide_many: _stock_can_approve →
--       'forbidden_approver' (42501) antes de buscar el ajuste (la política es
--       por negocio). _decide_many antes devolvía 2xx con el error adentro.
-- Además, la sonda con entidades reales encontró RPC donde el viewer
-- escribía (o la denegación no era un error de permiso) y llevan el mismo
-- guard de viewer: cash_drawer_open y log_cart_removal (registraban evento y
-- auditoría), customer_note_add (agregaba la nota), customer_attachment_add y
-- cash_shift_save_count ('shift_not_owned' sin 42501). En customer_note_add /
-- _attachment_add la búsqueda del cliente vive en el declare
-- (_c360_assert): el guard queda primero en el cuerpo.
-- El guard original queda donde estaba (redundante): los roles autorizados
-- recorren exactamente el mismo camino. Firma, volatilidad, SECURITY
-- DEFINER/INVOKER, search_path y grants no cambian
-- (tests/unit/ops27bMigration.test.ts compara cada copia con su origen).
-- Sin DDL de tablas: sólo CREATE OR REPLACE FUNCTION (lock breve de catálogo).
-- =============================================================================


-- -----------------------------------------------------------------------------
-- _pc_lock_for_user: copia de 20261014100000_cobros_en_espera.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function _pc_lock_for_user(p_id uuid, p_version integer)
returns pending_charges
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_c pending_charges%rowtype;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(current_tenant_id()) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  select * into v_c from pending_charges
   where id = p_id and tenant_id = current_tenant_id() and deleted_at is null
   for update;
  if not found then raise exception 'pending_charge_not_found'; end if;
  if not user_can_access_store(v_c.store_id) then raise exception 'store_not_allowed'; end if;
  if p_version is not null and p_version <> v_c.version then raise exception 'version_conflict'; end if;
  return v_c;
end;
$$;
revoke all on function _pc_lock_for_user(uuid, integer) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- _pc_on_close: copia de 20261014100000_cobros_en_espera.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function _pc_on_close(p_shift_id uuid, p_action text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant    uuid := current_tenant_id();
  v_store     uuid;
  v_c         pending_charges%rowtype;
  v_cancelled int := 0;
  v_carried   int := 0;
  v_amount    numeric := 0;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(current_tenant_id()) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  select store_id into v_store from cash_shifts
   where id = p_shift_id and tenant_id = v_tenant and status = 'open';
  if v_store is null then raise exception 'shift_not_open'; end if;
  if not user_can_access_store(v_store) then raise exception 'store_not_allowed'; end if;
  if p_action not in ('cancel', 'carry') then raise exception 'invalid_pending_action'; end if;

  for v_c in
    select * from pending_charges
     where tenant_id = v_tenant and cash_shift_id = p_shift_id
       and status in ('waiting', 'paid') and deleted_at is null
     for update
  loop
    v_amount := v_amount + v_c.amount;
    if p_action = 'cancel' and v_c.status = 'waiting' then
      update pending_charges
         set status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid(),
             cancel_reason = 'Cierre de caja', version = version + 1
       where id = v_c.id;
      update mp_payment_intents set status = 'cancelled', updated_at = now()
       where id = v_c.intent_id and status = 'pending';
      perform _pc_event(v_tenant, v_c.id, 'cancelled',
                        jsonb_build_object('reason', 'Cierre de caja', 'shift_id', p_shift_id));
      v_cancelled := v_cancelled + 1;
    else
      update pending_charges
         set cash_shift_id = null, carry_over = true, version = version + 1
       where id = v_c.id;
      perform _pc_event(v_tenant, v_c.id, 'carried_over', jsonb_build_object('shift_id', p_shift_id));
      v_carried := v_carried + 1;
    end if;
  end loop;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'cash_shifts', p_shift_id, 'pending_charges_on_close',
          jsonb_build_object('action', p_action, 'cancelled', v_cancelled,
                             'carried', v_carried, 'amount', v_amount));
  return jsonb_build_object('cancelled', v_cancelled, 'carried', v_carried, 'amount', v_amount);
end;
$$;
revoke all on function _pc_on_close(uuid, text) from public, anon;
grant execute on function _pc_on_close(uuid, text) to authenticated;

-- -----------------------------------------------------------------------------
-- park_pending_charge: copia de 20261014100000_cobros_en_espera.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function park_pending_charge(
  p_intent_id       uuid,
  p_sale            jsonb,
  p_cart            jsonb default '{}'::jsonb,
  p_lines           jsonb default '[]'::jsonb,
  p_cash_shift_id   uuid default null,
  p_channel         text default 'link',
  p_share_url       text default null,
  p_qr_data         text default null,
  p_customer_name   text default null,
  p_customer_email  text default null,
  p_customer_phone  text default null,
  p_expires_minutes integer default null,
  p_notes           text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v_i       record;
  v_shift   record;
  v_dry     jsonb;
  v_due     numeric;
  v_ttl     integer;
  v_id      uuid;
  v_expires timestamptz;
  v_cust    uuid;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(current_tenant_id()) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_tenant is null then raise exception 'no_tenant'; end if;
  perform assert_account_active(v_tenant);
  if not tenant_has_feature('cobros_en_espera') then
    raise exception 'feature_not_in_plan: cobros_en_espera';
  end if;
  perform _pc_assert_sale_args(p_sale);
  if p_channel not in ('qr', 'link') then raise exception 'invalid_channel'; end if;

  -- Turno: el que manda el POS (abierto, del negocio y de una sucursal permitida).
  if p_cash_shift_id is null then
    select r.o_shift_id into p_cash_shift_id from resolve_sale_shift(null, true) r;
  end if;
  select cs.id, cs.store_id, cs.cash_register_id, cs.status
    into v_shift
    from cash_shifts cs
   where cs.id = p_cash_shift_id and cs.tenant_id = v_tenant;
  if not found or v_shift.status <> 'open' then raise exception 'shift_not_open'; end if;
  if not user_can_access_store(v_shift.store_id) then raise exception 'store_not_allowed'; end if;

  -- Intent: del negocio, pendiente y no estacionado. El lock serializa con el
  -- webhook: si el cliente pagó justo antes, se avisa y el POS registra la venta.
  select id, status, amount, sale_id, provider_key
    into v_i
    from mp_payment_intents
   where id = p_intent_id and tenant_id = v_tenant
   for update;
  if not found then raise exception 'intent_not_found'; end if;
  if v_i.status = 'approved' or v_i.sale_id is not null then raise exception 'intent_already_paid'; end if;
  if v_i.status <> 'pending' then raise exception 'intent_not_pending'; end if;
  if exists (
    select 1 from pending_charges
     where intent_id = p_intent_id or p_intent_id = any (previous_intent_ids)
  ) then
    raise exception 'intent_already_parked';
  end if;

  -- Total autoritativo: create_sale en seco con el mismo carrito y turno.
  v_dry := _pc_dry_run(p_sale, v_shift.id);
  v_due := round(coalesce((v_dry ->> 'total')::numeric, 0) + coalesce((v_dry ->> 'tip')::numeric, 0), 2);
  if abs(v_due - v_i.amount) > 0.01 then
    raise exception 'amount_mismatch';
  end if;

  v_ttl := least(greatest(coalesce(p_expires_minutes, 1440), 5), pending_charge_max_ttl(v_i.provider_key));
  v_expires := now() + make_interval(mins => v_ttl);
  v_cust := nullif(p_sale ->> 'customer_id', '')::uuid;

  insert into pending_charges (
    tenant_id, store_id, register_id, cash_shift_id, origin_shift_id, created_by,
    customer_id, customer_name, customer_email, customer_phone,
    sale_args, cart, lines, amount, sale_total, provider_key, channel, intent_id,
    share_url, qr_data, expires_at, notes
  ) values (
    v_tenant, v_shift.store_id, v_shift.cash_register_id, v_shift.id, v_shift.id, auth.uid(),
    v_cust, nullif(btrim(coalesce(p_customer_name, '')), ''),
    nullif(lower(btrim(coalesce(p_customer_email, ''))), ''),
    nullif(btrim(coalesce(p_customer_phone, '')), ''),
    p_sale, coalesce(p_cart, '{}'::jsonb), coalesce(p_lines, '[]'::jsonb),
    v_i.amount, coalesce((v_dry ->> 'total')::numeric, 0), v_i.provider_key, p_channel, v_i.id,
    nullif(btrim(coalesce(p_share_url, '')), ''), nullif(p_qr_data, ''), v_expires,
    nullif(btrim(coalesce(p_notes, '')), '')
  )
  returning id into v_id;

  perform _pc_event(v_tenant, v_id, 'created',
                    jsonb_build_object('amount', v_i.amount, 'provider', v_i.provider_key,
                                       'channel', p_channel, 'expires_at', v_expires));
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'pending_charges', v_id, 'pending_charge_parked',
          jsonb_build_object('intent_id', v_i.id, 'amount', v_i.amount, 'provider', v_i.provider_key,
                             'store_id', v_shift.store_id, 'shift_id', v_shift.id,
                             'customer_id', v_cust, 'expires_at', v_expires));

  return jsonb_build_object('id', v_id, 'expires_at', v_expires, 'amount', v_i.amount,
                            'sale_total', (v_dry ->> 'total')::numeric);
end;
$$;
revoke all on function park_pending_charge(uuid, jsonb, jsonb, jsonb, uuid, text, text, text, text, text, text, integer, text) from public, anon;
grant execute on function park_pending_charge(uuid, jsonb, jsonb, jsonb, uuid, text, text, text, text, text, text, integer, text) to authenticated;

-- -----------------------------------------------------------------------------
-- mark_pending_charge_shared: copia de 20261014100000_cobros_en_espera.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function mark_pending_charge_shared(
  p_id  uuid,
  p_via text,
  p_to  text default null
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_c pending_charges%rowtype;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(current_tenant_id()) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if p_via not in ('whatsapp', 'email', 'sms', 'copy', 'native', 'qr') then
    raise exception 'invalid_channel';
  end if;
  v_c := _pc_lock_for_user(p_id, null);
  update pending_charges
     set shared_via = case when p_via = any (shared_via) then shared_via else array_append(shared_via, p_via) end,
         share_count = share_count + 1
   where id = v_c.id;
  perform _pc_event(v_c.tenant_id, v_c.id, 'shared',
                    jsonb_build_object('via', p_via, 'to', nullif(btrim(coalesce(p_to, '')), '')));
end;
$$;
revoke all on function mark_pending_charge_shared(uuid, text, text) from public, anon;
grant execute on function mark_pending_charge_shared(uuid, text, text) to authenticated;

-- -----------------------------------------------------------------------------
-- open_cash_shift: copia de 20261017120000_propiedad_caja.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function open_cash_shift(
  p_register_id uuid,
  p_opening_amount numeric
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant   uuid := current_tenant_id();
  v_shift_id uuid;
  v_reg      record;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  -- BUG A: no se opera con la cuenta bloqueada por falta de pago.
  perform assert_account_active(v_tenant);
  -- H113: suspendido, de licencia o dado de baja no abre caja.
  perform assert_staff_operational();

  -- F17 · H89/H91: la caja tiene que ser del negocio, estar activa, en una
  -- sucursal activa y en la que el usuario pueda operar.
  select cr.id, cr.is_active, cr.deleted_at, s.id as store_id,
         s.is_active as store_active, s.deleted_at as store_deleted
    into v_reg
    from cash_registers cr
    join stores s on s.id = cr.store_id
   where cr.id = p_register_id and cr.tenant_id = v_tenant;
  if not found or v_reg.deleted_at is not null or v_reg.store_deleted is not null then
    raise exception 'register_not_found';
  end if;
  if not v_reg.is_active then raise exception 'register_inactive'; end if;
  if not v_reg.store_active then raise exception 'store_paused'; end if;
  if not user_can_access_store(v_reg.store_id) then raise exception 'store_not_allowed'; end if;

  -- Un turno abierto por caja (lock para dos aperturas simultáneas).
  perform pg_advisory_xact_lock(hashtext('open_shift:' || p_register_id::text));
  if exists (
    select 1 from cash_shifts
    where cash_register_id = p_register_id
      and tenant_id = v_tenant
      and status = 'open'
  ) then
    raise exception 'shift_already_open';
  end if;

  -- H114: un turno abierto por usuario en todo el negocio.
  perform pg_advisory_xact_lock(hashtext('open_shift_user:' || v_tenant::text || ':' || coalesce(auth.uid()::text, '')));
  if auth.uid() is not null and exists (
    select 1 from cash_shifts
     where tenant_id = v_tenant and status = 'open' and opened_by = auth.uid()
  ) then
    raise exception 'user_has_open_shift';
  end if;

  insert into cash_shifts (cash_register_id, opening_amount, status)
  values (p_register_id, p_opening_amount, 'open')
  returning id into v_shift_id;

  return v_shift_id;
end;
$$;
revoke execute on function public.open_cash_shift(uuid, numeric) from public, anon;
grant execute on function public.open_cash_shift(uuid, numeric) to authenticated;

-- -----------------------------------------------------------------------------
-- close_cash_shift: copia de 20261015120000_venta_config_efectiva.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function close_cash_shift(
  p_shift_id       uuid,
  p_closing_amount numeric,
  p_notes          text default null,
  p_pending_action text default null
)
returns numeric
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_opening    numeric;
  v_expected   numeric;
  v_diff       numeric;
  v_store      uuid;
  v_opened_at  timestamptz;
  v_opened_by  uuid;
  v_znum       bigint;
  v_sales_count   integer;
  v_sales_total   numeric;
  v_disc_total    numeric;
  v_voids_count   integer;
  v_voids_total   numeric;
  v_cash_in    numeric;
  v_cash_out   numeric;
  v_breakdown  jsonb;
  v_req        boolean;
  v_tol        numeric;
  v_account    jsonb;
  v_pending    integer;
  v_eff        jsonb;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(current_tenant_id()) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  select cs.opening_amount, cs.opened_at, cs.opened_by, cr.store_id
    into v_opening, v_opened_at, v_opened_by, v_store
  from cash_shifts cs
  join cash_registers cr on cr.id = cs.cash_register_id
  where cs.id = p_shift_id and cs.tenant_id = current_tenant_id() and cs.status = 'open';
  if v_opening is null then
    raise exception 'shift_not_open';
  end if;

  select v_opening
       + coalesce(sum(case when type = 'income' then amount
                           when type = 'expense' then -amount
                           when type = 'sale' and payment_method = 'cash' then amount
                           when type = 'sale_void' and payment_method = 'cash' then -amount
                           else 0 end), 0)
    into v_expected
  from cash_movements
  where cash_shift_id = p_shift_id and tenant_id = current_tenant_id();

  v_diff := p_closing_amount - v_expected;

  -- Motivo obligatorio si la diferencia supera la tolerancia (si está activado).
  -- F17 · H92 (ADR-049): motivo y tolerancia efectivos de la sucursal y la
  -- caja del turno (negocio ← grupo ← sucursal ← caja).
  v_eff := _pos_close_config(p_shift_id);
  v_req := (v_eff ->> 'require_close_reason')::boolean;
  v_tol := (v_eff ->> 'close_tolerance')::numeric;
  if coalesce(v_req, false)
     and abs(v_diff) > coalesce(v_tol, 0)
     and (p_notes is null or btrim(p_notes) = '') then
    raise exception 'close_needs_reason';
  end if;

  -- Cobros en espera (ADR-048): sin estados huérfanos. Con cobros abiertos en
  -- el turno hay que decidir: cancelarlos o pasarlos a la próxima apertura.
  select count(*) into v_pending
  from pending_charges
  where tenant_id = current_tenant_id() and cash_shift_id = p_shift_id
    and status in ('waiting', 'paid') and deleted_at is null;
  if v_pending > 0 then
    if p_pending_action is null then
      raise exception 'pending_charges_decision_required';
    end if;
    perform _pc_on_close(p_shift_id, p_pending_action);
  end if;

  update cash_shifts
     set status = 'closed',
         closed_at = now(),
         closed_by = auth.uid(),
         expected_amount = v_expected,
         closing_amount = p_closing_amount,
         notes = p_notes
   where id = p_shift_id and tenant_id = current_tenant_id();

  select count(*) filter (where status = 'completed'),
         coalesce(sum(total) filter (where status = 'completed'), 0),
         coalesce(sum(discount_total) filter (where status = 'completed'), 0),
         count(*) filter (where status = 'voided'),
         coalesce(sum(total) filter (where status = 'voided'), 0)
    into v_sales_count, v_sales_total, v_disc_total, v_voids_count, v_voids_total
  from sales
  where cash_shift_id = p_shift_id and tenant_id = current_tenant_id();

  select coalesce(sum(amount) filter (where type = 'income'), 0),
         coalesce(sum(amount) filter (where type = 'expense'), 0)
    into v_cash_in, v_cash_out
  from cash_movements
  where cash_shift_id = p_shift_id and tenant_id = current_tenant_id();

  select coalesce(jsonb_object_agg(payment_method, t), '{}'::jsonb)
    into v_breakdown
  from (
    select payment_method, sum(amount) as t
    from cash_movements
    where cash_shift_id = p_shift_id and tenant_id = current_tenant_id()
      and type = 'sale' and payment_method is not null
    group by payment_method
  ) s;

  -- CC v2: cobros de cuenta corriente del turno por medio (los de efectivo ya
  -- están en cash_in y en el esperado; acá se informan todos).
  select coalesce(jsonb_object_agg(method, t), '{}'::jsonb)
    into v_account
  from (
    select m.method, round(sum(-m.delta), 2) as t
    from customer_account_movements m
    where m.cash_shift_id = p_shift_id and m.tenant_id = current_tenant_id()
      and m.kind = 'payment' and m.voided_at is null and m.method is not null
    group by m.method
  ) a;

  select coalesce(max(z_number), 0) + 1 into v_znum
  from cash_z_closures where tenant_id = current_tenant_id();

  insert into cash_z_closures (
    store_id, cash_shift_id, z_number, opened_at, closed_at, opened_by, closed_by,
    opening_amount, closing_amount, expected_amount, difference,
    sales_count, sales_total, discounts_total, voids_count, voids_total,
    cash_in, cash_out, payment_breakdown, account_collected
  ) values (
    v_store, p_shift_id, v_znum, v_opened_at, now(), v_opened_by, auth.uid(),
    v_opening, p_closing_amount, v_expected, v_diff,
    v_sales_count, v_sales_total, v_disc_total, v_voids_count, v_voids_total,
    v_cash_in, v_cash_out, v_breakdown, v_account
  )
  on conflict (cash_shift_id) do nothing;

  return v_diff;
end;
$$;
revoke execute on function close_cash_shift(uuid, numeric, text, text) from public, anon;
grant  execute on function close_cash_shift(uuid, numeric, text, text) to authenticated;

-- -----------------------------------------------------------------------------
-- return_sale: copia de 20261013120000_venta_sucursal_del_turno.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function return_sale(
  p_sale_id uuid,
  p_items jsonb,
  p_reason text default null,
  p_refund text default 'cash'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_sale   record;
  v_store  uuid;
  v_shift  uuid;
  v_number bigint;
  v_total  numeric := 0;
  v_ret    uuid;
  v_it     record;
  v_si     record;
  v_unit   numeric;
  v_qty    numeric;
  v_line   numeric;
  v_restock text;
  v_ratio  numeric := 1;
  -- CC v2: parte acreditada en la cuenta corriente.
  v_acc    numeric := 0;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_tenant is null then raise exception 'no_tenant'; end if;
  -- BUG A: no se opera con la cuenta bloqueada por falta de pago.
  perform assert_account_active(v_tenant);
  -- CC v2: se acepta el reintegro a la cuenta corriente.
  if p_refund not in ('cash','store_credit','account') then raise exception 'invalid_refund'; end if;

  select * into v_sale from sales where id = p_sale_id and tenant_id = v_tenant;
  if not found then raise exception 'sale_not_found'; end if;
  if v_sale.status <> 'completed' then raise exception 'sale_not_returnable'; end if;
  if p_refund = 'store_credit' and v_sale.customer_id is null then
    raise exception 'store_credit_needs_customer';
  end if;
  if p_refund = 'account' and v_sale.customer_id is null then
    raise exception 'account_needs_customer';
  end if;

  if v_sale.subtotal is not null and v_sale.subtotal > 0 then
    v_ratio := v_sale.total / v_sale.subtotal;
  end if;

  -- F17 · H90: turno y sucursal de la caja en uso; el reingreso de stock va a
  -- esa sucursal (o a la de la venta si no hay turno y no hace falta).
  select r.o_shift_id, r.o_store_id into v_shift, v_store
    from resolve_sale_shift(null, p_refund = 'cash') r;
  v_store := coalesce(v_store, v_sale.store_id);

  if p_refund = 'cash' then
    if v_shift is null then raise exception 'no_open_shift'; end if;
  end if;

  -- Correlativo de devolución con advisory lock por tenant.
  perform pg_advisory_xact_lock(hashtext('sale_return_number:' || v_tenant::text));

  select coalesce(max(number), 0) + 1 into v_number from sale_returns where tenant_id = v_tenant;
  insert into sale_returns (sale_id, customer_id, number, reason, refund_method, total)
  values (p_sale_id, v_sale.customer_id, v_number, p_reason, p_refund, 0)
  returning id into v_ret;

  for v_it in
    select * from jsonb_to_recordset(p_items)
      as x(sale_item_id uuid, quantity numeric, restock text)
  loop
    v_qty := coalesce(v_it.quantity, 0);
    if v_qty <= 0 then continue; end if;

    select * into v_si from sale_items
      where id = v_it.sale_item_id and sale_id = p_sale_id
      for update;
    if not found then raise exception 'item_not_found'; end if;
    if v_qty > (v_si.quantity - coalesce(v_si.returned_qty, 0)) then
      raise exception 'qty_exceeds';
    end if;

    v_unit := case when v_si.quantity > 0 then v_si.subtotal / v_si.quantity else v_si.unit_price end;
    v_line := round(v_unit * v_qty * v_ratio, 2);
    v_total := v_total + v_line;
    v_restock := coalesce(v_it.restock, 'stock');
    if v_restock not in ('stock','review','discard') then v_restock := 'stock'; end if;

    insert into sale_return_items (return_id, sale_item_id, product_id, quantity, unit_price, subtotal, restock)
    values (v_ret, v_si.id, v_si.product_id, v_qty, v_unit, v_line, v_restock);

    update sale_items set returned_qty = coalesce(returned_qty, 0) + v_qty where id = v_si.id;

    if v_restock = 'stock' and v_si.product_id is not null then
      if v_si.variant_id is not null then
        update product_variants pv set stock = pv.stock + v_qty, updated_at = now()
          where pv.id = v_si.variant_id and pv.tenant_id = v_tenant
            and exists (select 1 from products p where p.id = v_si.product_id and p.tenant_id = v_tenant and p.track_stock);
        insert into stock_movements (tenant_id, product_id, variant_id, store_id, delta, reason, reference_id)
        select v_tenant, v_si.product_id, v_si.variant_id, v_store, v_qty, 'return', v_ret
        where exists (select 1 from products p where p.id = v_si.product_id and p.tenant_id = v_tenant and p.track_stock);
      else
        update products set stock = stock + v_qty, updated_at = now()
          where id = v_si.product_id and tenant_id = v_tenant and track_stock;
        insert into stock_movements (tenant_id, product_id, store_id, delta, reason, reference_id)
        select v_tenant, v_si.product_id, v_store, v_qty, 'return', v_ret
        where exists (select 1 from products where id = v_si.product_id and tenant_id = v_tenant and track_stock);
      end if;
    end if;
  end loop;

  if v_total <= 0 then raise exception 'empty_return'; end if;
  update sale_returns set total = v_total where id = v_ret;

  -- CC v2: lo pagado con cuenta corriente vuelve a la cuenta (no en efectivo);
  -- con reintegro 'account' vuelve todo a la cuenta.
  if p_refund in ('cash', 'account') then
    v_acc := account_return_credit(p_sale_id, v_total, p_refund = 'account',
                                   'Devolución #' || v_number || ' venta #' || v_sale.number);
    update sale_returns
       set account_credited = v_acc,
           refund_method = case when p_refund = 'account' or v_acc >= v_total then 'account' else refund_method end
     where id = v_ret;
  end if;

  if p_refund = 'cash' then
    if v_total - v_acc > 0 then
      insert into cash_movements (cash_shift_id, type, amount, payment_method, reason, reference_id)
      values (v_shift, 'expense', v_total - v_acc, 'cash', 'Devolución venta #' || v_sale.number, v_ret);
    end if;
  elsif p_refund = 'store_credit' then
    insert into store_credit_movements (customer_id, delta, reason, sale_return_id)
    values (v_sale.customer_id, v_total, 'Devolución venta #' || v_sale.number, v_ret);
  end if;

  return jsonb_build_object('return_id', v_ret, 'number', v_number, 'total', v_total,
                            'account_credited', v_acc,
                            'cash_refund', case when p_refund = 'cash' then v_total - v_acc else 0 end);
end;
$$;
revoke all on function public.return_sale(uuid, jsonb, text, text) from public, anon;
grant execute on function public.return_sale(uuid, jsonb, text, text) to authenticated;

-- -----------------------------------------------------------------------------
-- redeem_store_credit_voucher: copia de 20260608240000_returns_overhaul.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function redeem_store_credit_voucher(
  p_code        text,
  p_customer_id uuid default null,
  p_store_id    uuid default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v_v       record;
  v_target  uuid;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if p_code is null or btrim(p_code) = '' then raise exception 'voucher_not_found'; end if;

  select * into v_v from store_credit_vouchers
    where tenant_id = v_tenant and upper(btrim(code)) = upper(btrim(p_code))
    for update;
  if not found then raise exception 'voucher_not_found'; end if;
  if v_v.status = 'redeemed' then raise exception 'voucher_already_redeemed'; end if;
  if v_v.status = 'void' then raise exception 'voucher_void'; end if;
  if v_v.expires_at is not null and v_v.expires_at < now() then
    raise exception 'voucher_expired';
  end if;
  -- Scoping de sucursal: si el vale limita sucursales, la de canje debe estar.
  if v_v.allowed_branch_ids is not null and array_length(v_v.allowed_branch_ids, 1) is not null then
    if p_store_id is null or not (p_store_id = any (v_v.allowed_branch_ids)) then
      raise exception 'voucher_wrong_branch';
    end if;
  end if;

  -- Cliente destino del saldo: el del vale, o el indicado al canjear.
  v_target := coalesce(v_v.customer_id, p_customer_id);
  if v_target is null then raise exception 'voucher_needs_customer'; end if;

  update store_credit_vouchers
     set status = 'redeemed', redeemed_at = now(), redeemed_by = auth.uid(),
         redeemed_customer_id = v_target
   where id = v_v.id;

  -- Acredita el saldo a favor al cliente que canjea (ledger).
  insert into store_credit_movements (customer_id, delta, reason, voucher_id)
  values (v_target, v_v.amount, 'Canje vale ' || v_v.code, v_v.id);

  -- Auditoría: vale canjeado.
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'store_credit_vouchers', v_v.id, 'voucher_redeemed',
    jsonb_build_object('code', v_v.code, 'amount', v_v.amount, 'customer_id', v_target,
      'store_id', p_store_id));

  return jsonb_build_object('voucher_id', v_v.id, 'amount', v_v.amount, 'customer_id', v_target);
end;
$$;
revoke all on function redeem_store_credit_voucher(text, uuid, uuid) from public, anon;
grant execute on function redeem_store_credit_voucher(text, uuid, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- register_production: copia de 20261105100300_produccion_por_sucursal.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function register_production(
  p_product_id uuid,
  p_qty        numeric,
  p_notes      text default null,
  p_store_id   uuid default null
)
returns numeric
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_new_stock numeric;
  v_tenant    uuid := current_tenant_id();
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if coalesce(p_qty, 0) <= 0 then
    raise exception 'invalid_qty';
  end if;

  if p_store_id is not null then
    if not exists (
      select 1 from stores where id = p_store_id and tenant_id = v_tenant and deleted_at is null
    ) then
      raise exception 'store_not_found';
    end if;
    if not coalesce(user_can_access_store(p_store_id), false) then
      raise exception 'forbidden' using errcode = '42501';
    end if;
    if p_store_id is distinct from stock_default_store(v_tenant) then
      if not tenant_has_feature_for(v_tenant, 'multi_sucursal') then
        raise exception 'feature_not_in_plan: multi_sucursal';
      end if;
      if not tenant_has_feature_for(v_tenant, 'stock_sucursales') then
        raise exception 'feature_not_in_plan: stock_sucursales';
      end if;
    end if;
  end if;

  -- RLS limita el UPDATE al tenant actual; si no matchea, no actualiza nada.
  update products
     set stock = stock + p_qty,
         updated_by = auth.uid(),
         updated_at = now()
   where id = p_product_id
     and tenant_id = v_tenant
     and deleted_at is null
  returning stock into v_new_stock;

  if v_new_stock is null then
    raise exception 'product_not_found_or_forbidden';
  end if;

  insert into stock_movements (tenant_id, product_id, delta, reason, notes, created_by, store_id)
  values (v_tenant, p_product_id, p_qty, 'production', p_notes, auth.uid(), p_store_id);

  return v_new_stock;
end;
$$;
revoke all on function register_production(uuid, numeric, text, uuid) from public, anon;
grant execute on function register_production(uuid, numeric, text, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- stock_adjustment_decide: copia de 20261204100300_ajustes_stock_aprobacion.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function stock_adjustment_decide(p_id uuid, p_approve boolean, p_notes text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_notes  text := nullif(btrim(coalesce(p_notes, '')), '');
  r        stock_adjustments;
  v_pol    stock_adjustment_policy;
  v_delta  numeric;
  v_new    numeric;
begin
  if v_tenant is null then
    raise exception 'no_tenant' using errcode = '42501';
  end if;
  -- OPS-27b: el permiso de aprobar se valida antes de buscar el ajuste (ADR-267).
  select * into v_pol from stock_adjustment_policy where tenant_id = v_tenant; -- OPS-27b
  if not _stock_can_approve(v_tenant, v_pol.approver) then -- OPS-27b
    raise exception 'forbidden_approver' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  select * into r from stock_adjustments where id = p_id and tenant_id = v_tenant for update;
  if r.id is null then
    raise exception 'adjustment_not_found';
  end if;
  if r.status <> 'pending' then
    raise exception 'adjustment_not_pending';
  end if;
  select * into v_pol from stock_adjustment_policy where tenant_id = v_tenant;
  if not _stock_can_approve(v_tenant, v_pol.approver) then
    raise exception 'forbidden_approver' using errcode = '42501';
  end if;
  if r.requested_by = auth.uid() then
    raise exception 'self_approval_forbidden' using errcode = '42501';
  end if;
  if not user_can_access_store(r.store_id) then
    raise exception 'store_forbidden' using errcode = '42501';
  end if;
  if v_notes is not null and char_length(v_notes) > 300 then
    raise exception 'notes_too_long';
  end if;

  if coalesce(p_approve, false) then
    v_delta := case when r.mode = 'set'
                    then r.qty - _stock_scope_qty(r.store_id, r.warehouse_id, r.product_id, r.variant_id)
                    else r.delta end;
    v_new := _stock_adjust_apply(v_tenant, r.store_id, r.warehouse_id, r.product_id, r.variant_id, v_delta,
                                 r.reason, coalesce(r.notes, 'Ajuste aprobado'), r.id);
    update stock_adjustments
       set status = 'applied', decided_by = auth.uid(), decided_at = now(), decision_notes = v_notes,
           applied_delta = v_delta, applied_at = now(), updated_at = now()
     where id = r.id;
  else
    if v_notes is null then
      raise exception 'decision_notes_required';
    end if;
    update stock_adjustments
       set status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_notes = v_notes,
           updated_at = now()
     where id = r.id;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data,
                          reason, store_id)
  values (v_tenant, auth.uid(), 'stock_adjustments', r.id,
          case when coalesce(p_approve, false) then 'stock_adjustment_approved' else 'stock_adjustment_rejected' end,
          jsonb_build_object('status', 'pending', 'delta', r.delta, 'requested_by', r.requested_by),
          jsonb_build_object('status', case when coalesce(p_approve, false) then 'applied' else 'rejected' end,
                             'applied_delta', v_delta, 'new_qty', v_new),
          v_notes, r.store_id);

  if r.requested_by is not null then
    begin
      insert into notifications (target_tenant_id, target_role, target_user_id, type, severity,
                                 title, body, action_label, action_url, expires_at)
      values (v_tenant, null, r.requested_by, 'comercial',
              case when coalesce(p_approve, false) then 'info' else 'warning' end,
              case when coalesce(p_approve, false) then 'Ajuste de stock aprobado' else 'Ajuste de stock rechazado' end,
              coalesce(v_notes, 'Revisá el detalle en Inventario.'),
              'Ver', '/inventario?tab=ajustes', now() + interval '30 days');
    exception when others then
      raise warning 'stock_adjustment_decide notify: %', sqlerrm;
    end;
  end if;

  return jsonb_build_object('id', r.id,
                            'status', case when coalesce(p_approve, false) then 'applied' else 'rejected' end,
                            'applied_delta', v_delta, 'new_qty', v_new);
end;
$$;
revoke all on function stock_adjustment_decide(uuid, boolean, text) from public, anon;
grant execute on function stock_adjustment_decide(uuid, boolean, text) to authenticated;

-- -----------------------------------------------------------------------------
-- config_override_copy: copia de 20261015100000_config_heredable.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function config_override_copy(
  p_from_scope text,
  p_from_id    uuid,
  p_to_scope   text,
  p_to_id      uuid,
  p_domains    text[] default null,
  p_mode       text default 'replace'
)
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_count  int := 0;
  r        record;
  v_src    jsonb;
  v_dst    jsonb;
  v_patch  jsonb;
  v_clear  text[];
  k        text;
  v        jsonb;
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if not is_tenant_manager() then raise exception 'forbidden' using errcode = '42501'; end if; -- OPS-27b: rol antes que los datos (ADR-267)
  if p_mode not in ('replace', 'merge') then raise exception 'invalid_mode'; end if;
  if p_from_scope = p_to_scope and p_from_id = p_to_id then raise exception 'same_scope'; end if;
  perform _config_scope_check(v_tenant, p_from_scope, p_from_id);
  perform _config_scope_check(v_tenant, p_to_scope, p_to_id);

  for r in
    select d.domain, d.domain_key
      from (
        select domain, domain_key from config_overrides
         where tenant_id = v_tenant and deleted_at is null
           and ((scope = p_from_scope and scope_id = p_from_id)
             or (p_mode = 'replace' and scope = p_to_scope and scope_id = p_to_id))
      ) d
     where p_domains is null or d.domain = any (p_domains)
     group by d.domain, d.domain_key
  loop
    select patch into v_src from config_overrides
     where tenant_id = v_tenant and scope = p_from_scope and scope_id = p_from_id
       and domain = r.domain and domain_key = r.domain_key and deleted_at is null;
    select patch into v_dst from config_overrides
     where tenant_id = v_tenant and scope = p_to_scope and scope_id = p_to_id
       and domain = r.domain and domain_key = r.domain_key and deleted_at is null;
    v_src := coalesce(v_src, '{}'::jsonb);
    v_dst := coalesce(v_dst, '{}'::jsonb);
    v_patch := '{}'::jsonb;
    for k, v in select * from jsonb_each(v_src) loop
      if config_field_type(r.domain, p_to_scope, k) is not null then
        v_patch := v_patch || jsonb_build_object(k, v);
      end if;
    end loop;
    v_clear := '{}'::text[];
    if p_mode = 'replace' then
      select coalesce(array_agg(x), '{}'::text[]) into v_clear
        from jsonb_object_keys(v_dst) x where not (v_patch ? x);
    end if;
    if v_patch <> '{}'::jsonb or cardinality(v_clear) > 0 then
      perform config_override_set(p_to_scope, p_to_id, r.domain, r.domain_key, v_patch, v_clear);
      v_count := v_count + 1;
    end if;
  end loop;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'config_overrides', p_to_id, 'config_override_copied',
          jsonb_build_object('from_scope', p_from_scope, 'from_id', p_from_id,
                             'to_scope', p_to_scope, 'to_id', p_to_id,
                             'domains', p_domains, 'mode', p_mode, 'touched', v_count));
  return v_count;
end;
$$;
revoke all on function config_override_copy(text, uuid, text, uuid, text[], text) from public, anon;
grant execute on function config_override_copy(text, uuid, text, uuid, text[], text) to authenticated;

-- -----------------------------------------------------------------------------
-- config_override_set: copia de 20261015100000_config_heredable.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function config_override_set(
  p_scope      text,
  p_scope_id   uuid,
  p_domain     text,
  p_domain_key text default '',
  p_patch      jsonb default '{}'::jsonb,
  p_clear      text[] default '{}'::text[]
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_key    text := coalesce(p_domain_key, '');
  v_row    config_overrides%rowtype;
  v_before jsonb;
  v_after  jsonb;
  v_type   text;
  v_err    text;
  v_feat   text;
  k        text;
  v        jsonb;
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if not is_tenant_manager() then raise exception 'forbidden' using errcode = '42501'; end if; -- OPS-27b: rol antes que los datos (ADR-267)
  if p_domain not in ('payment_method', 'pos_settings', 'ticket') then raise exception 'invalid_domain'; end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then raise exception 'invalid_patch'; end if;
  perform _config_scope_check(v_tenant, p_scope, p_scope_id);

  if p_domain = 'payment_method' then
    if not exists (select 1 from payment_providers where key = v_key) then
      raise exception 'invalid_domain_key';
    end if;
  elsif v_key <> '' then
    raise exception 'invalid_domain_key';
  end if;

  for k, v in select * from jsonb_each(p_patch) loop
    v_type := config_field_type(p_domain, p_scope, k);
    if v_type is null then raise exception 'field_not_allowed: %', k using errcode = '22023'; end if;
    v_err := config_field_error(p_domain, k, v_type, v);
    if v_err is not null then raise exception '%: %', v_err, k using errcode = '22023'; end if;
  end loop;

  -- Gating antes de la herencia: un override nunca prende un medio que el
  -- plan no tiene.
  if p_domain = 'payment_method' and (p_patch ->> 'enabled')::boolean is true then
    v_feat := payment_method_plan_key(v_key);
    if v_feat is not null and not tenant_has_feature_for(v_tenant, v_feat) then
      raise exception 'payment_method_not_allowed: %', v_key using errcode = '42501';
    end if;
  end if;

  select * into v_row from config_overrides
   where tenant_id = v_tenant and scope = p_scope and scope_id = p_scope_id
     and domain = p_domain and domain_key = v_key and deleted_at is null
   for update;
  v_before := coalesce(v_row.patch, '{}'::jsonb);
  v_after := (v_before || p_patch) - coalesce(p_clear, '{}'::text[]);

  if v_after = v_before then
    return v_after;
  end if;

  if v_row.id is null then
    insert into config_overrides (tenant_id, scope, scope_id, domain, domain_key, patch, updated_by)
    values (v_tenant, p_scope, p_scope_id, p_domain, v_key, v_after, auth.uid())
    returning * into v_row;
  elsif v_after = '{}'::jsonb then
    update config_overrides set patch = v_after, deleted_at = now(), updated_by = auth.uid()
     where id = v_row.id;
  else
    update config_overrides set patch = v_after, updated_by = auth.uid() where id = v_row.id;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'config_overrides', v_row.id,
          case when v_after = '{}'::jsonb then 'config_override_cleared' else 'config_override_set' end,
          jsonb_build_object('scope', p_scope, 'scope_id', p_scope_id, 'domain', p_domain,
                             'domain_key', v_key, 'patch', v_before),
          jsonb_build_object('scope', p_scope, 'scope_id', p_scope_id, 'domain', p_domain,
                             'domain_key', v_key, 'patch', v_after));
  return v_after;
end;
$$;
revoke all on function config_override_set(text, uuid, text, text, jsonb, text[]) from public, anon;
grant execute on function config_override_set(text, uuid, text, text, jsonb, text[]) to authenticated;

-- -----------------------------------------------------------------------------
-- _dispatch_lock: copia de 20261221100000_logistica_l0_arreglos.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public._dispatch_lock(p_id uuid)
 RETURNS dispatches
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_d dispatches;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if stock_my_role() is null or stock_my_role() = 'viewer' then -- OPS-27b
    raise exception 'forbidden' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  select * into v_d from dispatches
   where id = p_id and tenant_id = current_tenant_id() and deleted_at is null
   for update;
  if v_d.id is null then
    raise exception 'dispatch_not_found';
  end if;
  if stock_my_role() is null or stock_my_role() = 'viewer' then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_d.tenant_id, 'pedidos_despacho') then
    raise exception 'feature_not_in_plan: pedidos_despacho' using errcode = 'check_violation';
  end if;
  if not (coalesce(user_can_access_store(v_d.store_id), false)
          or coalesce(user_can_access_store(v_d.fulfillment_store_id), false)
          or coalesce(user_can_access_store(v_d.sale_store_id), false)) then
    raise exception 'store_forbidden' using errcode = '42501';
  end if;
  return v_d;
end;
$function$;
revoke all on function public._dispatch_lock(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- dispatch_cancel: copia de 20261221100000_logistica_l0_arreglos.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public.dispatch_cancel(p_id uuid, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_d      dispatches;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if stock_my_role() is null or stock_my_role() = 'viewer' then -- OPS-27b
    raise exception 'forbidden' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if coalesce(stock_my_role(), '') not in ('owner', 'manager') then -- OPS-27b
    raise exception 'cancel_requires_manager' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_reason is null or char_length(v_reason) < 3 then
    raise exception 'reason_required';
  end if;
  v_d := _dispatch_lock(p_id);
  if coalesce(stock_my_role(), '') not in ('owner', 'manager') then
    raise exception 'cancel_requires_manager' using errcode = '42501';
  end if;
  if v_d.status in ('entregado', 'despachado', 'cancelado') then
    raise exception 'invalid_transition: % -> cancelado', v_d.status;
  end if;
  perform _dispatch_close(p_id, v_reason, 'dispatch_cancelled');
end;
$function$;
revoke all on function public.dispatch_cancel(uuid, text) from public, anon;
grant execute on function public.dispatch_cancel(uuid, text) to authenticated;

-- -----------------------------------------------------------------------------
-- dispatch_create_for_sale: copia de 20261221100000_logistica_l0_arreglos.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public.dispatch_create_for_sale(p_sale_id uuid, p_delivery jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare
  v_tenant uuid;
  v_sale   record;
  v_type   text := coalesce(nullif(btrim(p_delivery ->> 'delivery_type'), ''), 'retiro');
  v_ful    uuid;
  v_cfg    jsonb;
  v_pickup text := nullif(btrim(coalesce(p_delivery ->> 'pickup_name', '')), '');
  v_cname  text;
  v_id     uuid;
  v_code   text;
  v_pick   jsonb := coalesce(p_delivery -> 'items', '[]'::jsonb);
  v_rows   jsonb;
  v_has    boolean;
  v_number int;
  v_part   int;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if stock_my_role() is null or stock_my_role() = 'viewer' then -- OPS-27b
    raise exception 'forbidden' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  select s.id, s.store_id, s.status, s.customer_id, s.number into v_sale
    from sales s where s.id = p_sale_id and s.tenant_id = current_tenant_id()
   for update;
  if v_sale.id is null then
    raise exception 'sale_not_found';
  end if;
  v_tenant := _order_assert(v_sale.store_id);
  if v_sale.status <> 'completed' then
    raise exception 'sale_not_completed';
  end if;
  if jsonb_typeof(v_pick) is distinct from 'array' then
    raise exception 'invalid_items';
  end if;
  -- Una entrega de H32 (sin renglones) cubre toda la venta.
  if exists (
    select 1 from dispatches d
     where d.sale_id = p_sale_id and d.status <> 'cancelado' and d.deleted_at is null
       and not exists (select 1 from dispatch_items di where di.dispatch_id = d.id)
  ) then
    raise exception 'sale_already_dispatched';
  end if;
  v_ful := _order_delivery_check(v_tenant, v_sale.store_id, v_type,
                                 nullif(p_delivery ->> 'fulfillment_store_id', '')::uuid,
                                 p_delivery ->> 'ship_address');
  if v_type = 'inmediato' then
    raise exception 'invalid_delivery_type';
  end if;
  v_cfg := pos_order_config(v_tenant);
  select c.name into v_cname from customers c where c.id = v_sale.customer_id;
  if v_type = 'retiro' then
    v_pickup := coalesce(v_pickup, v_cname);
    if v_pickup is null then
      raise exception 'pickup_name_required';
    end if;
  end if;

  -- Lo que falta entregar por producto: vendido, menos lo que está en entregas
  -- vigentes, menos lo devuelto que nunca se le dio.
  select exists (
    select 1 from sale_items si join products p on p.id = si.product_id
     where si.sale_id = p_sale_id and not coalesce(p.is_service, false)
  ) into v_has;
  with sold as (
    select si.product_id, si.variant_id, min(si.product_name) as name, min(si.sku) as sku,
           coalesce(min(si.unit_label), min(p.unit), 'un') as unit,
           sum(si.quantity) as qty, sum(coalesce(si.returned_qty, 0)) as returned
      from sale_items si
      join products p on p.id = si.product_id
     where si.sale_id = p_sale_id and not coalesce(p.is_service, false) and si.quantity > 0
     group by si.product_id, si.variant_id
  ),
  used as (
    select di.product_id, di.variant_id, sum(di.qty) as qty,
           sum(di.qty) filter (where d.status in ('entregado', 'despachado')) as given
      from dispatch_items di
      join dispatches d on d.id = di.dispatch_id
     where d.sale_id = p_sale_id and d.status <> 'cancelado' and d.deleted_at is null
     group by di.product_id, di.variant_id
  ),
  pend as (
    select s.product_id, s.variant_id, s.name, s.sku, s.unit,
           s.qty - coalesce(u.qty, 0) - greatest(s.returned - coalesce(u.given, 0), 0) as qty
      from sold s
      left join used u on u.product_id = s.product_id and u.variant_id is not distinct from s.variant_id
  ),
  pick as (
    select x.product_id, x.variant_id, sum(x.qty) as qty
      from jsonb_to_recordset(v_pick) as x(product_id uuid, variant_id uuid, qty numeric)
     group by 1, 2
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'product_id', pd.product_id, 'variant_id', pd.variant_id, 'name', pd.name,
           'variant_label', v.option1 || coalesce(' / ' || v.option2, ''), 'sku', coalesce(v.sku, pd.sku),
           'unit', pd.unit,
           'qty', case when jsonb_array_length(v_pick) = 0 then pd.qty else pk.qty end,
           'pending', pd.qty) order by pd.name), '[]'::jsonb)
    into v_rows
    from pend pd
    left join pick pk on pk.product_id = pd.product_id and pk.variant_id is not distinct from pd.variant_id
    left join product_variants v on v.id = pd.variant_id
   where pd.qty > 0.0005
     and (jsonb_array_length(v_pick) = 0 or coalesce(pk.qty, 0) > 0);

  if jsonb_array_length(v_pick) > 0 then
    if exists (select 1 from jsonb_to_recordset(v_pick) as x(qty numeric) where coalesce(x.qty, 0) <= 0) then
      raise exception 'invalid_qty';
    end if;
    -- Lo pedido tiene que estar pendiente y no pasarse.
    if exists (
      select 1
        from (select x.product_id, x.variant_id, sum(x.qty) as qty
                from jsonb_to_recordset(v_pick) as x(product_id uuid, variant_id uuid, qty numeric) group by 1, 2) pk
        left join jsonb_to_recordset(v_rows) as r(product_id uuid, variant_id uuid, pending numeric)
          on r.product_id = pk.product_id and r.variant_id is not distinct from pk.variant_id
       where pk.qty > coalesce(r.pending, 0) + 0.0005
    ) then
      raise exception 'delivery_qty_mismatch';
    end if;
  end if;

  if v_has and jsonb_array_length(v_rows) = 0 then
    raise exception 'nothing_pending';
  end if;
  -- Venta sin productos con stock (sólo renglones libres): como H32, una
  -- entrega sin renglones y una sola vez.
  if not v_has and exists (
    select 1 from dispatches d where d.sale_id = p_sale_id and d.status <> 'cancelado' and d.deleted_at is null
  ) then
    raise exception 'sale_already_dispatched';
  end if;

  perform pg_advisory_xact_lock(hashtext('dispatch_number:' || v_tenant::text));
  select coalesce(max(number), 0) + 1 into v_number from dispatches where tenant_id = v_tenant;
  select coalesce(max(part), 0) + 1 into v_part from dispatches where sale_id = p_sale_id;
  if v_part > 20 then
    raise exception 'too_many_deliveries';
  end if;
  update dispatches set parts_total = v_part where sale_id = p_sale_id and parts_total < v_part;

  insert into dispatches (
    tenant_id, number, sale_id, store_id, fulfillment_store_id, sale_store_id, delivery_type,
    customer_name, pickup_name, ship_address, notes, part, parts_total, created_by
  ) values (
    v_tenant, v_number, p_sale_id, v_sale.store_id, v_ful, v_sale.store_id, v_type,
    left(coalesce(v_cname, v_pickup), 120), left(v_pickup, 120),
    case when v_type = 'envio' then left(nullif(btrim(coalesce(p_delivery ->> 'ship_address', '')), ''), 300) end,
    left(nullif(btrim(coalesce(p_delivery ->> 'notes', '')), ''), 500), v_part, v_part, auth.uid()
  )
  returning id into v_id;

  insert into dispatch_items (
    tenant_id, dispatch_id, sale_id, store_id, fulfillment_store_id, sale_store_id, product_id, variant_id,
    product_name, variant_label, sku, unit, qty, source_store_id, source_warehouse_id, sort
  )
  select v_tenant, v_id, p_sale_id, v_sale.store_id, v_ful, v_sale.store_id, r.product_id, r.variant_id,
         r.name, r.variant_label, r.sku, coalesce(r.unit, 'un'), r.qty, v_sale.store_id, null,
         (row_number() over (order by r.name, r.variant_label))::int
    from jsonb_to_recordset(v_rows) as r(product_id uuid, variant_id uuid, name text, variant_label text,
                                         sku text, unit text, qty numeric);

  if v_type = 'retiro' and coalesce((v_cfg -> 'delivery_types' -> 'retiro' ->> 'pickup_code')::boolean, false) then
    v_code := otp_random_digits(6);
    update dispatches set pickup_code_hash = stock_reservation_code_hash(v_id, v_code) where id = v_id;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
  values (v_tenant, auth.uid(), 'dispatches', v_id, 'dispatch_created',
          jsonb_build_object('number', v_number, 'sale_id', p_sale_id, 'sale_number', v_sale.number,
                             'delivery_type', v_type, 'part', v_part, 'fulfillment_store_id', v_ful,
                             'items', (select coalesce(jsonb_agg(x - 'pending' - 'name' - 'sku' - 'unit' - 'variant_label'), '[]'::jsonb)
                                         from jsonb_array_elements(v_rows) x)),
          v_sale.store_id);

  return jsonb_build_object('id', v_id, 'number', v_number, 'part', v_part, 'pickup_code', v_code,
                            'items', jsonb_array_length(v_rows));
end;
$function$;
revoke all on function public.dispatch_create_for_sale(uuid, jsonb) from public, anon;
grant execute on function public.dispatch_create_for_sale(uuid, jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- dispatch_check_justify: copia de 20270103100000_logistica_l5_expedicion.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public.dispatch_check_justify(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_stage  text := p ->> 'stage';
  v_reason text := p ->> 'reason';
  v_note   text := left(nullif(btrim(coalesce(p ->> 'note', '')), ''), 300);
  v_d      dispatches;
  v_r      delivery_routes;
  v_it     dispatch_items;
  v_tenant uuid;
  v_store  uuid;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if stock_my_role() is null or stock_my_role() = 'viewer' then -- OPS-27b
    raise exception 'forbidden' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_stage is null or v_stage not in ('armado', 'carga', 'entrega') then
    raise exception 'invalid_stage';
  end if;
  if v_reason is null or v_reason not in ('faltante', 'danado', 'vencido', 'error_despacho', 'sobrante', 'sin_codigo', 'otro') then
    raise exception 'reason_required';
  end if;
  if v_reason = 'otro' and char_length(coalesce(v_note, '')) < 3 then
    raise exception 'note_required';
  end if;
  if nullif(p ->> 'route_id', '') is not null then
    v_r := _route_lock(_uuid_or_null(p ->> 'route_id'), 'driver');
    v_tenant := v_r.tenant_id;
    v_store := v_r.store_id;
    select di.* into v_it from dispatch_items di
     where di.id = _uuid_or_null(p ->> 'item_id')
       and di.dispatch_id in (select dispatch_id from route_stop_dispatches where route_id = v_r.id and outcome = 'pendiente');
  else
    v_d := _dispatch_lock(_uuid_or_null(p ->> 'dispatch_id'));
    v_tenant := _exp_prepare_assert(v_d.tenant_id);
    v_store := v_d.store_id;
    select di.* into v_it from dispatch_items di where di.id = _uuid_or_null(p ->> 'item_id') and di.dispatch_id = v_d.id;
  end if;
  if v_it.id is null then
    raise exception 'item_not_in_dispatch';
  end if;
  insert into dispatch_item_checks (tenant_id, dispatch_id, dispatch_item_id, store_id, fulfillment_store_id, stage,
                                    route_id, qty_expected, qty_scanned, difference_reason, difference_note, checked_by)
  select v_tenant, v_it.dispatch_id, v_it.id, d.store_id, d.fulfillment_store_id, v_stage, v_r.id, v_it.qty, 0,
         v_reason, v_note, auth.uid()
    from dispatches d where d.id = v_it.dispatch_id
  on conflict (dispatch_item_id, stage) do update
    set difference_reason = excluded.difference_reason, difference_note = excluded.difference_note,
        qty_expected = excluded.qty_expected, checked_by = excluded.checked_by;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, reason, store_id)
  values (v_tenant, auth.uid(), 'dispatches', v_it.dispatch_id, 'dispatch_check_justified',
          jsonb_build_object('stage', v_stage, 'item_id', v_it.id, 'reason', v_reason,
                             'scanned', (select qty_scanned from dispatch_item_checks where dispatch_item_id = v_it.id and stage = v_stage),
                             'expected', v_it.qty),
          v_note, v_store);
  if v_stage = 'carga' and v_r.id is not null and _exp_route_load_complete(v_r.id) then
    update delivery_routes set load_checked_by = auth.uid(), load_checked_at = now() where id = v_r.id;
  end if;
  return jsonb_build_object('ok', true, 'item_id', v_it.id);
end;
$$;
revoke all on function public.dispatch_check_justify(jsonb) from public, anon;
grant execute on function public.dispatch_check_justify(jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- dispatch_check_reset: copia de 20270103100000_logistica_l5_expedicion.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public.dispatch_check_reset(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_stage  text := p ->> 'stage';
  v_d      dispatches;
  v_r      delivery_routes;
  v_tenant uuid;
  v_store  uuid;
  v_ids    uuid[];
  v_n      int;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if stock_my_role() is null or stock_my_role() = 'viewer' then -- OPS-27b
    raise exception 'forbidden' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_stage is null or v_stage not in ('armado', 'carga', 'entrega') then
    raise exception 'invalid_stage';
  end if;
  if nullif(p ->> 'route_id', '') is not null then
    v_r := _route_lock(_uuid_or_null(p ->> 'route_id'), 'driver');
    if v_stage = 'carga' and v_r.status not in ('borrador', 'planificada', 'cargando') then
      raise exception 'route_already_left';
    end if;
    v_tenant := v_r.tenant_id;
    v_store := v_r.store_id;
    select coalesce(array_agg(dispatch_id), '{}') into v_ids
      from route_stop_dispatches where route_id = v_r.id and outcome = 'pendiente';
  else
    v_d := _dispatch_lock(_uuid_or_null(p ->> 'dispatch_id'));
    v_tenant := _exp_prepare_assert(v_d.tenant_id);
    v_store := v_d.store_id;
    if v_d.status in ('entregado', 'cancelado') then
      raise exception 'invalid_transition: % -> control', v_d.status;
    end if;
    v_ids := array[v_d.id];
  end if;
  update dispatch_item_checks
     set qty_scanned = 0, scanned_codes = '{}', manual = false, difference_reason = null, difference_note = null,
         checked_by = auth.uid()
   where dispatch_id = any (v_ids) and stage = v_stage;
  get diagnostics v_n = row_count;
  if v_stage = 'carga' and v_r.id is not null then
    update delivery_routes set load_checked_by = null, load_checked_at = null where id = v_r.id;
  end if;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
  values (v_tenant, auth.uid(), case when v_r.id is not null then 'delivery_routes' else 'dispatches' end,
          coalesce(v_r.id, v_d.id), 'dispatch_check_reset', jsonb_build_object('stage', v_stage, 'rows', v_n), v_store);
  return jsonb_build_object('ok', true, 'rows', v_n);
end;
$$;
revoke all on function public.dispatch_check_reset(jsonb) from public, anon;
grant execute on function public.dispatch_check_reset(jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- dispatch_scan: copia de 20270103100000_logistica_l5_expedicion.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public.dispatch_scan(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id      uuid := _uuid_or_null(p ->> 'id');
  v_stage   text := p ->> 'stage';
  v_code    text := nullif(upper(btrim(coalesce(p ->> 'code', ''))), '');
  v_item_id uuid := _uuid_or_null(p ->> 'item_id');
  v_qty     numeric;
  v_d       dispatches;
  v_r       delivery_routes;
  v_tenant  uuid;
  v_store   uuid;
  v_scope   uuid[];
  v_old     dispatch_scan_log;
  v_it      dispatch_items;
  v_check   dispatch_item_checks;
  v_result  text;
  v_other   dispatches;
  v_prod    uuid;
  v_var     uuid;
  v_done    boolean;
  v_total   int;
  v_ok      int;
  v_name    text;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if stock_my_role() is null or stock_my_role() = 'viewer' then -- OPS-27b
    raise exception 'forbidden' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if jsonb_typeof(p) is distinct from 'object' or v_id is null then
    raise exception 'invalid_scan';
  end if;
  if v_stage is null or v_stage not in ('armado', 'carga', 'entrega') then
    raise exception 'invalid_stage';
  end if;
  begin
    v_qty := coalesce(nullif(p ->> 'qty', '')::numeric, 1);
  exception when others then
    raise exception 'invalid_qty';
  end;
  if v_qty <= 0 or v_qty > 9999 then
    raise exception 'invalid_qty';
  end if;
  if v_code is null and v_item_id is null then
    raise exception 'code_required';
  end if;
  if char_length(coalesce(v_code, '')) > 80 then
    raise exception 'invalid_code';
  end if;

  if nullif(p ->> 'route_id', '') is not null then
    -- Carga del camión o entrega en la calle: la hoja entera.
    v_r := _route_lock(_uuid_or_null(p ->> 'route_id'), 'driver');
    v_tenant := v_r.tenant_id;
    v_store := v_r.store_id;
    if v_stage = 'armado' then
      raise exception 'invalid_stage';
    end if;
    if v_stage = 'carga' and v_r.status not in ('borrador', 'planificada', 'cargando') then
      raise exception 'route_already_left';
    end if;
    if v_stage = 'entrega' and v_r.status <> 'en_curso' then
      raise exception 'route_not_started';
    end if;
    select coalesce(array_agg(x.dispatch_id), '{}') into v_scope
      from route_stop_dispatches x where x.route_id = v_r.id and x.outcome = 'pendiente';
  else
    v_d := _dispatch_lock(_uuid_or_null(p ->> 'dispatch_id'));
    v_tenant := _exp_prepare_assert(v_d.tenant_id);
    v_store := v_d.store_id;
    if v_stage = 'armado' and v_d.status not in ('pendiente', 'armando', 'listo') then
      raise exception 'invalid_transition: % -> armado', v_d.status;
    end if;
    if v_stage = 'carga' and v_d.status not in ('pendiente', 'armando', 'listo') then
      raise exception 'invalid_transition: % -> carga', v_d.status;
    end if;
    if v_stage = 'entrega' and v_d.status not in ('listo', 'despachado') then
      raise exception 'invalid_transition: % -> entrega', v_d.status;
    end if;
    v_scope := array[v_d.id];
  end if;

  -- Idempotencia: la misma lectura ya se guardó.
  select * into v_old from dispatch_scan_log where id = v_id;
  if v_old.id is not null then
    if v_old.tenant_id <> v_tenant then
      raise exception 'invalid_scan';
    end if;
    return jsonb_build_object('ok', v_old.result in ('ok', 'manual'), 'duplicate', true, 'result', v_old.result,
                              'item_id', v_old.dispatch_item_id);
  end if;

  if _exp_scan_mode(v_tenant, v_stage) = 'no' then
    raise exception 'scan_disabled';
  end if;

  if v_item_id is not null and v_code is null then
    -- Confirmar a mano: sólo un producto que no tiene ningún código.
    select di.* into v_it from dispatch_items di where di.id = v_item_id and di.dispatch_id = any (v_scope) and di.qty > 0;
    if v_it.id is null then
      raise exception 'item_not_in_dispatch';
    end if;
    if cardinality(_exp_item_codes(v_it.product_id, v_it.variant_id)) > 0 then
      raise exception 'item_has_code';
    end if;
    v_result := 'manual';
  else
    -- El primer renglón del alcance con ese código que todavía no está completo.
    select di.* into v_it
      from dispatch_items di
      join _exp_code_products(v_tenant, v_code) m
        on m.product_id = di.product_id and (m.variant_id is null or m.variant_id = di.variant_id)
      left join dispatch_item_checks c on c.dispatch_item_id = di.id and c.stage = v_stage
     where di.dispatch_id = any (v_scope) and di.qty > 0
     order by (coalesce(c.qty_scanned, 0) + 0.0005 < di.qty) desc, (m.variant_id is not null) desc, di.sort, di.id
     limit 1;
    if v_it.id is not null then
      select * into v_check from dispatch_item_checks where dispatch_item_id = v_it.id and stage = v_stage;
      v_result := case when coalesce(v_check.qty_scanned, 0) + 0.0005 >= v_it.qty then 'excedente' else 'ok' end;
    else
      select m.product_id, m.variant_id into v_prod, v_var from _exp_code_products(v_tenant, v_code) m limit 1;
      if v_prod is null then
        v_result := 'desconocido';
      else
        -- ¿Es de otra entrega abierta? (el cruce que se quiere evitar)
        select x.* into v_other
          from dispatches x
          join dispatch_items di on di.dispatch_id = x.id and di.qty > 0
          join _exp_code_products(v_tenant, v_code) m
            on m.product_id = di.product_id and (m.variant_id is null or m.variant_id = di.variant_id)
         where x.tenant_id = v_tenant and x.deleted_at is null and not (x.id = any (v_scope))
           and x.status in ('pendiente', 'armando', 'listo', 'en_transito', 'despachado')
         order by x.created_at
         limit 1;
        v_result := case when v_other.id is not null then 'cruce' else 'ajeno' end;
      end if;
    end if;
  end if;

  if v_result in ('ok', 'manual') then
    insert into dispatch_item_checks (tenant_id, dispatch_id, dispatch_item_id, store_id, fulfillment_store_id, stage,
                                      route_id, qty_expected, qty_scanned, scanned_codes, manual, checked_by)
    select v_tenant, v_it.dispatch_id, v_it.id, d.store_id, d.fulfillment_store_id, v_stage, v_r.id, v_it.qty,
           least(v_qty, v_it.qty), case when v_code is not null then array[v_code] else '{}' end,
           v_result = 'manual', auth.uid()
      from dispatches d where d.id = v_it.dispatch_id
    on conflict (dispatch_item_id, stage) do update
      set qty_scanned = least(dispatch_item_checks.qty_scanned + v_qty, excluded.qty_expected),
          qty_expected = excluded.qty_expected,
          scanned_codes = case when v_code is null or cardinality(dispatch_item_checks.scanned_codes) >= 200
                                    or v_code = any (dispatch_item_checks.scanned_codes)
                               then dispatch_item_checks.scanned_codes
                               else dispatch_item_checks.scanned_codes || v_code end,
          manual = dispatch_item_checks.manual or excluded.manual,
          route_id = coalesce(excluded.route_id, dispatch_item_checks.route_id),
          checked_by = excluded.checked_by
    returning * into v_check;
  elsif v_result in ('ajeno', 'cruce') then
    update dispatches set scan_alerts = scan_alerts + 1 where id = any (v_scope);
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
    values (v_tenant, auth.uid(), case when v_r.id is not null then 'delivery_routes' else 'dispatches' end,
            coalesce(v_r.id, v_d.id), 'dispatch_scan_mismatch',
            jsonb_build_object('stage', v_stage, 'code', v_code, 'result', v_result, 'product_id', v_prod,
                               'variant_id', v_var, 'other_dispatch_id', v_other.id, 'other_number', v_other.number),
            v_store);
  end if;

  insert into dispatch_scan_log (id, tenant_id, store_id, dispatch_id, route_id, stage, code, qty, result,
                                 dispatch_item_id, product_id, variant_id, other_dispatch_id, actor_user_id, device_id)
  values (v_id, v_tenant, v_store, case when v_r.id is null then v_d.id else v_it.dispatch_id end, v_r.id, v_stage,
          v_code, v_qty, v_result, v_it.id, coalesce(v_it.product_id, v_prod), coalesce(v_it.variant_id, v_var),
          v_other.id, auth.uid(), left(nullif(p ->> 'device_id', ''), 80));

  -- Avance del control en el alcance.
  select count(*), count(*) filter (where c.qty_scanned + 0.0005 >= di.qty or c.difference_reason is not null)
    into v_total, v_ok
    from dispatch_items di
    left join dispatch_item_checks c on c.dispatch_item_id = di.id and c.stage = v_stage
   where di.dispatch_id = any (v_scope) and di.qty > 0;
  v_done := v_total > 0 and v_ok = v_total;
  if v_done and v_stage = 'carga' and v_r.id is not null then
    update delivery_routes set load_checked_by = auth.uid(), load_checked_at = now() where id = v_r.id;
  end if;
  v_name := case when v_it.id is not null
                 then concat_ws(' · ', v_it.product_name, nullif(v_it.variant_label, '')) end;
  return jsonb_build_object(
    'ok', v_result in ('ok', 'manual'), 'duplicate', false, 'result', v_result,
    'item_id', v_it.id, 'dispatch_id', v_it.dispatch_id, 'product_name', v_name,
    'scanned', v_check.qty_scanned, 'expected', v_it.qty,
    'other_dispatch_number', v_other.number, 'progress', jsonb_build_object('done', v_ok, 'total', v_total),
    'complete', v_done);
end;
$$;
revoke all on function public.dispatch_scan(jsonb) from public, anon;
grant execute on function public.dispatch_scan(jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- route_remove_stop: copia de 20261230100000_logistica_l2_flota.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public.route_remove_stop(p_stop uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_stop route_stops;
  v_r    delivery_routes;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if stock_my_role() is null or stock_my_role() = 'viewer' then -- OPS-27b
    raise exception 'forbidden' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  select * into v_stop from route_stops where id = p_stop and tenant_id = current_tenant_id() and deleted_at is null;
  if v_stop.id is null then
    raise exception 'stop_not_found';
  end if;
  v_r := _route_lock(v_stop.route_id, 'manage');
  if v_r.status not in ('borrador', 'planificada', 'cargando') then
    raise exception 'route_not_editable';
  end if;
  update dispatches set route_id = null, route_stop_id = null
   where id in (select dispatch_id from route_stop_dispatches where stop_id = p_stop and outcome = 'pendiente');
  update route_stop_dispatches set outcome = 'quitado', closed_at = now() where stop_id = p_stop and outcome = 'pendiente';
  update route_stops set deleted_at = now() where id = p_stop;
  -- Renumera las que quedan.
  update route_stops s set seq = x.n
    from (select id, row_number() over (order by seq, created_at) as n
            from route_stops where route_id = v_r.id and deleted_at is null) x
   where s.id = x.id and s.seq is distinct from x.n;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, store_id)
  values (v_r.tenant_id, auth.uid(), 'delivery_routes', v_r.id, 'route_stop_removed',
          jsonb_build_object('stop_id', p_stop, 'address', v_stop.address_text), v_r.store_id);
end;
$$;
revoke all on function public.route_remove_stop(uuid) from public, anon;
grant execute on function public.route_remove_stop(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- cash_drawer_open: copia de 20261026100100_balanza_cajon.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function cash_drawer_open(
  p_register_id uuid,
  p_kind        text,
  p_reason      text default null,
  p_sale_id     uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v_uid     uuid := auth.uid();
  v_store   uuid;
  v_shift   uuid;
  v_hw      register_hardware%rowtype;
  v_eff     jsonb;
  v_on_cash boolean;
  v_policy  text;
  v_denied  text;
  v_sup     uuid;
  v_id      uuid;
  v_reason  text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_tenant is null or v_uid is null then raise exception 'no_tenant'; end if;
  if p_kind is null or p_kind not in ('sale', 'no_sale', 'test') then raise exception 'invalid_kind'; end if;
  if not tenant_has_feature_for(v_tenant, 'cajon_dinero') then
    raise exception 'feature_not_in_plan: cajon_dinero' using errcode = '42501';
  end if;
  select store_id into v_store from cash_registers
   where id = p_register_id and tenant_id = v_tenant and deleted_at is null;
  if v_store is null then raise exception 'register_not_found'; end if;
  if not user_can_access_store(v_store) then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_reason is not null and char_length(v_reason) > 200 then raise exception 'reason_too_long'; end if;
  if p_kind = 'no_sale' and (v_reason is null or char_length(v_reason) < 3) then
    raise exception 'reason_required';
  end if;

  select * into v_hw from register_hardware where cash_register_id = p_register_id and tenant_id = v_tenant;
  v_eff := coalesce(_effective_config(v_tenant, 'pos_settings', '', v_store, p_register_id) -> 'value', '{}'::jsonb);
  v_on_cash := coalesce((v_eff ->> 'drawer_open_on_cash')::boolean, true);
  v_policy := coalesce(v_eff ->> 'drawer_no_sale', 'pin');
  select id into v_shift from cash_shifts
   where tenant_id = v_tenant and cash_register_id = p_register_id and status = 'open'
   order by opened_at desc limit 1;

  if v_hw.cash_register_id is not null and coalesce((v_hw.drawer ->> 'has_drawer')::boolean, true) = false then
    v_denied := 'no_drawer';
  elsif p_kind = 'test' then
    if not is_tenant_manager() then v_denied := 'forbidden'; end if;
  elsif v_shift is null then
    v_denied := 'no_shift';
  elsif not shift_owner_ok(v_shift, 'sell') then
    v_denied := 'shift_not_owned';
  elsif p_kind = 'sale' then
    if not v_on_cash then
      v_denied := 'policy_off';
    elsif p_sale_id is null or not exists (
            select 1 from sales s
             where s.id = p_sale_id and s.tenant_id = v_tenant and s.cash_shift_id = v_shift
               and s.created_at > now() - interval '15 minutes'
               and exists (select 1 from payments p where p.sale_id = s.id and p.method = 'cash')) then
      v_denied := 'sale_not_cash';
    elsif exists (select 1 from cash_drawer_events e where e.sale_id = p_sale_id and e.allowed) then
      v_denied := 'already_opened';
    end if;
  else
    if v_policy = 'deny' then
      v_denied := 'policy_deny';
    elsif v_policy = 'pin' then
      -- Supervisor por rol: su sesión alcanza. Si no, el token del header.
      v_sup := require_supervisor('abrir_cajon', null, p_register_id);
    end if;
  end if;

  insert into cash_drawer_events
    (tenant_id, store_id, cash_register_id, cash_shift_id, user_id, kind, reason, allowed, denied_reason,
     supervisor_id, sale_id)
  values
    (v_tenant, v_store, p_register_id, v_shift, v_uid, p_kind, v_reason, v_denied is null, v_denied,
     v_sup, case when p_kind = 'sale' and v_denied is null then p_sale_id else null end)
  returning id into v_id;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, reason, after_data, store_id)
  values (v_tenant, v_uid, 'cash_registers', p_register_id,
          case when v_denied is null then 'cash_drawer_opened' else 'cash_drawer_denied' end,
          v_reason,
          jsonb_build_object('kind', p_kind, 'cash_shift_id', v_shift, 'sale_id', p_sale_id,
                             'supervisor_id', v_sup, 'denied_reason', v_denied, 'event_id', v_id,
                             'policy', case when p_kind = 'sale' then v_on_cash::text else v_policy end),
          v_store);

  return jsonb_build_object(
    'allowed', v_denied is null,
    'denied_reason', v_denied,
    'event_id', v_id,
    'supervisor_id', v_sup,
    'cash_shift_id', v_shift,
    'kind', p_kind);
end;
$$;
revoke all on function cash_drawer_open(uuid, text, text, uuid) from public, anon;
grant execute on function cash_drawer_open(uuid, text, text, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- cash_shift_save_count: copia de 20270110100000_h159_caja_pro.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public.cash_shift_save_count(p_shift_id uuid, p_count jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_shift  cash_shifts%rowtype;
  v_bills  jsonb := '{}'::jsonb;
  v_meth   jsonb := '{}'::jsonb;
  v_cash   numeric := 0;
  v_coins  numeric := round(coalesce((p_count ->> 'coins')::numeric, 0), 2);
  v_key    text;
  v_val    jsonb;
  v_n      numeric;
  v_out    jsonb;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if p_count is null or jsonb_typeof(p_count) <> 'object' then raise exception 'invalid_count'; end if;
  select * into v_shift from cash_shifts
   where id = p_shift_id and tenant_id = v_tenant and status = 'open' for update;
  if v_shift.id is null then raise exception 'shift_not_open'; end if;
  if v_shift.opened_by is distinct from auth.uid() and not has_capability_at('cash.close', v_shift.store_id)
     and not is_tenant_manager() then
    raise exception 'shift_not_owned';
  end if;
  if v_coins < 0 or v_coins > 100000000 then raise exception 'invalid_count'; end if;

  for v_key, v_val in select * from jsonb_each(coalesce(p_count -> 'bills', '{}'::jsonb)) loop
    if v_key !~ '^[0-9]{1,6}$' or v_key::int not in (20000, 10000, 2000, 1000, 500, 200, 100, 50, 20, 10, 5, 2, 1) then
      raise exception 'invalid_denomination: %', v_key;
    end if;
    v_n := (v_val #>> '{}')::numeric;
    if v_n is null or v_n < 0 or v_n <> trunc(v_n) or v_n > 1000000 then raise exception 'invalid_count'; end if;
    if v_n > 0 then
      v_bills := v_bills || jsonb_build_object(v_key, v_n);
      v_cash := v_cash + v_key::int * v_n;
    end if;
  end loop;

  for v_key, v_val in select * from jsonb_each(coalesce(p_count -> 'methods', '{}'::jsonb)) loop
    if v_key !~ '^[a-z_]{2,30}$' or v_key in ('cash', 'account', 'store_credit') then
      raise exception 'invalid_method: %', v_key;
    end if;
    v_n := round((v_val #>> '{}')::numeric, 2);
    if v_n is null or v_n < 0 or v_n > 100000000000 then raise exception 'invalid_count'; end if;
    v_meth := v_meth || jsonb_build_object(v_key, v_n);
  end loop;

  v_out := jsonb_build_object(
    'bills', v_bills,
    'coins', v_coins,
    'cash', round(v_cash + v_coins, 2),
    'by_bills', v_bills <> '{}'::jsonb or v_coins > 0,
    'methods', v_meth,
    'counted_at', now(),
    'counted_by', auth.uid());
  update cash_shifts set close_count = v_out where id = v_shift.id;
  return v_out;
end;
$$;
revoke all on function public.cash_shift_save_count(uuid, jsonb) from public, anon;
grant execute on function public.cash_shift_save_count(uuid, jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- log_cart_removal: copia de 20270110100000_h159_caja_pro.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public.log_cart_removal(
  p_kind text,
  p_items jsonb,
  p_amount numeric,
  p_register_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_sup    uuid;
  v_id     uuid;
  v_amount numeric := round(greatest(coalesce(p_amount, 0), 0), 2);
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if p_kind not in ('line', 'clear') then raise exception 'invalid_kind'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 200 then
    raise exception 'invalid_items';
  end if;
  if not exists (select 1 from tenant_users where tenant_id = v_tenant and user_id = auth.uid() and status = 'active') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if v_amount > 0 and pin_action_required(v_tenant, 'cart_remove', v_amount) then
    v_sup := require_supervisor('cart_remove', v_amount, null);
  end if;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'pos_cart', p_register_id,
          case p_kind when 'line' then 'pos_cart_line_removed' else 'pos_cart_cleared' end,
          jsonb_build_object('amount', v_amount,
                             'items', (select coalesce(jsonb_agg(jsonb_build_object(
                                         'name', left(coalesce(i ->> 'name', ''), 120),
                                         'quantity', (i ->> 'quantity')::numeric,
                                         'amount', (i ->> 'amount')::numeric)), '[]'::jsonb)
                                         from (select i from jsonb_array_elements(p_items) i limit 200) x),
                             'cash_register_id', p_register_id,
                             'supervisor', v_sup))
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.log_cart_removal(text, jsonb, numeric, uuid) from public, anon;
grant execute on function public.log_cart_removal(text, jsonb, numeric, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- customer_note_add: copia de 20261030100200_cliente_360.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function customer_note_add(p_customer uuid, p_body text, p_pinned boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := _c360_assert(p_customer);
  v_body   text := btrim(coalesce(p_body, ''));
  v_row    customer_notes%rowtype;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if char_length(v_body) < 1 then raise exception 'note_empty'; end if;
  if char_length(v_body) > 2000 then raise exception 'note_too_long'; end if;
  insert into customer_notes (tenant_id, customer_id, body, pinned, created_by)
  values (v_tenant, p_customer, v_body, coalesce(p_pinned, false), auth.uid())
  returning * into v_row;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'customers', p_customer, 'customer_note_added',
          jsonb_build_object('note_id', v_row.id, 'pinned', v_row.pinned, 'length', char_length(v_body)));
  return to_jsonb(v_row);
end;
$$;
revoke all on function customer_note_add(uuid, text, boolean) from public, anon;
grant execute on function customer_note_add(uuid, text, boolean) to authenticated;

-- -----------------------------------------------------------------------------
-- customer_attachment_add: copia de 20270108100000_cliente_360_completo.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function public.customer_attachment_add(
  p_customer uuid, p_path text, p_file_name text, p_mime_type text, p_size_bytes bigint, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := _c360_assert(p_customer);
  v_path   text := btrim(coalesce(p_path, ''));
  v_name   text := left(btrim(coalesce(p_file_name, '')), 200);
  v_note   text := nullif(left(btrim(coalesce(p_note, '')), 300), '');
  v_meta   jsonb;
  v_row    customer_attachments%rowtype;
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if is_driver_member() then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_path not like v_tenant::text || '/' || p_customer::text || '/%' or position('..' in v_path) > 0 then
    raise exception 'attachment_bad_path';
  end if;
  if char_length(v_name) < 1 then raise exception 'attachment_name_required'; end if;
  select o.metadata into v_meta from storage.objects o where o.bucket_id = 'customer-files' and o.name = v_path;
  if not found then raise exception 'attachment_not_uploaded'; end if;
  if (select count(*) from customer_attachments a
       where a.tenant_id = v_tenant and a.customer_id = p_customer and a.deleted_at is null) >= 100 then
    raise exception 'attachment_limit';
  end if;
  insert into customer_attachments (tenant_id, customer_id, storage_path, file_name, mime_type, size_bytes, note, created_by)
  values (v_tenant, p_customer, v_path, v_name,
          coalesce(nullif(v_meta ->> 'mimetype', ''), p_mime_type),
          coalesce(nullif(v_meta ->> 'size', '')::bigint, p_size_bytes),
          v_note, auth.uid())
  returning * into v_row;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'customers', p_customer, 'customer_attachment_added',
          jsonb_build_object('attachment_id', v_row.id, 'file_name', v_row.file_name, 'size_bytes', v_row.size_bytes));
  return to_jsonb(v_row);
end;
$$;
revoke all on function public.customer_attachment_add(uuid, text, text, text, bigint, text) from public, anon;
grant execute on function public.customer_attachment_add(uuid, text, text, text, bigint, text) to authenticated;

-- -----------------------------------------------------------------------------
-- stock_adjustment_decide_many: copia de 20261204100300_ajustes_stock_aprobacion.sql + guard OPS-27b.
-- -----------------------------------------------------------------------------
create or replace function stock_adjustment_decide_many(p_ids uuid[], p_approve boolean, p_notes text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id   uuid;
  v_ok   integer := 0;
  v_errs jsonb := '[]'::jsonb;
begin
  -- OPS-27b: el permiso de aprobar se valida antes de recorrer los ajustes (ADR-267).
  if not _stock_can_approve(current_tenant_id(), (select p.approver from stock_adjustment_policy p where p.tenant_id = current_tenant_id())) then -- OPS-27b
    raise exception 'forbidden_approver' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if p_ids is null or cardinality(p_ids) = 0 or cardinality(p_ids) > 300 then
    raise exception 'invalid_ids';
  end if;
  foreach v_id in array p_ids loop
    begin
      perform stock_adjustment_decide(v_id, p_approve, p_notes);
      v_ok := v_ok + 1;
    exception when others then
      v_errs := v_errs || jsonb_build_array(jsonb_build_object('id', v_id, 'message', sqlerrm));
    end;
  end loop;
  return jsonb_build_object('ok', v_ok, 'errors', v_errs);
end;
$$;
revoke all on function stock_adjustment_decide_many(uuid[], boolean, text) from public, anon;
grant execute on function stock_adjustment_decide_many(uuid[], boolean, text) to authenticated;
