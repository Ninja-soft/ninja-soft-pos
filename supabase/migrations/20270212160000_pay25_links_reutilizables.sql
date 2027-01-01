-- =============================================================================
-- PAY-25 · Links de pago reutilizables con vencimiento (Mercado Pago) · ADR-300
-- =============================================================================
-- El dueño o el encargado crea un link de pago (título, monto fijo o abierto,
-- usos máximos y vencimiento) y lo comparte. El cliente abre la página pública
-- /pagar/l/<id>: la Edge pública mp_payment_link valida que el link esté vivo
-- (no anulado, no vencido, con usos disponibles y con el plan) y recién ahí
-- arma la preferencia de Checkout Pro (external_reference = link, notification
-- _url = mp_webhook?link=<id>, vencimiento = expires_at del link).
--
-- Cada pago aprobado (mp_webhook re-consulta /v1/payments/{id} con el token del
-- negocio, external_reference = link y monto exacto si es fijo) entra por
-- _payment_link_record → un intent HIJO (purpose 'payment_link', link_id) por
-- pago de Mercado Pago. Idempotente por mp_payment_id: índice único parcial +
-- lock del link. El trigger mpi_payment_link_paid cuenta el uso, suma el total
-- y agota el link al llegar a max_uses.
--
-- Nunca se pierde un pago cobrado: un pago que llega con el link ya agotado,
-- vencido o anulado (dos personas pagaron a la vez el último uso, o MP aceptó
-- el pago antes del vencimiento y avisó después) se registra igual, marcado en
-- review_reason, con auditoría y aviso al dueño.
--
-- Deuda de ADR-297 (PAY-23): un link de un solo uso (venta o cuenta corriente)
-- pagado dos veces dejaba el segundo pago sin registrar (mp_webhook no pisa un
-- intent 'approved'). Ahora mp_webhook llama a _mp_intent_extra_payment: el
-- segundo pago queda como intent 'extra_payment' (parent_intent_id), una sola
-- vez por mp_payment_id, con review_reason 'duplicate_payment', auditoría y
-- aviso al dueño para devolverlo o usarlo. No paga otra venta ni imputa la
-- cuenta corriente sola.
--
-- Ninguno de estos intents paga una venta: fijar sale_id falla con
-- qr_already_charged (guard del intent). create_sale no se toca.
--
-- Feature nueva links_pago (OPTIONAL desde Pro) + mercado_pago: gating en la
-- RPC de alta, en el trigger de payment_links y en la Edge pública.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Feature de plan.
-- -----------------------------------------------------------------------------
insert into features (key, label, description, grupo, is_basic, sort) values
  ('links_pago', 'Links de pago reutilizables',
   'Links de pago de Mercado Pago con monto fijo o abierto, cantidad de usos y vencimiento, para compartir y cobrar sin venta en el POS',
   'integraciones', false, 182)
on conflict (key) do update
  set label = excluded.label,
      description = excluded.description,
      grupo = excluded.grupo,
      is_basic = false;

-- Desde Pro (card PAY-25). Los planes globales que no son start/pro/business/
-- enterprise copian mercado_pago. Sólo donde falta la clave.
update plans p
set limits = jsonb_set(
  coalesce(p.limits, '{}'::jsonb), '{modules}',
  coalesce(p.limits -> 'modules', '{}'::jsonb)
    || jsonb_build_object('links_pago',
         case when p.key in ('pro', 'business', 'enterprise') then true
              when p.key = 'start' then false
              else coalesce((p.limits -> 'modules' ->> 'mercado_pago')::boolean, false) end), true)
where p.tenant_id is null
  and not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'links_pago');

