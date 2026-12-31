-- =============================================================================
-- 20270212150000_prd12_sena  (PRD-12 · H30 / F11, ADR-299)
--
-- Seña de venta: reservar stock con una seña cobrada en la caja. Se apoya en
-- las reservas de stock de ADR-091 (stock_reservations): la reserva NO mueve
-- stock, compromete lo disponible mientras esté reservada o preparada y sin
-- vencer. La seña es plata a cuenta de esa reserva.
--
--   · reservation_deposits (espejo de appointment_deposits, ADR-088): monto,
--     medio, caja/turno donde entró, estado held / applied / refunded /
--     forfeited, cliente, sucursal, created_by. Escritura sólo por RPC.
--   · reservation_deposit_create(reserva, monto, medio, clave…): cobra la
--     seña en el turno abierto de quien cobra (efectivo 'income', otros medios
--     'deposit_in', igual que la seña de turnos) y extiende expires_at de la
--     reserva (nunca lo acorta). Idempotente por clave del cliente.
--   · stock_reservation_create_with_deposit: reserva + seña en UNA
--     transacción (si la seña falla no queda la reserva, y al revés). Llama a
--     stock_reservation_create tal como está (no se recrea): el stock se
--     compromete una sola vez, en stock_reservation_items.
--   · reservation_deposit_refund(seña, motivo): dueño o encargado, motivo
--     obligatorio, sale de SU turno abierto por el mismo medio.
--   · reservation_deposit_forfeit(seña, motivo): dueño o encargado, sólo con
--     la reserva cancelada o vencida. La plata ya está en la caja: no hay
--     movimiento nuevo.
--   · Vencer o cancelar la reserva libera el stock (como siempre) y la seña
--     queda `held`: nunca se pierde sola.
--   · Aplicar la seña al cobrar el saldo en create_sale es PRD-13: acá
--     create_sale NO se recrea (applied_amount / sale_id quedan listos).
--
-- Feature `senas_venta` (OPTIONAL, desde Pro como `agenda_senas`): gating real
-- en reservation_deposit_create y en el wrapper. Devolver o perder una seña ya
-- cobrada NO se gatea (la plata ya entró: si el plan baja, se respeta).
--
-- Seguridad: lectura por negocio (current_tenant_id() o internal_scope(),
-- ADR-052) + alcance de sucursal RESTRICTIVE; sin policies de
-- escritura; RPC SECURITY DEFINER con search_path fijo; el permiso se valida
-- antes de leer filas (OPS-27b); audit_logs en cada escritura.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Tabla
-- -----------------------------------------------------------------------------
create table if not exists reservation_deposits (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null default current_tenant_id() references tenants(id) on delete cascade,
  reservation_id       uuid not null references stock_reservations(id) on delete cascade,
  customer_id          uuid references customers(id) on delete set null,
  store_id             uuid references stores(id) on delete set null,
  cash_shift_id        uuid references cash_shifts(id) on delete set null,
  method               text not null check (method in ('cash', 'transfer', 'debit', 'credit', 'qr')),
  reference            text check (reference is null or char_length(reference) <= 120),
  amount               numeric(12,2) not null check (amount > 0),
  applied_amount       numeric(12,2) not null default 0 check (applied_amount >= 0),
  refunded_amount      numeric(12,2) not null default 0 check (refunded_amount >= 0),
  forfeited_amount     numeric(12,2) not null default 0 check (forfeited_amount >= 0),
  -- held: queda saldo · applied: se usó en la venta (PRD-13) · refunded: se
  -- devolvió · forfeited: el cliente la perdió (decisión del dueño, con motivo).
  status               text not null default 'held' check (status in ('held', 'applied', 'refunded', 'forfeited')),
  sale_id              uuid references sales(id) on delete set null,
  client_request_id    uuid,
  refund_reason        text check (refund_reason is null or char_length(refund_reason) <= 300),
  refund_cash_shift_id uuid references cash_shifts(id) on delete set null,
  refunded_by          uuid references public.users(id) on delete set null,
  refunded_at          timestamptz,
  forfeit_reason       text check (forfeit_reason is null or char_length(forfeit_reason) <= 300),
  forfeited_by         uuid references public.users(id) on delete set null,
  forfeited_at         timestamptz,
  created_by           uuid default auth.uid() references public.users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint reservation_deposits_balance check (applied_amount + refunded_amount + forfeited_amount <= amount)
);

