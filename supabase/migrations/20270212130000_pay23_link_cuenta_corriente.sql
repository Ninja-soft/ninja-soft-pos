-- =============================================================================
-- PAY-23 · Cobro de cuenta corriente por link de pago de Mercado Pago (ADR-297)
-- =============================================================================
-- El dueño o el encargado genera, desde la ficha de cuenta corriente del
-- cliente, un link de Checkout Pro (Edge mp_create_qr con
-- purpose = 'account_collection') por la deuda total o parcial y lo comparte
-- por WhatsApp. Cuando Mercado Pago aprueba el pago, mp_webhook re-consulta el
-- pago con el token del negocio (nunca confía en el cuerpo: external_reference
-- = intent y monto exacto) y pasa el intent a 'approved'. Un trigger de esta
-- migración registra ahí el cobro en la cuenta corriente:
--
--   * account_collect_multi con la clave de idempotencia 'mp_link:<payment id>'
--     → un solo recibo por pago de MP, aunque el webhook llegue 5 veces o el
--     dueño reintente. Imputación FIFO (account_reconcile).
--   * Lock del intent + account_movement_id guardado en el intent.
--   * Claims de la transacción con el usuario que generó el link y su negocio
--     (mismo patrón que _pc_complete), restaurados al salir.
--   * Sin caja del turno: el dinero está en Mercado Pago ("a acreditar"), no
--     en el cajón. Se usa la marca local ninja.route_settle que
--     account_collect_multi ya reconoce para no buscar ni exigir turno.
--   * Si falla (plan sin cuenta_corriente / mercado_pago, cliente dado de baja,
--     usuario sin rol), el pago queda 'approved' igual (la plata entró), el
--     error queda en account_error, se audita y el dueño reintenta con
--     account_link_retry.
--
-- No se crea venta: un intent de cuenta corriente no se puede usar en una
-- venta (create_sale falla con qr_already_charged al querer fijar sale_id).
-- create_sale no se toca.
--
-- Vencido / anulado (PAY-26): el barrido de 72 h vence el link pendiente. Una
-- aprobación verificada posterior (mp_webhook acepta cualquier estado no
-- aprobado) igual registra el cobro: nunca se pierde plata cobrada.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Columnas del intent.
-- -----------------------------------------------------------------------------
alter table mp_payment_intents
  add column if not exists purpose text not null default 'sale',
  add column if not exists customer_id uuid references customers(id) on delete set null,
  add column if not exists created_by uuid,
  add column if not exists account_movement_id uuid references customer_account_movements(id) on delete set null,
  add column if not exists account_error text;

alter table mp_payment_intents drop constraint if exists mp_payment_intents_purpose_check;
alter table mp_payment_intents
  add constraint mp_payment_intents_purpose_check check (purpose in ('sale', 'account_collection'));

comment on column mp_payment_intents.purpose is
  'PAY-23: sale (cobro de una venta, el de siempre) o account_collection (link de pago de la deuda de cuenta corriente de customer_id; nunca se asocia a una venta).';
comment on column mp_payment_intents.account_movement_id is
  'PAY-23: recibo de cuenta corriente (customer_account_movements) registrado al aprobarse el link.';

create index if not exists mpi_account_customer_idx
  on mp_payment_intents (tenant_id, customer_id, created_at desc)
  where purpose = 'account_collection';
-- SEC-19: toda FK con su índice.
create index if not exists mp_payment_intents_customer_id_fk_idx
  on mp_payment_intents (customer_id);
create index if not exists mp_payment_intents_account_movement_id_fk_idx
  on mp_payment_intents (account_movement_id);