-- -----------------------------------------------------------------------------
-- B) Tabla payment_links.
-- -----------------------------------------------------------------------------
create table if not exists payment_links (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id) on delete cascade,
  store_id        uuid references stores(id) on delete set null,
  title           text not null check (char_length(btrim(title)) between 1 and 120),
  -- null = monto abierto (lo elige quien paga en la página pública).
  amount          numeric(12,2) check (amount is null or (amount > 0 and amount <= 99999999)),
  -- null = sin tope de usos (hasta el vencimiento). 1 = un solo uso.
  max_uses        integer check (max_uses is null or max_uses between 1 and 100000),
  uses_count      integer not null default 0 check (uses_count >= 0),
  paid_total      numeric(14,2) not null default 0,
  status          text not null default 'active' check (status in ('active', 'exhausted', 'cancelled')),
  expires_at      timestamptz not null,
  last_paid_at    timestamptz,
  -- Preferencia de Checkout Pro (la arma la Edge pública al abrir el link).
  preference_id   text,
  init_point      text,
  mp_env          text check (mp_env is null or mp_env in ('prod', 'test')),
  secret_store_id uuid references stores(id) on delete set null,
  created_by      uuid default auth.uid(),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  deleted_at      timestamptz,
  check ((status = 'cancelled') = (deleted_at is not null))
);
comment on table payment_links is
  'PAY-25 (ADR-300): link de pago de Mercado Pago reutilizable (monto fijo o abierto, max_uses, expires_at). Cada pago aprobado es un mp_payment_intents hijo (purpose payment_link). Escritura sólo por payment_link_create / payment_link_cancel / la Edge mp_payment_link / el trigger de pagos.';

create index if not exists payment_links_tenant_idx
  on payment_links (tenant_id, created_at desc);
-- SEC-19: toda FK con su índice.
create index if not exists payment_links_store_id_fk_idx
  on payment_links (store_id) where store_id is not null;
create index if not exists payment_links_secret_store_id_fk_idx
  on payment_links (secret_store_id) where secret_store_id is not null;

drop trigger if exists payment_links_updated_at on payment_links;
create trigger payment_links_updated_at
  before update on payment_links
  for each row execute function set_updated_at();

alter table payment_links enable row level security;
revoke all on payment_links from anon, authenticated;
grant select on payment_links to authenticated;
grant all on payment_links to service_role;
drop policy if exists payment_links_select on payment_links;
create policy payment_links_select on payment_links
  for select to authenticated
  using (
    (select internal_scope())
    or (tenant_id = (select current_tenant_id()) and (select is_tenant_manager()))
  );

-- Guard: alta con el plan (gating server-side) y un anulado no revive.
create or replace function trg_payment_links_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    if not tenant_has_feature_for(new.tenant_id, 'links_pago') then
      raise exception 'feature_not_in_plan: links_pago' using errcode = 'check_violation';
    end if;
    if not tenant_has_feature_for(new.tenant_id, 'mercado_pago') then
      raise exception 'feature_not_in_plan: mercado_pago' using errcode = 'check_violation';
    end if;
    if new.store_id is not null and not exists (
         select 1 from stores s where s.id = new.store_id and s.tenant_id = new.tenant_id and s.deleted_at is null) then
      raise exception 'store_not_found' using errcode = 'check_violation';
    end if;
    new.status := 'active';
    new.uses_count := 0;
    new.paid_total := 0;
    new.deleted_at := null;
    new.last_paid_at := null;
    return new;
  end if;

  if new.tenant_id is distinct from old.tenant_id
     or new.amount is distinct from old.amount
     or new.created_by is distinct from old.created_by then
    raise exception 'payment_link_immutable' using errcode = 'check_violation';
  end if;
  if old.status = 'cancelled' and new.status <> 'cancelled' then
    raise exception 'payment_link_cancelled' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function trg_payment_links_guard() from public, anon, authenticated;

drop trigger if exists payment_links_guard on payment_links;
create trigger payment_links_guard
  before insert or update on payment_links
  for each row execute function trg_payment_links_guard();

-- Auditoría al crear y al dar de baja.
create or replace function trg_payment_links_audit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (new.tenant_id, coalesce(auth.uid(), new.created_by), 'payment_links', new.id, 'payment_link_created',
            jsonb_build_object('title', new.title, 'amount', new.amount, 'max_uses', new.max_uses,
                               'expires_at', new.expires_at, 'store_id', new.store_id));
  elsif new.deleted_at is not null and old.deleted_at is null then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
    values (new.tenant_id, auth.uid(), 'payment_links', new.id, 'payment_link_cancelled',
            jsonb_build_object('status', old.status, 'uses_count', old.uses_count),
            jsonb_build_object('title', new.title, 'uses_count', new.uses_count, 'paid_total', new.paid_total));
  end if;
  return null;
