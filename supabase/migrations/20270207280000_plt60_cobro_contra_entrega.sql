-- =============================================================================
-- 20270207280000_plt60_cobro_contra_entrega  (F24 · H171 P1, PLT-60)
--
-- Cobro contra entrega en el reparto propio (ADR-161) con rendición de la hoja:
--
--   A) Lo que hay que cobrar: route_stop_dispatches.cod_amount se calcula al
--      sumar la entrega a la hoja (trigger) con el saldo abierto de la venta en
--      cuenta corriente (cargos, cuotas e intereses de esa venta), menos lo que
--      ya está a cobrar en otra parada abierta de la misma venta.
--   B) route_stop_collections: cada cobro del repartidor en una parada (monto,
--      medio, hora del teléfono, recibido). Idempotente por event_id (lo
--      genera el teléfono: la cola offline de ADR-161 puede mandarlo dos veces).
--      Queda "a_rendir" hasta que el encargado rinde la hoja.
--   C) RPC:
--        route_stop_collect(event_id, stop, amount, method, occurred_at?)  repartidor de la
--          hoja (o quien arma hojas). No cobra más que lo pendiente de la parada.
--        route_collections(route)  total, cobrado, pendiente y a rendir por
--          hoja y por parada (lectura, mismos permisos que route_detail).
--        route_settle(route, account)  el encargado rinde la hoja cerrada: un
--          recibo de cuenta corriente por cliente con account_collect_multi
--          (ADR-179) imputado a los cargos de las ventas de la hoja, y el
--          efectivo a una cuenta de Tesorería: la elegida o la cuenta "A rendir"
--          del chofer (se crea sola). Sin Tesorería en el plan, el efectivo
--          entra a la caja del turno de quien rinde (comportamiento de siempre
--          de account_collect_multi). Idempotente y auditada.
--   D) Redefinidas a partir de su definición vigente en el repo (marcadas con
--      PLT-60): account_collect_multi (20270117100000_h160_cobros; sin caja de
--      turno cuando la llama route_settle con Tesorería) y
--      acc_cc_payment_account (20261231100000_tesoreria_liquidaciones; el
--      efectivo rendido va a la cuenta contable de su cuenta de Tesorería).
--      Trigger nuevo: anular ese recibo deja el contra-movimiento en Tesorería.
--
-- Gating: reparto_propio (_logi_assert / _route_lock) para cobrar y rendir;
-- cuenta_corriente y el rol de cobro (owner, manager o cashier) los exige
-- account_collect_multi; el medio de pago, assert_payment_method_allowed.
-- No es una feature de plan nueva (H171 enriquece reparto_propio).
--
-- Seguridad: tenant_id + RLS con (select current_tenant_id()); escrituras sólo
-- por RPC SECURITY DEFINER; audit_logs en cobro y rendición. Sin
-- OR is_internal(). Compatible hacia atrás: columnas nuevas con default,
-- tabla y funciones nuevas; las redefinidas conservan firma y comportamiento
-- fuera del caso de la rendición.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Monto a cobrar por entrega y estado de rendición de la hoja.
-- -----------------------------------------------------------------------------
alter table route_stop_dispatches add column if not exists cod_amount numeric(14,2) not null default 0;
alter table route_stop_dispatches drop constraint if exists route_stop_dispatches_cod_amount_check;
alter table route_stop_dispatches add constraint route_stop_dispatches_cod_amount_check check (cod_amount >= 0);
comment on column route_stop_dispatches.cod_amount is
  'PLT-60 (H171): a cobrar contra entrega, calculado al sumar la entrega a la hoja (saldo de la venta en cuenta corriente).';

alter table delivery_routes add column if not exists settled_at timestamptz;
alter table delivery_routes add column if not exists settled_by uuid references public.users(id) on delete set null;
alter table delivery_routes add column if not exists settlement jsonb;
alter table delivery_routes drop constraint if exists delivery_routes_settlement_check;
alter table delivery_routes add constraint delivery_routes_settlement_check
  check (settlement is null or jsonb_typeof(settlement) = 'object');
create index if not exists delivery_routes_settled_by_idx on delivery_routes (settled_by) where settled_by is not null;
comment on column delivery_routes.settled_at is 'PLT-60 (H171): cuándo el encargado rindió la hoja (route_settle).';

-- Cuenta "A rendir" del chofer: una por persona y negocio, de sistema.
alter table treasury_accounts add column if not exists holder_user_id uuid references public.users(id) on delete set null;
create unique index if not exists treasury_accounts_holder_uidx
  on treasury_accounts (tenant_id, holder_user_id)
  where holder_user_id is not null and is_system and deleted_at is null;
create index if not exists treasury_accounts_holder_idx on treasury_accounts (holder_user_id) where holder_user_id is not null;
comment on column treasury_accounts.holder_user_id is
  'PLT-60 (H171): persona que tiene el efectivo (cuenta "A rendir" del chofer, de sistema).';

create or replace function trg_route_stop_dispatches_cod()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sale  uuid;
  v_cust  uuid;
  v_open  numeric;
  v_taken numeric;