comment on table reservation_deposits is
  'PRD-12 (ADR-299): señas cobradas al reservar stock (stock_reservations). La seña entra a la caja del turno de quien la cobra; se aplica al cobrar el saldo (PRD-13), se devuelve o se pierde con motivo. Escritura sólo por RPC.';

create unique index if not exists reservation_deposits_request_uq
  on reservation_deposits (tenant_id, client_request_id) where client_request_id is not null;
-- Índices de las FK (SEC-19 / guard de rendimiento F4).
create index if not exists reservation_deposits_tenant_idx on reservation_deposits (tenant_id, created_at desc);
create index if not exists reservation_deposits_reservation_idx on reservation_deposits (reservation_id, status);
create index if not exists reservation_deposits_customer_idx on reservation_deposits (customer_id);
create index if not exists reservation_deposits_store_idx on reservation_deposits (store_id);
create index if not exists reservation_deposits_shift_idx on reservation_deposits (cash_shift_id);
create index if not exists reservation_deposits_refund_shift_idx on reservation_deposits (refund_cash_shift_id);
create index if not exists reservation_deposits_sale_idx on reservation_deposits (sale_id);
create index if not exists reservation_deposits_created_by_idx on reservation_deposits (created_by);
create index if not exists reservation_deposits_refunded_by_idx on reservation_deposits (refunded_by);
create index if not exists reservation_deposits_forfeited_by_idx on reservation_deposits (forfeited_by);

drop trigger if exists set_updated_at_reservation_deposits on reservation_deposits;
create trigger set_updated_at_reservation_deposits
  before update on reservation_deposits
  for each row execute function set_updated_at();

-- -----------------------------------------------------------------------------
-- B) RLS: lectura por negocio + alcance de sucursal. Sin policies de escritura.
-- -----------------------------------------------------------------------------
alter table reservation_deposits enable row level security;

drop policy if exists reservation_deposits_select on reservation_deposits;
create policy reservation_deposits_select on reservation_deposits
  for select using (tenant_id = (select current_tenant_id()) or (select internal_scope()));

-- Alcance de sucursal: la caja donde entró o la sucursal de la reserva.
drop policy if exists reservation_deposits_branch_scope on reservation_deposits;
create policy reservation_deposits_branch_scope on reservation_deposits
  as restrictive for select
  using (
    (select internal_scope())
    or store_id = any ((select user_allowed_store_ids())::uuid[])
    or exists (
      select 1 from stock_reservations r
       where r.id = reservation_deposits.reservation_id
         and (r.store_id = any ((select user_allowed_store_ids())::uuid[])
              or r.origin_store_id = any ((select user_allowed_store_ids())::uuid[]))
    )
  );

revoke all on reservation_deposits from anon, authenticated;
grant select on reservation_deposits to authenticated;

-- -----------------------------------------------------------------------------
-- C) Feature `senas_venta` (CLAUDE.md §6, OPTIONAL, grupo catalogo, desde Pro)
--    Qué habilita: cobrar una seña al reservar stock. Análisis comercial: igual
--    que `agenda_senas` y que `reservas_stock` (de la que depende), es de un
--    comercio con mercadería de ticket alto que aparta para el cliente: Pro.
--    Planes a medida (tenant_id no nulo) heredan `reservas_stock`.
--    A confirmar por Lucas (ADR-299).
-- -----------------------------------------------------------------------------
insert into features (key, label, description, grupo, is_basic, sort) values
  ('senas_venta', 'Señas de venta',
   'Cobrar una seña al reservar stock para un cliente: entra a la caja, la reserva se extiende y la seña se descuenta al cobrar el saldo; si no se retira, se devuelve o se pierde con motivo',
   'catalogo', false, 75)
on conflict (key) do update
  set label = excluded.label,
      description = excluded.description,
      grupo = excluded.grupo,
      is_basic = false;

update plans p
set limits = jsonb_set(
  coalesce(p.limits, '{}'::jsonb), '{modules}',
  coalesce(p.limits -> 'modules', '{}'::jsonb)
    || jsonb_build_object('senas_venta',
         case when p.key in ('pro', 'business', 'enterprise') then true
              when p.key = 'start' then false
              else coalesce((p.limits -> 'modules' ->> 'reservas_stock')::boolean, false) end), true)