end;
$$;
revoke all on function trg_payment_links_audit() from public, anon, authenticated;

drop trigger if exists payment_links_audit on payment_links;
create trigger payment_links_audit
  after insert or update of deleted_at on payment_links
  for each row execute function trg_payment_links_audit();

-- -----------------------------------------------------------------------------
-- C) Columnas del intent: link, pago extra y revisión.
-- -----------------------------------------------------------------------------
alter table mp_payment_intents
  add column if not exists link_id uuid references payment_links(id) on delete set null,
  add column if not exists parent_intent_id uuid references mp_payment_intents(id) on delete set null,
  add column if not exists review_reason text,
  add column if not exists reviewed_at timestamptz,
  add column if not exists reviewed_by uuid;

alter table mp_payment_intents drop constraint if exists mp_payment_intents_purpose_check;
alter table mp_payment_intents
  add constraint mp_payment_intents_purpose_check
  check (purpose in ('sale', 'account_collection', 'payment_link', 'extra_payment'));

alter table mp_payment_intents drop constraint if exists mp_payment_intents_review_reason_check;
alter table mp_payment_intents
  add constraint mp_payment_intents_review_reason_check
  check (review_reason is null
         or review_reason in ('duplicate_payment', 'link_exhausted', 'link_expired', 'link_cancelled'));

comment on column mp_payment_intents.link_id is
  'PAY-25: link reutilizable (payment_links) del que salió este pago (purpose payment_link).';
comment on column mp_payment_intents.parent_intent_id is
  'PAY-25: intent de un solo uso que el cliente pagó otra vez (purpose extra_payment).';
comment on column mp_payment_intents.review_reason is
  'PAY-25: pago cobrado que el dueño tiene que revisar (pago duplicado, link agotado / vencido / anulado). reviewed_at lo da por visto.';

-- Un intent por pago de Mercado Pago entre los que crea el servidor.
create unique index if not exists mpi_link_payment_uq
  on mp_payment_intents (tenant_id, mp_payment_id)
  where purpose in ('payment_link', 'extra_payment');
create index if not exists mpi_review_idx
  on mp_payment_intents (tenant_id, created_at desc)
  where review_reason is not null;
-- SEC-19: toda FK con su índice.
create index if not exists mp_payment_intents_link_id_fk_idx
  on mp_payment_intents (link_id) where link_id is not null;
create index if not exists mp_payment_intents_parent_intent_id_fk_idx
  on mp_payment_intents (parent_intent_id) where parent_intent_id is not null;