begin
  select d.sale_id, s.customer_id into v_sale, v_cust
    from dispatches d
    join sales s on s.id = d.sale_id
   where d.id = new.dispatch_id and d.tenant_id = new.tenant_id;
  if v_cust is null then
    new.cod_amount := 0;
    return new;
  end if;
  select coalesce(sum(od.open_amount), 0) into v_open
    from account_open_debits(new.tenant_id, v_cust) od
   where od.sale_id = v_sale;
  -- Lo cobrado y sin rendir al cliente (en cualquier hoja) todavía no bajó su
  -- deuda: no se vuelve a pedir.
  v_open := v_open - coalesce((select sum(c.amount) from route_stop_collections c
                                where c.tenant_id = new.tenant_id and c.customer_id = v_cust
                                  and c.status = 'a_rendir'), 0);
  -- Lo que ya está a cobrar en otra parada abierta de la misma venta (partes).
  select coalesce(sum(x.cod_amount), 0) into v_taken
    from route_stop_dispatches x
    join dispatches d on d.id = x.dispatch_id
   where x.tenant_id = new.tenant_id and x.outcome = 'pendiente' and d.sale_id = v_sale;
  new.cod_amount := greatest(0, round(v_open - v_taken, 2));
  return new;
end;
$$;
revoke all on function trg_route_stop_dispatches_cod() from public, anon, authenticated;

drop trigger if exists route_stop_dispatches_cod on route_stop_dispatches;
create trigger route_stop_dispatches_cod
  before insert on route_stop_dispatches
  for each row execute function trg_route_stop_dispatches_cod();

-- -----------------------------------------------------------------------------
-- B) Cobros en la parada.
-- -----------------------------------------------------------------------------
create table if not exists route_stop_collections (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null default current_tenant_id() references tenants(id) on delete cascade,
  route_id      uuid not null references delivery_routes(id) on delete cascade,
  stop_id       uuid not null references route_stops(id) on delete cascade,
  customer_id   uuid not null references customers(id),
  event_id      uuid not null,
  amount        numeric(14,2) not null check (amount > 0),
  method        text not null check (method in ('cash', 'transfer', 'debit', 'credit', 'qr')),
  status        text not null default 'a_rendir' check (status in ('a_rendir', 'rendido')),
  collected_at  timestamptz not null,
  received_at   timestamptz not null default now(),
  collected_by  uuid references public.users(id) on delete set null,
  device_id     text check (device_id is null or char_length(device_id) <= 80),
  settled_at    timestamptz,
  settled_by    uuid references public.users(id) on delete set null,
  cc_receipt_id uuid references customer_account_movements(id) on delete set null,
  created_at    timestamptz not null default now(),
  constraint route_stop_collections_event_key unique (event_id),
  constraint route_stop_collections_settled_check check ((status = 'rendido') = (settled_at is not null))
);
comment on table route_stop_collections is
  'PLT-60 (H171): cobro contra entrega en una parada. event_id lo genera el teléfono (idempotente para la cola offline). a_rendir hasta route_settle.';
create index if not exists route_stop_collections_route_idx on route_stop_collections (route_id, status);
create index if not exists route_stop_collections_stop_idx on route_stop_collections (stop_id);
create index if not exists route_stop_collections_tenant_idx on route_stop_collections (tenant_id, received_at desc);
create index if not exists route_stop_collections_customer_idx on route_stop_collections (customer_id);
create index if not exists route_stop_collections_collected_by_idx on route_stop_collections (collected_by) where collected_by is not null;
create index if not exists route_stop_collections_settled_by_idx on route_stop_collections (settled_by) where settled_by is not null;
create index if not exists route_stop_collections_receipt_idx on route_stop_collections (cc_receipt_id) where cc_receipt_id is not null;

alter table route_stop_collections enable row level security;
revoke all on route_stop_collections from anon, authenticated;
grant select on route_stop_collections to authenticated;

drop policy if exists route_stop_collections_select on route_stop_collections;
-- Un Repartidor ve sólo los cobros de sus hojas aunque su rol base vea logística.
create policy route_stop_collections_select on route_stop_collections
  for select using (tenant_id = (select current_tenant_id())
                    and (((select has_capability('logistics.view')) and not (select is_driver_member()))
                         or route_is_mine(route_id)));

-- Pendiente de cobro de una parada: lo de sus entregas vigentes menos lo cobrado.
create or replace function _route_stop_cod_pending(p_stop uuid)
returns numeric
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select greatest(0, round(
           coalesce((select sum(x.cod_amount) from route_stop_dispatches x
                      where x.stop_id = p_stop and x.outcome in ('pendiente', 'entregado', 'parcial')), 0)
         - coalesce((select sum(c.amount) from route_stop_collections c where c.stop_id = p_stop), 0), 2));