where p.tenant_id is null
  and not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'senas_venta');

update plans p
set limits = jsonb_set(
  coalesce(p.limits, '{}'::jsonb), '{modules}',
  coalesce(p.limits -> 'modules', '{}'::jsonb)
    || jsonb_build_object('senas_venta', coalesce((p.limits -> 'modules' ->> 'reservas_stock')::boolean, false)),
  true)
where p.tenant_id is not null
  and not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'senas_venta');

-- -----------------------------------------------------------------------------
-- D) Helpers
-- -----------------------------------------------------------------------------
-- Estado según lo que queda.
create or replace function _reservation_deposit_status(
  p_amount numeric, p_applied numeric, p_refunded numeric, p_forfeited numeric
)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case when p_amount - p_applied - p_refunded - p_forfeited > 0.005 then 'held'
              when p_applied > 0 then 'applied'
              when p_forfeited > 0 then 'forfeited'
              else 'refunded' end;
$$;
revoke all on function _reservation_deposit_status(numeric, numeric, numeric, numeric) from public, anon, authenticated;

-- Respuesta común de una seña.
create or replace function _reservation_deposit_json(p_dep reservation_deposits, p_expires timestamptz, p_replayed boolean)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', p_dep.id, 'reservation_id', p_dep.reservation_id, 'amount', p_dep.amount,
    'method', p_dep.method, 'status', p_dep.status, 'cash_shift_id', p_dep.cash_shift_id,
    'expires_at', p_expires, 'replayed', p_replayed);