-- -----------------------------------------------------------------------------
-- D) Guard del intent (recrea el de PAY-23 con los propósitos nuevos).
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
-- E) Aviso al dueño de un pago para revisar.
-- -----------------------------------------------------------------------------
create or replace function _mp_payment_review_notify(p_tenant uuid, p_reason text, p_amount numeric, p_mp_payment_id text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_amount text := '$' || to_char(coalesce(p_amount, 0), 'FM999999990.00');
  v_title  text;
  v_body   text;
begin
  v_title := case p_reason
    when 'duplicate_payment' then 'Te pagaron dos veces el mismo link'
    when 'link_exhausted'    then 'Entró un pago de un link sin usos disponibles'
    when 'link_expired'      then 'Entró un pago de un link vencido'
    else 'Entró un pago de un link anulado' end;
  v_body := 'Mercado Pago acreditó ' || v_amount || ' (pago ' || coalesce(p_mp_payment_id, '') || '). '
    || case p_reason
         when 'duplicate_payment' then 'El link ya estaba pagado: quedó registrado como un cobro aparte, sin venta. '
         else 'Quedó registrado igual, sin venta. ' end
    || 'Revisalo en Links de pago: devolvelo desde Mercado Pago o tomalo como un cobro y marcalo como revisado.';
  insert into notifications (target_tenant_id, target_role, type, severity, title, body,
                             action_label, action_url, requires_ack, expires_at)
  values (p_tenant, 'owner', 'cobros', 'warning', v_title, v_body,
          'Ver links de pago', '/links-de-pago', false, now() + interval '30 days');
end;
$$;
revoke all on function _mp_payment_review_notify(uuid, text, numeric, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- F) Registro de un pago de link reutilizable (idempotente). Sólo service_role.
-- -----------------------------------------------------------------------------
create or replace function _payment_link_record(
  p_link uuid,
  p_mp_payment_id text,
  p_amount numeric,
  p_paid_at timestamptz default null,
  p_env text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_l       payment_links%rowtype;
  v_pid     text := nullif(btrim(coalesce(p_mp_payment_id, '')), '');
  v_at      timestamptz := least(coalesce(p_paid_at, now()), now());
  v_reason  text;
  v_id      uuid;
begin
  if v_pid is null then
    return jsonb_build_object('ok', false, 'error', 'missing_payment_id');
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > 99999999 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;

  -- Lock del link: dos pagos del mismo link se ordenan (cuenta de usos exacta).
  select * into v_l from payment_links where id = p_link for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'payment_link_not_found');
  end if;
  if v_l.amount is not null and abs(p_amount - v_l.amount) > 0.01 then
    return jsonb_build_object('ok', false, 'error', 'amount_mismatch');
  end if;

  -- Un intent por pago de Mercado Pago (aunque otro intent lo hubiera tomado).
  select id into v_id from mp_payment_intents
   where tenant_id = v_l.tenant_id and mp_payment_id = v_pid
   limit 1;
  if v_id is not null then
    return jsonb_build_object('ok', true, 'duplicate', true, 'intent_id', v_id);
  end if;

  v_reason := case
    when v_l.deleted_at is not null or v_l.status = 'cancelled' then 'link_cancelled'
    when v_l.expires_at <= v_at then 'link_expired'
    when v_l.max_uses is not null and v_l.uses_count >= v_l.max_uses then 'link_exhausted'
    else null end;

  insert into mp_payment_intents (tenant_id, amount, provider_key, status, mp_payment_id, mp_env,
                                  purpose, link_id, review_reason, secret_store_id, created_by,
                                  preference_id)
  values (v_l.tenant_id, round(p_amount, 2), 'mercadopago', 'approved', v_pid,
          coalesce(case when p_env in ('prod', 'test') then p_env end, v_l.mp_env, 'prod'),
          'payment_link', v_l.id, v_reason, v_l.secret_store_id, v_l.created_by, v_l.preference_id)
  on conflict (tenant_id, mp_payment_id) where purpose in ('payment_link', 'extra_payment') do nothing
  returning id into v_id;

  if v_id is null then
    select id into v_id from mp_payment_intents
     where tenant_id = v_l.tenant_id and mp_payment_id = v_pid
     limit 1;
    return jsonb_build_object('ok', true, 'duplicate', true, 'intent_id', v_id);
  end if;
  return jsonb_build_object('ok', true, 'duplicate', false, 'intent_id', v_id, 'review_reason', v_reason);
end;
$$;
revoke all on function _payment_link_record(uuid, text, numeric, timestamptz, text) from public, anon, authenticated;
grant execute on function _payment_link_record(uuid, text, numeric, timestamptz, text) to service_role;

-- Cuenta el uso, suma el total, agota el link y audita (en la misma
-- transacción que el alta del intent hijo).
create or replace function trg_mpi_payment_link_paid()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_l    payment_links%rowtype;
  v_prev text;
begin
  select status into v_prev from payment_links where id = new.link_id;
  update payment_links
     set uses_count = uses_count + 1,
         paid_total = paid_total + new.amount,
         last_paid_at = now(),
         status = case when status = 'active' and max_uses is not null and uses_count + 1 >= max_uses
                       then 'exhausted' else status end
   where id = new.link_id
  returning * into v_l;
  if not found then
    return null;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (new.tenant_id, null, 'payment_links', v_l.id, 'payment_link_paid',
          jsonb_build_object('intent_id', new.id, 'mp_payment_id', new.mp_payment_id, 'amount', new.amount,
                             'uses_count', v_l.uses_count, 'max_uses', v_l.max_uses,
                             'review_reason', new.review_reason));
  if v_prev = 'active' and v_l.status = 'exhausted' then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (new.tenant_id, null, 'payment_links', v_l.id, 'payment_link_exhausted',
            jsonb_build_object('uses_count', v_l.uses_count, 'max_uses', v_l.max_uses, 'paid_total', v_l.paid_total));
  end if;
  if new.review_reason is not null then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (new.tenant_id, null, 'mp_payment_intents', new.id, 'payment_link_extra_payment',
            jsonb_build_object('link_id', v_l.id, 'mp_payment_id', new.mp_payment_id, 'amount', new.amount,
                               'review_reason', new.review_reason));
    perform _mp_payment_review_notify(new.tenant_id, new.review_reason, new.amount, new.mp_payment_id);
  end if;
  return null;
end;
$$;
revoke all on function trg_mpi_payment_link_paid() from public, anon, authenticated;

drop trigger if exists mpi_payment_link_paid on mp_payment_intents;
create trigger mpi_payment_link_paid
  after insert on mp_payment_intents
  for each row
  when (new.purpose = 'payment_link' and new.status = 'approved' and new.link_id is not null)
  execute function trg_mpi_payment_link_paid();

-- -----------------------------------------------------------------------------
-- G) Segundo pago de un link de un solo uso (deuda de ADR-297). Sólo
--    service_role: lo llama mp_webhook cuando el intent ya estaba aprobado con
--    otro pago.
-- -----------------------------------------------------------------------------
create or replace function _mp_intent_extra_payment(p_intent uuid, p_mp_payment_id text, p_amount numeric)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_p   mp_payment_intents%rowtype;
  v_pid text := nullif(btrim(coalesce(p_mp_payment_id, '')), '');
  v_id  uuid;