-- -----------------------------------------------------------------------------
-- B) Guard: alta validada (gating server-side) y sin venta.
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
      if new.provider_key <> 'mercadopago' then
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
      if new.sale_id is not null then
        raise exception 'qr_already_charged' using errcode = 'check_violation';
      end if;
      new.account_movement_id := null;
      new.account_error := null;
    end if;
    return new;
  end if;

  -- UPDATE: el propósito y el cliente no cambian (sólo el "on delete set
  -- null" de la FK puede vaciar el cliente).
  if new.purpose is distinct from old.purpose
     or (new.customer_id is not null and new.customer_id is distinct from old.customer_id) then
    raise exception 'account_link_immutable' using errcode = 'check_violation';
  end if;
  -- Un link de cuenta corriente nunca paga una venta (create_sale fija
  -- sale_id al consumir el intent: así la venta falla entera).
  if new.purpose = 'account_collection' and new.sale_id is not null and old.sale_id is null then
    raise exception 'qr_already_charged' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function trg_mpi_account_link_guard() from public, anon, authenticated;

drop trigger if exists mpi_account_link_guard on mp_payment_intents;
create trigger mpi_account_link_guard
  before insert or update on mp_payment_intents
  for each row execute function trg_mpi_account_link_guard();

-- -----------------------------------------------------------------------------
-- C) Registro del cobro (idempotente). Sólo service_role y las RPC/trigger.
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
        left('Link de pago de Mercado Pago · pago ' || btrim(v_i.mp_payment_id), 300));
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
                               'source', p_source));
    return jsonb_build_object('ok', false, 'error', left(v_msg, 300));
  end if;

  select id into v_mov from customer_account_movements
   where tenant_id = v_i.tenant_id and idempotency_key = v_key;
  update mp_payment_intents set account_movement_id = v_mov, account_error = null where id = v_i.id;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_i.tenant_id, v_actor, 'mp_payment_intents', v_i.id, 'account_link_collected',
          jsonb_build_object('customer_id', v_i.customer_id, 'amount', v_i.amount,
                             'mp_payment_id', v_i.mp_payment_id, 'movement_id', v_mov,
                             'receipt_no', v_res ->> 'receipt_no', 'source', p_source));
  return jsonb_build_object('ok', true, 'duplicate', false, 'movement_id', v_mov,
                            'receipt_no', v_res ->> 'receipt_no');
end;
$$;
revoke all on function _account_link_collect(uuid, uuid, text) from public, anon, authenticated;
grant execute on function _account_link_collect(uuid, uuid, text) to service_role;

create or replace function trg_mpi_account_link_collect()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform _account_link_collect(new.id, null, 'webhook');
  return null;
end;
$$;
revoke all on function trg_mpi_account_link_collect() from public, anon, authenticated;

drop trigger if exists mpi_account_link_collect on mp_payment_intents;
create trigger mpi_account_link_collect
  after update of status on mp_payment_intents
  for each row
  when (new.purpose = 'account_collection' and new.status = 'approved'
        and old.status is distinct from 'approved')
  execute function trg_mpi_account_link_collect();

-- -----------------------------------------------------------------------------
-- D) RPC del dueño / encargado: reintentar y anular.
-- -----------------------------------------------------------------------------
create or replace function account_link_retry(p_intent uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
begin
  if v_tenant is null then
    raise exception 'no_tenant';
  end if;
  if coalesce(account_my_role(), '') not in ('owner', 'manager') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not exists (select 1 from mp_payment_intents
                  where id = p_intent and tenant_id = v_tenant and purpose = 'account_collection') then
    raise exception 'intent_not_found';
  end if;
  return _account_link_collect(p_intent, auth.uid(), 'retry');
end;
$$;
revoke all on function account_link_retry(uuid) from public, anon;
grant execute on function account_link_retry(uuid) to authenticated;

create or replace function account_link_cancel(p_intent uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_i      mp_payment_intents%rowtype;
begin
  if v_tenant is null then
    raise exception 'no_tenant';
  end if;
  if coalesce(account_my_role(), '') not in ('owner', 'manager') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  -- PAY-26: una decisión que no es aprobación sólo resuelve un pendiente.
  update mp_payment_intents
     set status = 'cancelled'
   where id = p_intent and tenant_id = v_tenant and purpose = 'account_collection' and status = 'pending'
  returning * into v_i;
  if not found then
    raise exception 'intent_not_cancellable';
  end if;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'mp_payment_intents', v_i.id, 'account_link_cancelled',
          jsonb_build_object('customer_id', v_i.customer_id, 'amount', v_i.amount));
  return jsonb_build_object('ok', true, 'status', 'cancelled');
end;
$$;
revoke all on function account_link_cancel(uuid) from public, anon;
grant execute on function account_link_cancel(uuid) to authenticated;