$$;
revoke all on function _reservation_deposit_json(reservation_deposits, timestamptz, boolean) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- E) Cobrar una seña sobre una reserva vigente
-- -----------------------------------------------------------------------------
-- Dueño, encargado o cajero (sales.create: cobra en SU turno, H114). La
-- reserva tiene que estar reservada o preparada y sin vencer. La suma de las
-- señas vivas no supera el valor de la reserva. expires_at pasa a
-- greatest(actual, p_expires_at) o, sin fecha, a greatest(actual, now() + 7
-- días): nunca se acorta y nunca pasa de 30 días.
create or replace function reservation_deposit_create(
  p_reservation_id    uuid,
  p_amount            numeric,
  p_method            text default 'cash',
  p_client_request_id uuid default null,
  p_reference         text default null,
  p_cash_shift_id     uuid default null,
  p_expires_at        timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v_amount  numeric := round(coalesce(p_amount, 0), 2);
  v_method  text := lower(btrim(coalesce(p_method, '')));
  v_key     text;
  v_prev    reservation_deposits%rowtype;
  v_dep     reservation_deposits%rowtype;
  v_res     stock_reservations%rowtype;
  v_live    numeric;
  v_shift   uuid;
  v_store   uuid;
  v_expires timestamptz;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  -- El permiso va antes de buscar filas (OPS-27b · ADR-267).
  if not has_capability('sales.create') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform assert_account_active(v_tenant);
  if not tenant_has_feature_for(v_tenant, 'senas_venta') then
    raise exception 'feature_not_in_plan: senas_venta';
  end if;
  if not tenant_has_feature_for(v_tenant, 'reservas_stock') then
    raise exception 'feature_not_in_plan: reservas_stock';
  end if;
  if v_amount <= 0 or v_amount > 100000000 then raise exception 'invalid_amount'; end if;
  if v_method not in ('cash', 'transfer', 'debit', 'credit', 'qr') then raise exception 'invalid_method'; end if;
  v_key := payment_method_plan_key(v_method);
  if v_key is not null and not tenant_has_feature_for(v_tenant, v_key) then
    raise exception 'method_not_in_plan';
  end if;
  if p_expires_at is not null
     and (p_expires_at <= now() + interval '5 minutes' or p_expires_at > now() + interval '30 days') then
    raise exception 'invalid_expiry';
  end if;

  -- Idempotencia: misma clave = misma seña, también en paralelo (el segundo
  -- espera el bloqueo y ve la fila ya grabada).
  if p_client_request_id is not null then
    perform pg_advisory_xact_lock(hashtext('reservation_deposit:' || v_tenant::text || ':' || p_client_request_id::text));
    select * into v_prev from reservation_deposits d
     where d.tenant_id = v_tenant and d.client_request_id = p_client_request_id;
    if found then
      if v_prev.reservation_id <> p_reservation_id or v_prev.amount <> v_amount or v_prev.method <> v_method then
        raise exception 'idempotency_key_mismatch';
      end if;
      return _reservation_deposit_json(
        v_prev, (select r.expires_at from stock_reservations r where r.id = v_prev.reservation_id), true);
    end if;
  end if;

  -- Bloqueo de la reserva: dos señas de la misma reserva se ordenan.
  select * into v_res from stock_reservations r
   where r.id = p_reservation_id and r.tenant_id = v_tenant
     for update;
  if not found then raise exception 'reservation_not_found'; end if;
  if not coalesce(user_can_access_store(v_res.store_id), false)
     and not (v_res.origin_store_id is not null and coalesce(user_can_access_store(v_res.origin_store_id), false)) then
    raise exception 'store_forbidden' using errcode = '42501';
  end if;

  perform stock_reservations_expire_due(v_tenant);
  select * into v_res from stock_reservations r where r.id = p_reservation_id;
  if v_res.status = 'vencida' then raise exception 'reservation_expired'; end if;
  if v_res.status not in ('reservada', 'preparada') then
    raise exception 'reservation_not_active: %', v_res.status;
  end if;

  select coalesce(sum(d.amount - d.refunded_amount - d.forfeited_amount), 0) into v_live
    from reservation_deposits d
   where d.reservation_id = v_res.id;
  if v_live + v_amount > v_res.total_value + 0.005 then
    raise exception 'deposit_exceeds_total' using detail = greatest(v_res.total_value - v_live, 0)::text;
  end if;

  select r.o_shift_id, r.o_store_id into v_shift, v_store
    from resolve_sale_shift(p_cash_shift_id, true) r;
  if v_shift is null then raise exception 'no_open_shift'; end if;
  if v_store is distinct from v_res.store_id and v_store is distinct from v_res.origin_store_id then
    raise exception 'shift_wrong_store';
  end if;

  v_expires := least(greatest(v_res.expires_at, coalesce(p_expires_at, now() + interval '7 days')),
                     greatest(v_res.expires_at, now() + interval '30 days'));

  insert into reservation_deposits (tenant_id, reservation_id, customer_id, store_id, cash_shift_id,
                                    method, reference, amount, client_request_id)
  values (v_tenant, v_res.id, v_res.customer_id, v_store, v_shift, v_method,
          nullif(left(btrim(coalesce(p_reference, '')), 120), ''), v_amount, p_client_request_id)
  returning * into v_dep;

  insert into cash_movements (tenant_id, cash_shift_id, type, amount, payment_method, reason, reference_id)
  values (v_tenant, v_shift, case when v_method = 'cash' then 'income' else 'deposit_in' end, v_amount, v_method,
          left('Seña reserva #' || v_res.number || ' · ' || v_res.customer_name, 200), v_dep.id);

  if v_expires is distinct from v_res.expires_at then
    update stock_reservations set expires_at = v_expires where id = v_res.id;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data, store_id)
  values (v_tenant, auth.uid(), 'reservation_deposits', v_dep.id, 'reservation_deposit_created',
          jsonb_build_object('expires_at', v_res.expires_at),
          jsonb_build_object('reservation_id', v_res.id, 'reservation_number', v_res.number,
                             'amount', v_amount, 'method', v_method, 'cash_shift_id', v_shift,
                             'customer_id', v_res.customer_id, 'expires_at', v_expires,
                             'client_request_id', p_client_request_id),
          v_store);

  return _reservation_deposit_json(v_dep, v_expires, false);
end;
$$;
revoke all on function reservation_deposit_create(uuid, numeric, text, uuid, text, uuid, timestamptz) from public, anon;
grant execute on function reservation_deposit_create(uuid, numeric, text, uuid, text, uuid, timestamptz) to authenticated;