begin
  if v_pid is null then
    return jsonb_build_object('ok', false, 'error', 'missing_payment_id');
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > 99999999 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;

  select * into v_p from mp_payment_intents where id = p_intent for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'intent_not_found');
  end if;
  if v_p.purpose not in ('sale', 'account_collection') then
    return jsonb_build_object('ok', false, 'error', 'not_single_use');
  end if;
  if v_p.status <> 'approved' then
    return jsonb_build_object('ok', false, 'error', 'not_approved');
  end if;
  if nullif(btrim(coalesce(v_p.mp_payment_id, '')), '') is null then
    -- Aprobado sin id de pago (no lo dejó mp_webhook): este pago es el suyo.
    update mp_payment_intents set mp_payment_id = v_pid where id = v_p.id;
    return jsonb_build_object('ok', true, 'duplicate', false, 'linked', true, 'intent_id', v_p.id);
  end if;
  if btrim(v_p.mp_payment_id) = v_pid then
    return jsonb_build_object('ok', true, 'duplicate', true, 'intent_id', v_p.id);
  end if;

  select id into v_id from mp_payment_intents
   where tenant_id = v_p.tenant_id and mp_payment_id = v_pid
   limit 1;
  if v_id is not null then
    return jsonb_build_object('ok', true, 'duplicate', true, 'intent_id', v_id);
  end if;

  insert into mp_payment_intents (tenant_id, amount, provider_key, status, mp_payment_id, mp_env,
                                  purpose, parent_intent_id, review_reason, customer_id,
                                  secret_store_id, created_by, preference_id)
  values (v_p.tenant_id, round(p_amount, 2), 'mercadopago', 'approved', v_pid, v_p.mp_env,
          'extra_payment', v_p.id, 'duplicate_payment', v_p.customer_id,
          v_p.secret_store_id, v_p.created_by, v_p.preference_id)
  on conflict (tenant_id, mp_payment_id) where purpose in ('payment_link', 'extra_payment') do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from mp_payment_intents
     where tenant_id = v_p.tenant_id and mp_payment_id = v_pid
     limit 1;
    return jsonb_build_object('ok', true, 'duplicate', true, 'intent_id', v_id);
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_p.tenant_id, null, 'mp_payment_intents', v_id, 'mp_extra_payment_recorded',
          jsonb_build_object('parent_intent_id', v_p.id, 'parent_purpose', v_p.purpose,
                             'parent_mp_payment_id', v_p.mp_payment_id, 'mp_payment_id', v_pid,
                             'amount', round(p_amount, 2), 'sale_id', v_p.sale_id,
                             'customer_id', v_p.customer_id));
  perform _mp_payment_review_notify(v_p.tenant_id, 'duplicate_payment', round(p_amount, 2), v_pid);
  return jsonb_build_object('ok', true, 'duplicate', false, 'intent_id', v_id, 'review_reason', 'duplicate_payment');
