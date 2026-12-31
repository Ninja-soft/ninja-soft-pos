-- =============================================================================
-- PAY-24 · Cupón Rapipago / Pago Fácil por la deuda de cuenta corriente (ADR-303)
-- =============================================================================
-- Reutiliza el camino de PAY-23 (ADR-297): el cupón es un mp_payment_intents
-- con purpose = 'account_collection', customer_id y created_by, pero con
-- provider_key = 'mp_cupon' (Orders API, Edge mp_cupon). Cuando la order se
-- verifica (mp_orders_webhook / mp_cupon status re-leen GET /v1/orders/{id}:
-- processed + monto exacto + external_reference = intent) el intent pasa a
-- 'approved' y el MISMO trigger mpi_account_link_collect registra el cobro con
-- _account_link_collect: un recibo por pago de MP (clave 'mp_link:<pago>'),
-- imputación FIFO, sin caja del turno, auditado.
--
-- Esta migración sólo:
--   * recrea el guard del intent (definición viva de PAY-25, 20270212160000)
--     para aceptar provider_key 'mp_cupon' en un intent de cuenta corriente y
--     exigir además la feature 'cupones_efectivo' (gating server-side);
--   * recrea _account_link_collect (definición de PAY-23) para volver a
--     exigir 'cupones_efectivo' al imputar un cupón, con la nota del recibo
--     "Cupón Rapipago / Pago Fácil" y el proveedor en la auditoría.
-- Sin tablas, columnas, FKs ni funciones nuevas (grants sin cambios). No toca
-- create_sale: un intent de cuenta corriente sigue sin poder pagar una venta.
-- Vencimiento: el de la Orders API para ticket (P3D, el mismo del cupón de
-- venta); el barrido de 72 h lo vence localmente y una aprobación tardía
-- verificada igual imputa una sola vez.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Guard del intent: cuenta corriente por link o por cupón.
-- -----------------------------------------------------------------------------
create or replace function trg_mpi_account_link_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    if new.purpose = 'account_collection' then
      -- PAY-24: link de Checkout Pro (mercadopago) o cupón Rapipago / Pago
      -- Fácil (mp_cupon). Cualquier otro proveedor, no.
      if new.provider_key not in ('mercadopago', 'mp_cupon') then
        raise exception 'account_link_provider_not_supported' using errcode = 'check_violation';
      end if;
      if new.customer_id is null or not exists (
           select 1 from customers c
            where c.id = new.customer_id and c.tenant_id = new.tenant_id and c.deleted_at is null) then
        raise exception 'customer_not_found' using errcode = 'check_violation';
      end if;
      if not tenant_has_feature_for(new.tenant_id, 'cuenta_corriente') then
        raise exception 'feature_not_in_plan: cuenta_corriente' using errcode = 'check_violation';
      end if;
      if not tenant_has_feature_for(new.tenant_id, 'mercado_pago') then
        raise exception 'feature_not_in_plan: mercado_pago' using errcode = 'check_violation';
      end if;
      if new.provider_key = 'mp_cupon' and not tenant_has_feature_for(new.tenant_id, 'cupones_efectivo') then
        raise exception 'feature_not_in_plan: cupones_efectivo' using errcode = 'check_violation';
      end if;
      if new.sale_id is not null then
        raise exception 'qr_already_charged' using errcode = 'check_violation';
      end if;
      new.account_movement_id := null;
      new.account_error := null;
    elsif new.purpose in ('payment_link', 'extra_payment') then
      -- PAY-25: sólo los crea el servidor con un pago de MP ya verificado.
      if new.provider_key <> 'mercadopago' then
        raise exception 'account_link_provider_not_supported' using errcode = 'check_violation';
      end if;
      if new.sale_id is not null then
        raise exception 'qr_already_charged' using errcode = 'check_violation';
      end if;
      if nullif(btrim(coalesce(new.mp_payment_id, '')), '') is null then
        raise exception 'missing_payment_id' using errcode = 'check_violation';
      end if;
      if new.purpose = 'payment_link' and (new.link_id is null or not exists (
           select 1 from payment_links l where l.id = new.link_id and l.tenant_id = new.tenant_id)) then
        raise exception 'payment_link_not_found' using errcode = 'check_violation';
      end if;
      if new.purpose = 'extra_payment' and (new.parent_intent_id is null or not exists (
           select 1 from mp_payment_intents p where p.id = new.parent_intent_id and p.tenant_id = new.tenant_id)) then
        raise exception 'intent_not_found' using errcode = 'check_violation';
      end if;
    end if;
    return new;
  end if;

  -- UPDATE: el propósito, el cliente, el link y el intent padre no cambian
  -- (sólo el "on delete set null" de la FK puede vaciarlos).
  if new.purpose is distinct from old.purpose
     or (new.customer_id is not null and new.customer_id is distinct from old.customer_id)
     or (new.link_id is not null and new.link_id is distinct from old.link_id)
     or (new.parent_intent_id is not null and new.parent_intent_id is distinct from old.parent_intent_id) then
    raise exception 'account_link_immutable' using errcode = 'check_violation';
  end if;
  -- Un link de cuenta corriente, un pago de link reutilizable o un pago extra
  -- nunca pagan una venta (create_sale fija sale_id al consumir el intent: así
  -- la venta falla entera).
  if new.purpose <> 'sale' and new.sale_id is not null and old.sale_id is null then
    raise exception 'qr_already_charged' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function trg_mpi_account_link_guard() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- B) Registro del cobro: gating del cupón y nota del recibo.