$$;
revoke all on function _route_stop_cod_pending(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- C) RPC.
-- -----------------------------------------------------------------------------
-- El repartidor (o acompañante) de la hoja cobra en la parada. Idempotente por
-- p_event_id: el mismo id devuelve lo guardado sin cobrar dos veces.
create or replace function public.route_stop_collect(p_event_id uuid, p_stop uuid, p_amount numeric, p_method text,
                                                     p_occurred_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := _logi_assert(null);
  v_stop    route_stops;
  v_r       delivery_routes;
  v_old     route_stop_collections;
  v_row     route_stop_collections;
  v_method  text := lower(btrim(coalesce(p_method, '')));
  v_amt     numeric;
  v_pending numeric;
  -- Hora del teléfono, sin futuro ni más de 7 días atrás (como delivery_events).
  v_at      timestamptz := least(coalesce(p_occurred_at, now()), now());
begin
  if v_at < now() - interval '7 days' then
    v_at := now();
  end if;
  if p_event_id is null then
    raise exception 'invalid_event';
  end if;
  select * into v_stop from route_stops where id = p_stop and tenant_id = v_tenant and deleted_at is null;
  if v_stop.id is null then
    raise exception 'stop_not_found';
  end if;
  -- Bloquea la hoja: los cobros de una hoja (y su rendición) van en fila.
  v_r := _route_lock(v_stop.route_id, 'driver');

  select * into v_old from route_stop_collections where event_id = p_event_id;
  if v_old.id is not null then
    if v_old.tenant_id <> v_tenant or v_old.stop_id <> v_stop.id then
      raise exception 'invalid_event';
    end if;
    return jsonb_build_object('ok', true, 'duplicate', true, 'id', v_old.id, 'amount', v_old.amount,
                              'method', v_old.method, 'pending', _route_stop_cod_pending(v_stop.id));
  end if;

  if v_r.settled_at is not null then
    raise exception 'route_settled';
  end if;
  if v_r.status not in ('en_curso', 'cerrada') then
    raise exception 'route_not_started';
  end if;
  if v_stop.status in ('no_entregada', 'saltada') then
    raise exception 'stop_closed';
  end if;
  if v_method not in ('cash', 'transfer', 'debit', 'credit', 'qr') then
    raise exception 'invalid_method';
  end if;
  perform assert_payment_method_allowed(v_method, v_tenant);
  v_amt := round(p_amount, 2);
  if v_amt is null or v_amt <= 0 or v_amt > 100000000000 then
    raise exception 'invalid_amount';
  end if;
  if v_stop.customer_id is null then
    raise exception 'nothing_to_collect';
  end if;
  -- Cobros del mismo cliente en otras hojas van en fila (tope compartido).
  perform pg_advisory_xact_lock(hashtext('route_cod_customer:' || v_stop.customer_id::text));
  v_pending := _route_stop_cod_pending(v_stop.id);
  -- Tope: la deuda abierta hoy de las ventas de la parada menos lo cobrado y
  -- sin rendir al cliente (pagó en el mostrador, se anuló el cargo o ya se
  -- cobró en otra hoja).
  v_pending := least(v_pending, greatest(0, round(
      coalesce((select sum(od.open_amount)
                  from account_open_debits(v_tenant, v_stop.customer_id) od
                 where od.sale_id in (select d.sale_id from route_stop_dispatches x
                                       join dispatches d on d.id = x.dispatch_id
                                      where x.stop_id = v_stop.id and x.outcome in ('pendiente', 'entregado', 'parcial'))), 0)
    - coalesce((select sum(c.amount) from route_stop_collections c
                 where c.tenant_id = v_tenant and c.customer_id = v_stop.customer_id and c.status = 'a_rendir'), 0), 2)));
  if v_pending <= 0 then
    raise exception 'nothing_to_collect';
  end if;
  if v_amt > v_pending then
    raise exception 'amount_exceeds_pending' using detail = 'pending:' || v_pending;
  end if;

  insert into route_stop_collections (tenant_id, route_id, stop_id, customer_id, event_id, amount, method,
                                      collected_at, collected_by)
  values (v_tenant, v_r.id, v_stop.id, v_stop.customer_id, p_event_id, v_amt, v_method, v_at, auth.uid())
  returning * into v_row;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
  values (v_tenant, auth.uid(), 'delivery_routes', v_r.id, 'route_stop_collected',
          jsonb_build_object('stop_id', v_stop.id, 'collection_id', v_row.id, 'event_id', p_event_id,
                             'customer_id', v_stop.customer_id, 'amount', v_amt, 'method', v_method,
                             'pending_before', v_pending), v_r.store_id);

  return jsonb_build_object('ok', true, 'duplicate', false, 'id', v_row.id, 'amount', v_amt, 'method', v_method,
                            'pending', round(v_pending - v_amt, 2));
end;
$$;
revoke all on function public.route_stop_collect(uuid, uuid, numeric, text, timestamptz) from public, anon;
grant execute on function public.route_stop_collect(uuid, uuid, numeric, text, timestamptz) to authenticated;

-- Total, cobrado, pendiente y a rendir de la hoja y de cada parada.
create or replace function public.route_collections(p_route uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_r      delivery_routes;
  v_out    jsonb;
begin
  select * into v_r from delivery_routes where id = p_route and tenant_id = v_tenant and deleted_at is null;
  if v_r.id is null then
    raise exception 'route_not_found';
  end if;
  -- Un Repartidor sólo ve las hojas propias (aunque su rol base vea logística).
  -- coalesce: sin acompañante la comparación da null y el if no cortaría.
  if not coalesce(((v_r.driver_user_id = auth.uid() or v_r.helper_user_id = auth.uid())
                   and member_has_capability(v_tenant, 'logistics.deliver'))
                  or (member_has_capability(v_tenant, 'logistics.view') and not is_driver_member()), false) then
    raise exception 'forbidden_capability' using errcode = '42501', detail = 'capability:logistics.view';
  end if;
  with st as (
    select s.id, s.seq,
           coalesce((select sum(x.cod_amount) from route_stop_dispatches x
                      where x.stop_id = s.id and x.outcome in ('pendiente', 'entregado', 'parcial')), 0) as due,
           coalesce((select sum(c.amount) from route_stop_collections c where c.stop_id = s.id), 0) as collected
      from route_stops s
     where s.route_id = v_r.id and s.deleted_at is null
  )
  select jsonb_build_object(
           'route_id', v_r.id,
           'status', v_r.status,
           'settled_at', v_r.settled_at,
           'settlement', v_r.settlement,
           'total', coalesce(round(sum(st.due), 2), 0),
           'collected', coalesce(round(sum(st.collected), 2), 0),
           'pending', coalesce(round(sum(greatest(st.due - st.collected, 0)), 2), 0),
           'stops', coalesce(jsonb_agg(jsonb_build_object(
                      'stop_id', st.id, 'seq', st.seq, 'due', round(st.due, 2), 'collected', round(st.collected, 2),
                      'pending', round(greatest(st.due - st.collected, 0), 2)) order by st.seq), '[]'::jsonb))
    into v_out
    from st;
  return v_out || jsonb_build_object(
    'to_settle', (select coalesce(round(sum(c.amount), 2), 0) from route_stop_collections c
                   where c.route_id = v_r.id and c.status = 'a_rendir'),
    'by_method', (select coalesce(jsonb_object_agg(m.method, m.total), '{}'::jsonb)
                    from (select c.method, round(sum(c.amount), 2) as total from route_stop_collections c
                           where c.route_id = v_r.id group by c.method) m),
    'collections', (select coalesce(jsonb_agg(jsonb_build_object(
                             'id', c.id, 'event_id', c.event_id, 'stop_id', c.stop_id, 'amount', c.amount,
                             'method', c.method, 'status', c.status, 'collected_at', c.collected_at)
                           order by c.collected_at, c.id), '[]'::jsonb)
                      from route_stop_collections c where c.route_id = v_r.id));
end;
$$;
revoke all on function public.route_collections(uuid) from public, anon;
grant execute on function public.route_collections(uuid) to authenticated;

-- Cuenta de Tesorería "A rendir" del chofer de la hoja (se crea la primera vez).
create or replace function _route_driver_treasury_account(p_tenant uuid, p_user uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id   uuid;
  v_name text;
begin
  if p_user is null then
    raise exception 'route_needs_driver';
  end if;
  perform pg_advisory_xact_lock(hashtext('route_driver_treasury:' || p_tenant::text || ':' || p_user::text));
  select id into v_id from treasury_accounts
   where tenant_id = p_tenant and holder_user_id = p_user and is_system and kind = 'cash' and deleted_at is null
   limit 1;
  if v_id is not null then
    return v_id;
  end if;
  select coalesce(nullif(tu.display_name, ''), nullif(u.full_name, ''), u.email, 'repartidor') into v_name
    from public.users u
    left join tenant_users tu on tu.user_id = u.id and tu.tenant_id = p_tenant
   where u.id = p_user;
  insert into treasury_accounts (tenant_id, kind, name, currency, opening_balance, opening_date, is_system,
                                 holder_user_id, notes, created_by)
  values (p_tenant, 'cash', left('A rendir · ' || coalesce(v_name, 'repartidor'), 80), 'ARS', 0, acc_ar_date(now()),
          true, p_user,
          'Efectivo cobrado en el reparto (H171). Pasalo a la caja general o al banco con una transferencia entre cuentas.',
          auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function _route_driver_treasury_account(uuid, uuid) from public, anon, authenticated;

-- El encargado rinde una hoja cerrada: por cada cliente con cobros a rendir,
-- un recibo de cuenta corriente (account_collect_multi, una línea por medio)
-- imputado primero a los cargos de las ventas de la hoja; el efectivo a la
-- cuenta de Tesorería elegida (p_account) o a la "A rendir" del chofer. Sin
-- Tesorería en el plan, account_collect_multi lo pasa por la caja del turno.
create or replace function public.route_settle(p_route uuid, p_account uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_r       delivery_routes := _route_lock(p_route, 'manage');
  v_tes     boolean;
  v_dest    uuid;
  v_dest_nm text;
  v_cash    numeric;
  c         record;
  od        record;
  v_lines   jsonb;
  v_alloc   jsonb;
  v_left    numeric;
  v_take    numeric;
  v_key     text;
  v_res     jsonb;
  v_main    uuid;
  v_out     jsonb := '[]'::jsonb;
  v_total   numeric := 0;
  v_summary jsonb;
  l         record;
begin
  if v_r.settled_at is not null then
    return jsonb_build_object('ok', true, 'duplicate', true, 'settlement', v_r.settlement);
  end if;
  if v_r.status <> 'cerrada' then
    raise exception 'route_not_closed';
  end if;
  v_tes := tenant_has_feature_for(v_r.tenant_id, 'tesoreria');
  if p_account is not null then
    if not v_tes then
      raise exception 'feature_not_in_plan: tesoreria' using errcode = 'check_violation';
    end if;
    select ta.id, ta.name into v_dest, v_dest_nm from treasury_accounts ta
     where ta.id = p_account and ta.tenant_id = v_r.tenant_id and ta.deleted_at is null and ta.is_active
       and ta.kind in ('cash', 'bank') and ta.currency = 'ARS' and ta.opening_date <= acc_ar_date(now())
       and (ta.holder_user_id is null or ta.holder_user_id = v_r.driver_user_id);
    if v_dest is null then
      raise exception 'treasury_account_not_found';
    end if;
  end if;
  select coalesce(sum(amount), 0) into v_cash from route_stop_collections
   where route_id = v_r.id and status = 'a_rendir' and method = 'cash';
  if v_tes and v_dest is null and v_cash > 0 then
    v_dest := _route_driver_treasury_account(v_r.tenant_id, v_r.driver_user_id);
    select name into v_dest_nm from treasury_accounts where id = v_dest;
  end if;

  for c in
    select x.customer_id, round(sum(x.amount), 2) as total, min(x.collected_at) as first_at
      from route_stop_collections x
     where x.route_id = v_r.id and x.status = 'a_rendir'
     group by x.customer_id
     order by min(x.collected_at), x.customer_id
  loop
    select jsonb_agg(jsonb_build_object('method', m.method, 'amount', m.total) order by m.method)
      into v_lines
      from (select x.method, round(sum(x.amount), 2) as total
              from route_stop_collections x
             where x.route_id = v_r.id and x.status = 'a_rendir' and x.customer_id = c.customer_id
             group by x.method) m;

    -- Imputación: primero los cargos abiertos de las ventas de esta hoja.
    v_alloc := '[]'::jsonb;
    v_left := c.total;
    for od in
      select d.id, d.open_amount
        from account_open_debits(v_r.tenant_id, c.customer_id) d
       where d.sale_id in (select dp.sale_id
                             from route_stop_dispatches x
                             join route_stops s on s.id = x.stop_id
                             join dispatches dp on dp.id = x.dispatch_id
                            where x.route_id = v_r.id and s.customer_id = c.customer_id and x.cod_amount > 0)
       order by d.due_date nulls last, d.created_at, d.id
    loop
      exit when v_left <= 0;
      v_take := least(od.open_amount, v_left);
      continue when v_take <= 0;
      v_alloc := v_alloc || jsonb_build_object('id', od.id, 'amount', v_take);
      v_left := round(v_left - v_take, 2);
    end loop;

    v_key := 'route_settle:' || v_r.id::text || ':' || c.customer_id::text;
    -- Con Tesorería, el recibo no toca la caja del turno (ver account_collect_multi).
    if v_tes then
      perform set_config('ninja.route_settle', 'on', true);
    end if;
    v_res := account_collect_multi(c.customer_id, v_lines, c.total, v_alloc, v_key,
                                   'Rendición de la hoja de ruta N° ' || v_r.number);
    perform set_config('ninja.route_settle', '', true);

    select id into v_main from customer_account_movements
     where tenant_id = v_r.tenant_id and idempotency_key = v_key;

    if v_tes and v_dest is not null then
      for l in
        select m.id, round(-m.delta, 2) as amount, m.receipt_no
          from customer_account_movements m
         where (m.id = v_main or m.receipt_parent_id = v_main)
           and m.kind = 'payment' and m.method = 'cash' and m.voided_at is null
      loop
        insert into treasury_movements (tenant_id, account_id, movement_date, amount, type, description,
                                        reference_type, reference_id, created_by)
        values (v_r.tenant_id, v_dest, acc_ar_date(now()), l.amount, 'cc_collection',
                left('Cobro en reparto · hoja N° ' || v_r.number
                     || coalesce(' · recibo #' || (select receipt_no from customer_account_movements where id = v_main), ''), 300),
                'cc_movement', l.id, auth.uid())
        on conflict do nothing;
      end loop;
    end if;

    update route_stop_collections
       set status = 'rendido', settled_at = now(), settled_by = auth.uid(), cc_receipt_id = v_main
     where route_id = v_r.id and status = 'a_rendir' and customer_id = c.customer_id;

    v_total := v_total + c.total;
    v_out := v_out || jsonb_build_object('customer_id', c.customer_id, 'receipt_id', v_main,
                                         'receipt_no', v_res ->> 'receipt_no', 'amount', c.total, 'lines', v_lines);
  end loop;

  v_summary := jsonb_build_object(
    'total', round(v_total, 2),
    'cash', round(v_cash, 2),
    'receipts', v_out,
    'cash_to', case when v_cash <= 0 then null
                    when v_tes then 'tesoreria'
                    else 'caja' end,
    'treasury_account_id', v_dest,
    'treasury_account_name', v_dest_nm);
  update delivery_routes set settled_at = now(), settled_by = auth.uid(), settlement = v_summary where id = v_r.id;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
  values (v_r.tenant_id, auth.uid(), 'delivery_routes', v_r.id, 'route_settled',
          v_summary || jsonb_build_object('number', v_r.number, 'driver_user_id', v_r.driver_user_id), v_r.store_id);
  return jsonb_build_object('ok', true, 'duplicate', false, 'settlement', v_summary);
end;
$$;
revoke all on function public.route_settle(uuid, uuid) from public, anon;
grant execute on function public.route_settle(uuid, uuid) to authenticated;

-- Anular un recibo rendido en efectivo deja el contra-movimiento en su cuenta
-- de Tesorería (la transferencia ya lo hace treasury_sync_cc_payment).
create or replace function trg_cam_route_cash_void()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into treasury_movements (tenant_id, account_id, movement_date, amount, type, description,
                                  reference_type, reference_id, counterpart_id, created_by)
  select new.tenant_id, c.account_id, greatest(acc_ar_date(coalesce(new.voided_at, now())), c.movement_date), -c.amount,
         'cc_collection_void', left('Anulación del ' || lower(left(coalesce(c.description, 'cobro'), 1))
                                    || substr(coalesce(c.description, 'cobro'), 2), 300),
         'cc_movement', new.id, c.id, auth.uid()
    from treasury_movements c
   where c.reference_id = new.id and c.type = 'cc_collection' and c.tenant_id = new.tenant_id
     and not exists (select 1 from treasury_movements v where v.reference_id = new.id and v.type = 'cc_collection_void')
  on conflict do nothing;
  return null;
end;
$$;
revoke all on function trg_cam_route_cash_void() from public, anon, authenticated;

drop trigger if exists cam_route_cash_void on customer_account_movements;
create trigger cam_route_cash_void
  after update of voided_at on customer_account_movements
  for each row when (new.kind = 'payment' and new.method = 'cash'
                     and old.voided_at is null and new.voided_at is not null)
  execute function trg_cam_route_cash_void();

-- -----------------------------------------------------------------------------
-- D) Redefinidas (definición vigente del repo + cambios marcados PLT-60).
-- -----------------------------------------------------------------------------
-- account_collect_multi: definición de 20270117100000_h160_cobros. PLT-60:
-- con ninja.route_settle = 'on' (sólo lo prende route_settle, local a la
-- transacción) no busca ni exige caja de turno; el efectivo lo asienta
-- route_settle en Tesorería.
create or replace function account_collect_multi(p_customer_id uuid, p_lines jsonb, p_total numeric default null,
                                                 p_allocations jsonb default null, p_idempotency_key text default null,
                                                 p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant   uuid;
  v_role     text;
  v_cust     customers%rowtype;
  v_key      text := nullif(btrim(coalesce(p_idempotency_key, '')), '');
  v_note     text := nullif(btrim(left(coalesce(p_note, ''), 300)), '');
  v_existing uuid;
  v_shift    uuid;
  v_receipt  bigint;
  v_main     uuid;
  v_id       uuid;
  v_n        int;
  v_sum      numeric := 0;
  v_total    numeric;
  v_diff     numeric;
  v_tol      numeric;
  v_has_cash boolean := false;
  v_has_ret  boolean := false;
  v_kind     text;
  v_method   text;
  v_amt      numeric;
  v_ta       uuid;
  v_c        jsonb;
  v_cuit     text;
  v_pd       date;
  v_tax      text;
  v_today    date := acc_ar_date(now());
  v_credits  uuid[] := '{}';
  v_out      jsonb := '[]'::jsonb;
  v_alloc    numeric := 0;
  v_open     numeric;
  v_left     numeric;
  v_cap      numeric;
  v_take     numeric;
  v_label    text;
  l          record;
  a          record;
  i          int;
begin
  v_tenant := account_assert('cuenta_corriente');
  perform assert_account_active(v_tenant);
  v_role := account_my_role();
  if coalesce(v_role, '') not in ('owner', 'manager', 'cashier') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'receipt_lines_required';
  end if;
  v_n := jsonb_array_length(p_lines);
  if v_n > 20 then
    raise exception 'receipt_too_many_lines';
  end if;

  -- Validación de todas las líneas antes de escribir.
  for l in select x from jsonb_array_elements(p_lines) x loop
    if jsonb_typeof(l.x) <> 'object' then
      raise exception 'invalid_line';
    end if;
    v_kind := coalesce(nullif(l.x ->> 'kind', ''), 'payment');
    begin
      v_amt := round(coalesce((nullif(l.x ->> 'amount', ''))::numeric, 0), 2);
    exception when others then
      raise exception 'invalid_amount';
    end;
    if v_amt <= 0 or v_amt > 100000000000 then
      raise exception 'invalid_amount';
    end if;
    if v_kind = 'payment' then
      v_method := lower(coalesce(l.x ->> 'method', ''));
      if v_method not in ('cash', 'debit', 'credit', 'transfer', 'qr', 'other', 'cheque', 'echeq') then
        raise exception 'invalid_method';
      end if;
      -- cheque / echeq -> feature tesoreria (payment_method_plan_key).
      perform assert_payment_method_allowed(v_method, v_tenant);
      if v_method = 'cash' then
        v_has_cash := true;
      end if;
      if v_method in ('cheque', 'echeq') then
        v_c := l.x -> 'cheque';
        if v_c is null or jsonb_typeof(v_c) <> 'object' or nullif(btrim(coalesce(v_c ->> 'number', '')), '') is null
           or char_length(btrim(v_c ->> 'number')) > 30 then
          raise exception 'cheque_data_required';
        end if;
        begin
          v_pd := (nullif(v_c ->> 'payment_date', ''))::date;
          perform (nullif(v_c ->> 'issue_date', ''))::date;
        exception when others then
          raise exception 'cheque_invalid_date';
        end;
        if v_pd is null then
          raise exception 'payment_date_required';
        end if;
        v_cuit := nullif(regexp_replace(coalesce(v_c ->> 'drawer_cuit', ''), '\D', '', 'g'), '');
        if v_cuit is not null and not cuit_is_valid(v_cuit) then
          raise exception 'invalid_cuit';
        end if;
      end if;
    elsif v_kind = 'retention' then
      v_tax := lower(coalesce(l.x ->> 'tax', ''));
      if v_tax not in ('iibb', 'iva', 'ganancias', 'suss') then
        raise exception 'suffered_invalid_tax';
      end if;
      if v_tax = 'iibb' and nullif(l.x ->> 'jurisdiction', '') is null then
        raise exception 'suffered_jurisdiction_required';
      end if;
      v_has_ret := true;
    else
      raise exception 'invalid_line';
    end if;
    v_sum := v_sum + v_amt;
  end loop;
  if v_has_ret and v_role not in ('owner', 'manager') then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  v_total := round(coalesce(p_total, v_sum), 2);
  if v_total <= 0 then
    raise exception 'invalid_amount';
  end if;
  v_diff := round(v_total - v_sum, 2);
  select ps.receipt_rounding_tolerance into v_tol from pos_settings ps where ps.tenant_id = v_tenant;
  v_tol := coalesce(v_tol, 10);
  if abs(v_diff) > v_tol then
    raise exception 'receipt_mismatch';
  end if;

  select * into v_cust from customers
   where id = p_customer_id and tenant_id = v_tenant and deleted_at is null
   for update;
  if not found then
    raise exception 'customer_not_found';
  end if;

  -- Idempotencia (después del lock: el segundo intento espera y ve el primero).
  if v_key is not null then
    select id into v_existing from customer_account_movements
     where tenant_id = v_tenant and idempotency_key = v_key;
    if v_existing is not null then
      return account_receipt_result(v_existing) || jsonb_build_object('idempotent', true);
    end if;
  end if;

  -- PLT-60 (H171): la rendición de una hoja de ruta con Tesorería no usa la
  -- caja del turno; el efectivo lo asienta route_settle en Tesorería. Sólo
  -- route_settle prende ninja.route_settle (local a la transacción).
  if coalesce(current_setting('ninja.route_settle', true), '') = 'on' then
    v_shift := null;
  else
    v_shift := account_open_shift(v_tenant);
    if v_shift is null and (v_role = 'cashier' or v_has_cash) then
      raise exception 'no_open_shift';
    end if;
  end if;
  -- /PLT-60

  perform pg_advisory_xact_lock(hashtext('account_receipt:' || v_tenant::text));
  select coalesce(max(receipt_no), 0) + 1 into v_receipt
    from customer_account_movements where tenant_id = v_tenant;

  -- Primero los medios y después las retenciones; la primera línea es la
  -- principal (número de recibo, clave de idempotencia y nota).
  for l in
    select x, ord from jsonb_array_elements(p_lines) with ordinality t(x, ord)
     order by (coalesce(nullif(x ->> 'kind', ''), 'payment') = 'retention'), ord
  loop
    v_kind := coalesce(nullif(l.x ->> 'kind', ''), 'payment');
    v_amt := round((l.x ->> 'amount')::numeric, 2);
    v_method := case when v_kind = 'retention' then 'retention' else lower(l.x ->> 'method') end;
    v_ta := null;
    if v_method = 'transfer' and nullif(l.x ->> 'transfer_account_id', '') is not null then
      select t.id into v_ta from transfer_accounts t
       where t.id::text = l.x ->> 'transfer_account_id' and t.tenant_id = v_tenant and t.deleted_at is null;
      if v_ta is null then
        raise exception 'transfer_account_not_found';
      end if;
    end if;
    v_label := case v_method
                 when 'cash' then 'efectivo' when 'debit' then 'débito' when 'credit' then 'crédito'
                 when 'transfer' then 'transferencia' when 'qr' then 'QR' when 'cheque' then 'cheque'
                 when 'echeq' then 'e-cheq' when 'retention' then 'retención ' || upper(l.x ->> 'tax')
                 else 'otro' end;

    insert into customer_account_movements
      (tenant_id, customer_id, kind, delta, reason, method, cash_shift_id, receipt_no,
       idempotency_key, note, created_by, transfer_account_id, receipt_parent_id)
    values
      (v_tenant, v_cust.id, 'payment', -v_amt,
       'Cobro recibo #' || v_receipt || case when v_n > 1 then ' · ' || v_label else '' end,
       v_method,
       case when v_kind = 'retention' then null else v_shift end,
       case when v_main is null then v_receipt end,
       case when v_main is null then v_key end,
       case when v_main is null then v_note
            else nullif(btrim(left(coalesce(l.x ->> 'reference', ''), 120)), '') end,
       auth.uid(), v_ta, v_main)
    returning id into v_id;
    if v_main is null then
      v_main := v_id;
    end if;
    v_credits := v_credits || v_id;

    if v_method in ('cheque', 'echeq') then
      v_c := l.x -> 'cheque';
      insert into cheques (tenant_id, kind, is_echeq, number, bank_name, issue_date, payment_date, amount,
                           drawer_name, drawer_cuit, status, received_from_customer_id, received_from,
                           cc_movement_id, notes, created_by)
      values (v_tenant, 'third_party', v_method = 'echeq', btrim(v_c ->> 'number'),
              nullif(btrim(left(coalesce(v_c ->> 'bank_name', ''), 80)), ''),
              (nullif(v_c ->> 'issue_date', ''))::date, (v_c ->> 'payment_date')::date, v_amt,
              nullif(btrim(left(coalesce(v_c ->> 'drawer_name', ''), 120)), ''),
              nullif(regexp_replace(coalesce(v_c ->> 'drawer_cuit', ''), '\D', '', 'g'), ''),
              'en_cartera', v_cust.id, left(v_cust.name, 120), v_id,
              'Recibo de cuenta corriente #' || v_receipt, auth.uid());
    end if;

    if v_kind = 'retention' then
      -- Misma validación y permisos que el alta manual (taxes.manage y la
      -- feature percepciones_retenciones).
      perform tax_suffered_register(jsonb_build_object(
        'tax', lower(l.x ->> 'tax'),
        'kind', 'retencion',
        'regime', 'general',
        'jurisdiction', nullif(l.x ->> 'jurisdiction', ''),
        'origin', 'cliente',
        'operation_date', v_today,
        'amount', v_amt,
        'certificate', nullif(btrim(coalesce(l.x ->> 'certificate', '')), ''),
        'agent_cuit', nullif(regexp_replace(coalesce(l.x ->> 'agent_cuit', ''), '\D', '', 'g'), ''),
        'agent_name', left(v_cust.name, 120),
        'cc_movement_id', v_id,
        'notes', 'Recibo de cuenta corriente #' || v_receipt));
    elsif v_shift is not null then
      insert into cash_movements (tenant_id, cash_shift_id, type, amount, payment_method, reason, reference_id, created_by)
      values (v_tenant, v_shift,
              case when v_method = 'cash' then 'income' else 'account_payment' end,
              v_amt, v_method,
              'Cobro cuenta corriente · recibo #' || v_receipt || ' · ' || v_cust.name,
              v_id, auth.uid());
    end if;
    v_out := v_out || jsonb_build_object('id', v_id, 'method', v_method, 'amount', v_amt);
  end loop;

  -- Ajuste por redondeo: de menos, a favor del cliente; de más, en contra.
  if v_diff <> 0 then
    insert into customer_account_movements
      (tenant_id, customer_id, kind, delta, reason, method, due_date, note, created_by, receipt_parent_id)
    values
      (v_tenant, v_cust.id, case when v_diff > 0 then 'adjust_credit' else 'adjust_debit' end, -v_diff,
       'Redondeo recibo #' || v_receipt, 'rounding', case when v_diff < 0 then v_today end, null,
       auth.uid(), v_main)
    returning id into v_id;
    if v_diff > 0 then
      v_credits := v_credits || v_id;
    end if;
  end if;

  -- Imputación elegida, repartida entre las líneas del recibo en orden.
  if p_allocations is not null and jsonb_typeof(p_allocations) = 'array' then
    for a in
      select (x ->> 'id')::uuid as id, round((x ->> 'amount')::numeric, 2) as amount
        from jsonb_array_elements(p_allocations) x
    loop
      continue when coalesce(a.amount, 0) <= 0;
      select od.open_amount into v_open from account_open_debits(v_tenant, v_cust.id) od where od.id = a.id;
      if v_open is null then
        raise exception 'allocation_unknown_item';
      end if;
      if a.amount > v_open then
        raise exception 'allocation_exceeds_open';
      end if;
      if v_alloc + a.amount > v_total then
        raise exception 'allocation_exceeds_payment';
      end if;
      v_left := a.amount;
      for i in 1 .. coalesce(array_length(v_credits, 1), 0) loop
        exit when v_left <= 0;
        select round(-m.delta - coalesce((select sum(x.amount) from customer_account_allocations x
                                           where x.payment_id = m.id and x.released_at is null), 0), 2)
          into v_cap
          from customer_account_movements m where m.id = v_credits[i];
        continue when coalesce(v_cap, 0) <= 0;
        v_take := least(v_cap, v_left);
        insert into customer_account_allocations (tenant_id, payment_id, charge_id, amount, created_by)
        values (v_tenant, v_credits[i], a.id, v_take, auth.uid());
        v_left := v_left - v_take;
      end loop;
      if v_left > 0 then
        raise exception 'allocation_exceeds_payment';
      end if;
      v_alloc := v_alloc + a.amount;
    end loop;
  end if;

  -- El resto (y cualquier anticipo previo) por el orden por defecto.
  perform account_reconcile(v_cust.id);

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'customer_account_movements', v_main, 'account_collect_multi',
          jsonb_build_object('customer_id', v_cust.id, 'total', v_total, 'lines_total', v_sum,
                             'rounding', v_diff, 'receipt_no', v_receipt, 'cash_shift_id', v_shift,
                             'lines', v_out, 'chosen_allocations', p_allocations));

  return account_receipt_result(v_main);
end;
$$;
revoke all on function account_collect_multi(uuid, jsonb, numeric, jsonb, text, text) from public, anon;
grant execute on function account_collect_multi(uuid, jsonb, numeric, jsonb, text, text) to authenticated;


-- acc_cc_payment_account: definición de 20261231100000_tesoreria_liquidaciones.
-- PLT-60: el efectivo con movimiento cc_collection en Tesorería (rendición de
-- reparto) va a la cuenta contable de esa cuenta.
create or replace function acc_cc_payment_account(p_tenant uuid, m customer_account_movements, p_store uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_ta uuid;
begin
  if m.method = 'transfer' and m.transfer_account_id is not null then
    v_ta := treasury_account_of_transfer(p_tenant, m.transfer_account_id);
    if v_ta is not null and exists (
      select 1 from treasury_accounts ta where ta.id = v_ta and acc_ar_date(m.created_at) >= ta.opening_date) then
      return acc_treasury_account(p_tenant, v_ta);
    end if;
  end if;
  -- PLT-60 (H171): el efectivo de una rendición de reparto va a la cuenta
  -- contable de la cuenta de Tesorería donde quedó (la del chofer o la elegida).
  if m.method = 'cash' then
    select tm.account_id into v_ta
      from treasury_movements tm
     where tm.tenant_id = p_tenant and tm.reference_id = m.id and tm.type = 'cc_collection'
     limit 1;
    if v_ta is not null then
      return acc_treasury_account(p_tenant, v_ta);
    end if;
  end if;
  -- /PLT-60
  return acc_account_for(p_tenant, 'cobro', coalesce(m.method, 'other'), p_store);
end;
$$;
revoke all on function acc_cc_payment_account(uuid, customer_account_movements, uuid) from public, anon, authenticated;