end;
$$;
revoke all on function _mp_intent_extra_payment(uuid, text, numeric) from public, anon, authenticated;
grant execute on function _mp_intent_extra_payment(uuid, text, numeric) to service_role;

-- -----------------------------------------------------------------------------
-- H) RPC del dueño / encargado.
-- -----------------------------------------------------------------------------
create or replace function payment_link_create(
  p_title text,
  p_amount numeric,
  p_max_uses integer,
  p_expires_at timestamptz,
  p_store_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_title  text := btrim(coalesce(p_title, ''));
  v_id     uuid;
begin
  if v_tenant is null then
    raise exception 'no_tenant';
  end if;
  if not is_tenant_manager() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'links_pago') then
    raise exception 'feature_not_in_plan: links_pago';
  end if;
  if not tenant_has_feature_for(v_tenant, 'mercado_pago') then
    raise exception 'feature_not_in_plan: mercado_pago';
  end if;
  if char_length(v_title) < 1 or char_length(v_title) > 120 then
    raise exception 'invalid_title';
  end if;
  if p_amount is not null and (p_amount <= 0 or p_amount > 99999999) then
    raise exception 'invalid_amount';
  end if;
  if p_max_uses is not null and (p_max_uses < 1 or p_max_uses > 100000) then
    raise exception 'invalid_max_uses';
  end if;
  if p_expires_at is null or p_expires_at <= now() + interval '5 minutes'
     or p_expires_at > now() + interval '366 days' then
    raise exception 'invalid_expiry';
  end if;

  insert into payment_links (tenant_id, store_id, title, amount, max_uses, expires_at, created_by)
  values (v_tenant, p_store_id, v_title, round(p_amount, 2), p_max_uses, p_expires_at, auth.uid())
  returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id);
end;
$$;
revoke all on function payment_link_create(text, numeric, integer, timestamptz, uuid) from public, anon;
grant execute on function payment_link_create(text, numeric, integer, timestamptz, uuid) to authenticated;

create or replace function payment_link_cancel(p_link uuid)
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
  if not is_tenant_manager() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  update payment_links
     set status = 'cancelled', deleted_at = now()
   where id = p_link and tenant_id = v_tenant and deleted_at is null;
  if not found then
    raise exception 'payment_link_not_found';
  end if;
  return jsonb_build_object('ok', true, 'status', 'cancelled');
end;
$$;
revoke all on function payment_link_cancel(uuid) from public, anon;
grant execute on function payment_link_cancel(uuid) to authenticated;

create or replace function mp_payment_review_resolve(p_intent uuid)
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
  if not is_tenant_manager() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  update mp_payment_intents
     set reviewed_at = now(), reviewed_by = auth.uid()
   where id = p_intent and tenant_id = v_tenant and review_reason is not null and reviewed_at is null
  returning * into v_i;
  if not found then
    raise exception 'review_not_found';
  end if;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'mp_payment_intents', v_i.id, 'mp_payment_review_resolved',
          jsonb_build_object('review_reason', v_i.review_reason, 'amount', v_i.amount,
                             'mp_payment_id', v_i.mp_payment_id, 'link_id', v_i.link_id,
                             'parent_intent_id', v_i.parent_intent_id));
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function mp_payment_review_resolve(uuid) from public, anon;
grant execute on function mp_payment_review_resolve(uuid) to authenticated;