-- -----------------------------------------------------------------------------
create or replace function _account_link_collect(p_intent uuid, p_actor uuid default null, p_source text default 'webhook')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_i           mp_payment_intents%rowtype;
  v_actor       uuid;
  v_key         text;
  v_mov         uuid;
  v_res         jsonb;
  v_msg         text;
  v_prev_claims text;
  v_prev_claim  text;
  v_prev_sub    text;
  v_prev_rs     text;
begin
  select * into v_i from mp_payment_intents where id = p_intent for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'intent_not_found');
  end if;
  if v_i.purpose <> 'account_collection' then
    return jsonb_build_object('ok', false, 'error', 'not_account_link');
  end if;
  if v_i.account_movement_id is not null then
    return jsonb_build_object('ok', true, 'duplicate', true, 'movement_id', v_i.account_movement_id);
  end if;
  if v_i.status <> 'approved' then
    return jsonb_build_object('ok', false, 'error', 'not_approved');
  end if;

  if nullif(btrim(coalesce(v_i.mp_payment_id, '')), '') is null then
    v_msg := 'missing_payment_id';
  elsif v_i.customer_id is null then
    v_msg := 'customer_not_found';
  elsif not tenant_has_feature_for(v_i.tenant_id, 'cuenta_corriente') then
    v_msg := 'feature_not_in_plan: cuenta_corriente';
  elsif not tenant_has_feature_for(v_i.tenant_id, 'mercado_pago') then
    v_msg := 'feature_not_in_plan: mercado_pago';
  elsif v_i.provider_key = 'mp_cupon' and not tenant_has_feature_for(v_i.tenant_id, 'cupones_efectivo') then
    v_msg := 'feature_not_in_plan: cupones_efectivo';
  end if;
  v_actor := coalesce(p_actor, v_i.created_by);
  if v_msg is null and v_actor is null then
    v_msg := 'no_actor';
  end if;

  if v_msg is null then
    -- Una sola imputación por pago de Mercado Pago (aunque otro intent lo
    -- hubiera registrado antes).
    v_key := 'mp_link:' || btrim(v_i.mp_payment_id);
    select id into v_mov from customer_account_movements
     where tenant_id = v_i.tenant_id and idempotency_key = v_key;
    if v_mov is not null then
      update mp_payment_intents set account_movement_id = v_mov, account_error = null where id = v_i.id;
      return jsonb_build_object('ok', true, 'duplicate', true, 'movement_id', v_mov);
    end if;

    -- Claims de la transacción → usuario que generó el link (o el que
    -- reintenta) y su negocio. account_collect_multi valida rol, plan y cliente.
    v_prev_claims := current_setting('request.jwt.claims', true);
    v_prev_claim  := current_setting('request.jwt.claim', true);
    v_prev_sub    := current_setting('request.jwt.claim.sub', true);
    v_prev_rs     := current_setting('ninja.route_settle', true);
    perform set_config('request.jwt.claim', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claims',
      jsonb_build_object(
        'sub', v_actor,
        'role', 'authenticated',
        'app_metadata', jsonb_build_object('current_tenant_id', v_i.tenant_id)
      )::text, true);
    -- El dinero está en Mercado Pago, no en el cajón: sin caja del turno.
    perform set_config('ninja.route_settle', 'on', true);
    begin
      v_res := account_collect_multi(
        v_i.customer_id,
        jsonb_build_array(jsonb_build_object('method', 'qr', 'amount', v_i.amount)),
        v_i.amount,
        null::jsonb,
        v_key,
        left(case when v_i.provider_key = 'mp_cupon'
                  then 'Cupón Rapipago / Pago Fácil de Mercado Pago · pago '
                  else 'Link de pago de Mercado Pago · pago ' end
             || btrim(v_i.mp_payment_id), 300));
    exception when others then
      get stacked diagnostics v_msg = message_text;
    end;
    perform set_config('ninja.route_settle', coalesce(v_prev_rs, ''), true);
    perform set_config('request.jwt.claims', coalesce(v_prev_claims, ''), true);
    perform set_config('request.jwt.claim', coalesce(v_prev_claim, ''), true);
    perform set_config('request.jwt.claim.sub', coalesce(v_prev_sub, ''), true);
  end if;

  if v_msg is not null then
    update mp_payment_intents set account_error = left(v_msg, 300) where id = v_i.id;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_i.tenant_id, v_actor, 'mp_payment_intents', v_i.id, 'account_link_collect_failed',
            jsonb_build_object('customer_id', v_i.customer_id, 'amount', v_i.amount,
                               'mp_payment_id', v_i.mp_payment_id, 'error', left(v_msg, 300),
                               'provider_key', v_i.provider_key, 'source', p_source));
    return jsonb_build_object('ok', false, 'error', left(v_msg, 300));
  end if;

  select id into v_mov from customer_account_movements
   where tenant_id = v_i.tenant_id and idempotency_key = v_key;
  update mp_payment_intents set account_movement_id = v_mov, account_error = null where id = v_i.id;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_i.tenant_id, v_actor, 'mp_payment_intents', v_i.id, 'account_link_collected',
          jsonb_build_object('customer_id', v_i.customer_id, 'amount', v_i.amount,
                             'mp_payment_id', v_i.mp_payment_id, 'movement_id', v_mov,
                             'receipt_no', v_res ->> 'receipt_no', 'provider_key', v_i.provider_key,
                             'source', p_source));
  return jsonb_build_object('ok', true, 'duplicate', false, 'movement_id', v_mov,
                            'receipt_no', v_res ->> 'receipt_no');
end;
$$;
revoke all on function _account_link_collect(uuid, uuid, text) from public, anon, authenticated;
grant execute on function _account_link_collect(uuid, uuid, text) to service_role;