-- -----------------------------------------------------------------------------
-- F) Reservar con seña en una sola transacción
-- -----------------------------------------------------------------------------
-- stock_reservation_create (tal cual, ADR-091: serializa por sucursal y valida
-- disponible = stock − reservado vigente) + reservation_deposit_create. Si
-- algo falla no queda nada. Devuelve {reservation_id, number, pickup_code,
-- expires_at, deposit}. El código de retiro se muestra UNA vez: un reintento
-- con la misma clave devuelve la reserva sin el código (replayed: true).
create or replace function stock_reservation_create_with_deposit(
  p_store_id          uuid,
  p_items             jsonb,
  p_customer_name     text,
  p_amount            numeric,
  p_method            text default 'cash',
  p_client_request_id uuid default null,
  p_customer_id       uuid default null,
  p_customer_phone    text default null,
  p_customer_doc      text default null,
  p_expires_at        timestamptz default null,
  p_notes             text default null,
  p_reference         text default null,
  p_cash_shift_id     uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_prev   reservation_deposits%rowtype;
  v_res    jsonb;
  v_dep    jsonb;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if not has_capability('sales.create') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform assert_account_active(v_tenant);
  if not tenant_has_feature_for(v_tenant, 'senas_venta') then
    raise exception 'feature_not_in_plan: senas_venta';
  end if;

  if p_client_request_id is not null then
    perform pg_advisory_xact_lock(hashtext('reservation_deposit:' || v_tenant::text || ':' || p_client_request_id::text));
    select * into v_prev from reservation_deposits d
     where d.tenant_id = v_tenant and d.client_request_id = p_client_request_id;
    if found then
      if v_prev.amount <> round(coalesce(p_amount, 0), 2)
         or v_prev.method <> lower(btrim(coalesce(p_method, '')))
         or not exists (select 1 from stock_reservations r
                         where r.id = v_prev.reservation_id and r.store_id = p_store_id) then
        raise exception 'idempotency_key_mismatch';
      end if;
      return (select jsonb_build_object(
                'reservation_id', r.id, 'number', r.number, 'pickup_code', null,
                'expires_at', r.expires_at,
                'deposit', _reservation_deposit_json(v_prev, r.expires_at, true),
                'replayed', true)
                from stock_reservations r where r.id = v_prev.reservation_id);
    end if;
  end if;

  v_res := stock_reservation_create(
    p_store_id, p_items, p_customer_name, p_customer_id, p_customer_phone, p_customer_doc,
    'mostrador', p_expires_at, p_notes, null);

  v_dep := reservation_deposit_create(
    (v_res ->> 'id')::uuid, p_amount, p_method, p_client_request_id, p_reference, p_cash_shift_id, p_expires_at);

  return jsonb_build_object(
    'reservation_id', (v_res ->> 'id')::uuid, 'number', (v_res ->> 'number')::int,
    'pickup_code', v_res ->> 'pickup_code', 'expires_at', v_dep -> 'expires_at',
    'deposit', v_dep, 'replayed', false);
end;
$$;
revoke all on function stock_reservation_create_with_deposit(uuid, jsonb, text, numeric, text, uuid, uuid, text, text, timestamptz, text, text, uuid) from public, anon;
grant execute on function stock_reservation_create_with_deposit(uuid, jsonb, text, numeric, text, uuid, uuid, text, text, timestamptz, text, text, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- G) Devolver una seña
-- -----------------------------------------------------------------------------
-- Dueño o encargado, motivo obligatorio, desde SU turno abierto
-- (resolve_sale_shift); sale por el mismo medio ('expense' en efectivo,
-- 'deposit_out' en los otros). Vale con la reserva vigente, cancelada o
-- vencida: devuelve todo lo que queda de la seña.
create or replace function reservation_deposit_refund(
  p_deposit_id    uuid,
  p_reason        text,
  p_cash_shift_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_dep    reservation_deposits%rowtype;
  v_left   numeric;
  v_shift  uuid;
  v_store  uuid;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_status text;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if coalesce(stock_my_role(), '') not in ('owner', 'manager') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform assert_account_active(v_tenant);
  if v_reason is null or char_length(v_reason) < 3 then raise exception 'reason_required'; end if;

  select * into v_dep from reservation_deposits d
   where d.id = p_deposit_id and d.tenant_id = v_tenant
     for update;
  if not found then raise exception 'deposit_not_found'; end if;
  v_left := v_dep.amount - v_dep.applied_amount - v_dep.refunded_amount - v_dep.forfeited_amount;
  if v_dep.status <> 'held' or v_left <= 0 then raise exception 'deposit_not_refundable'; end if;

  select r.o_shift_id, r.o_store_id into v_shift, v_store
    from resolve_sale_shift(p_cash_shift_id, true) r;
  if v_shift is null then raise exception 'no_open_shift'; end if;

  v_status := _reservation_deposit_status(v_dep.amount, v_dep.applied_amount,
                                          v_dep.refunded_amount + v_left, v_dep.forfeited_amount);
  update reservation_deposits
     set refunded_amount = refunded_amount + v_left,
         status = v_status,
         refund_reason = left(v_reason, 300),
         refund_cash_shift_id = v_shift,
         refunded_by = auth.uid(),
         refunded_at = now()
   where id = v_dep.id;

  insert into cash_movements (tenant_id, cash_shift_id, type, amount, payment_method, reason, reference_id)
  values (v_tenant, v_shift, case when v_dep.method = 'cash' then 'expense' else 'deposit_out' end, v_left, v_dep.method,
          left('Devolución de seña: ' || v_reason, 200), v_dep.id);

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, reason,
                          before_data, after_data, store_id)
  values (v_tenant, auth.uid(), 'reservation_deposits', v_dep.id, 'reservation_deposit_refunded', v_reason,
          jsonb_build_object('status', v_dep.status, 'refunded_amount', v_dep.refunded_amount),
          jsonb_build_object('status', v_status, 'refunded_amount', v_dep.refunded_amount + v_left,
                             'refunded', v_left, 'cash_shift_id', v_shift,
                             'reservation_id', v_dep.reservation_id),
          v_store);
  return jsonb_build_object('deposit_id', v_dep.id, 'refunded', v_left, 'status', v_status);
end;
$$;
revoke all on function reservation_deposit_refund(uuid, text, uuid) from public, anon;
grant execute on function reservation_deposit_refund(uuid, text, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- H) Dar por perdida una seña
-- -----------------------------------------------------------------------------
-- Dueño o encargado, motivo obligatorio y sólo con la reserva cancelada o
-- vencida (mientras la mercadería está apartada, la seña no se pierde). La
-- plata ya entró a la caja al cobrarla: no hay movimiento nuevo.
create or replace function reservation_deposit_forfeit(p_deposit_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_dep    reservation_deposits%rowtype;
  v_res    text;
  v_left   numeric;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_status text;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if coalesce(stock_my_role(), '') not in ('owner', 'manager') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform assert_account_active(v_tenant);
  if v_reason is null or char_length(v_reason) < 3 then raise exception 'reason_required'; end if;

  select * into v_dep from reservation_deposits d
   where d.id = p_deposit_id and d.tenant_id = v_tenant
     for update;
  if not found then raise exception 'deposit_not_found'; end if;
  v_left := v_dep.amount - v_dep.applied_amount - v_dep.refunded_amount - v_dep.forfeited_amount;
  if v_dep.status <> 'held' or v_left <= 0 then raise exception 'deposit_not_forfeitable'; end if;

  perform stock_reservations_expire_due(v_tenant);
  select r.status into v_res from stock_reservations r where r.id = v_dep.reservation_id;
  if v_res is distinct from 'cancelada' and v_res is distinct from 'vencida' then
    raise exception 'reservation_still_active';
  end if;

  v_status := _reservation_deposit_status(v_dep.amount, v_dep.applied_amount,
                                          v_dep.refunded_amount, v_dep.forfeited_amount + v_left);
  update reservation_deposits
     set forfeited_amount = forfeited_amount + v_left,
         status = v_status,
         forfeit_reason = left(v_reason, 300),
         forfeited_by = auth.uid(),
         forfeited_at = now()
   where id = v_dep.id;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, reason,
                          before_data, after_data, store_id)
  values (v_tenant, auth.uid(), 'reservation_deposits', v_dep.id, 'reservation_deposit_forfeited', v_reason,
          jsonb_build_object('status', v_dep.status, 'forfeited_amount', v_dep.forfeited_amount),
          jsonb_build_object('status', v_status, 'forfeited_amount', v_dep.forfeited_amount + v_left,
                             'forfeited', v_left, 'reservation_id', v_dep.reservation_id,
                             'reservation_status', v_res),
          v_dep.store_id);
  return jsonb_build_object('deposit_id', v_dep.id, 'forfeited', v_left, 'status', v_status);
end;
$$;
revoke all on function reservation_deposit_forfeit(uuid, text) from public, anon;
grant execute on function reservation_deposit_forfeit(uuid, text) to authenticated;
