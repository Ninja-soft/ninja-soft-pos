-- =============================================================================
-- 20270212100000_prd06_puntos  (PRD-06 · H55 / F9, ADR-294)
--
-- Fidelización: programa de puntos con acumulación por venta (schema y
-- acumulación; el canje a saldo a favor, los niveles y la UI son PRD-07).
-- Aditiva: create_sale NO se recrea.
--
--   · Feature `fidelizacion` OPTIONAL (is_basic=false, grupo clientes), desde
--     Pro en plans.limits.modules (pro, business y enterprise; start no).
--   · loyalty_programs: uno vigente por negocio (baja lógica, único parcial):
--     cada amount_per_point pesos da points_per_step puntos, redondeo
--     floor | round | ceil, vencimiento en días (null = no vencen), valor del
--     punto (lo usa el canje de PRD-07) y niveles informativos en jsonb.
--   · customer_points_ledger: libro append-only por cliente (earn, redeem,
--     expire, reverse, adjust). Saldo = Σ points. Sin escritura por el Data
--     API: lo escriben los triggers y las RPC de abajo.
--   · Acumulación: constraint trigger DIFERIDO (corre al commit, con los pagos
--     ya grabados) AFTER INSERT en sales (completed con cliente) y AFTER UPDATE
--     OF status (suspended → completed). Base = total − lo cobrado con
--     store_credit (el saldo a favor, que puede venir de un canje, no vuelve a
--     sumar puntos). Gating real: tenant_has_feature_for(tenant,'fidelizacion').
--   · Idempotencia: un único earn por venta (índice único parcial + on conflict
--     do nothing). El reintento de create_sale con la misma clave (SEC-43) y el
--     de sync_offline_sale no insertan otra venta, y si lo hicieran el índice
--     lo frena. La venta offline acredita al sincronizar, sobre la venta real.
--   · Reversa: al anular (status → voided) se revierte lo que quede de la
--     venta (un único reverse de anulación por venta). Cada devolución
--     (sale_returns, diferido: ya con sus renglones) revierte la parte
--     proporcional acumulada: round(earn × Σ devuelto / total) − lo ya
--     revertido por devoluciones, nunca más de lo que queda. La reversa no
--     depende del plan.
--   · customer_points_balance(cliente): saldo, totales por tipo y nivel
--     (informativo). loyalty_program_save (config.edit, feature, auditado) y
--     loyalty_points_adjust (config.edit, feature, motivo, auditado).
--   · loyalty_expire_points: vencimiento FIFO diario (pg_cron
--     'loyalty-expire-daily'); sin pg_cron (local, CI) se omite el job.
--
-- RLS: tenant_id = current_tenant_id() (o internal_scope(), ADR-052; nunca
-- is_internal()). El libro además exige customers.view (el Repartidor no lo
-- ve). Sólo SELECT para authenticated; anon nada.
-- =============================================================================

-- ── Feature de plan ──────────────────────────────────────────────────────────
insert into features (key, label, description, grupo, is_basic, sort) values
  ('fidelizacion', 'Fidelización con puntos',
   'Programa de puntos: cada venta con cliente suma puntos según el monto, la anulación y las devoluciones los descuentan solas, los puntos pueden vencer y se canjean por saldo a favor',
   'clientes', false, 135)
on conflict (key) do update
  set label = excluded.label,
      description = excluded.description,
      grupo = excluded.grupo,
      is_basic = false;

-- Desde Pro (card PRD-06). Los planes globales que no son start/pro/business/
-- enterprise copian `promociones`. Sólo donde falta la clave.
update plans p
set limits = jsonb_set(
  coalesce(p.limits, '{}'::jsonb), '{modules}',
  coalesce(p.limits -> 'modules', '{}'::jsonb)
    || jsonb_build_object('fidelizacion',
         case when p.key in ('pro', 'business', 'enterprise') then true
              when p.key = 'start' then false
              else coalesce((p.limits -> 'modules' ->> 'promociones')::boolean, false) end), true)
where p.tenant_id is null
  and not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'fidelizacion');

-- ── Helpers puros ────────────────────────────────────────────────────────────
-- Niveles: [{name, min_points}] (hasta 10, nombre 1..40, umbral entero ≥ 0).
create or replace function _loyalty_tiers_ok(p jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select jsonb_typeof(p) = 'array'
     and jsonb_array_length(p) <= 10
     and not exists (
       select 1 from jsonb_array_elements(p) t
        where jsonb_typeof(t) <> 'object'
           or jsonb_typeof(t -> 'name') is distinct from 'string'
           or char_length(btrim(t ->> 'name')) not between 1 and 40
           or jsonb_typeof(t -> 'min_points') is distinct from 'number'
           or (t ->> 'min_points')::numeric < 0
           or (t ->> 'min_points')::numeric > 1000000000
           or (t ->> 'min_points')::numeric <> trunc((t ->> 'min_points')::numeric));
$$;
revoke all on function _loyalty_tiers_ok(jsonb) from public, anon, authenticated;

-- Puntos de un monto (espejo de loyaltyPointsFor en lib/loyalty/points.ts).
create or replace function _loyalty_points_for(p_amount numeric, p_amount_per_point numeric,
                                               p_points_per_step integer, p_rounding text)
returns integer
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_amount is null or p_amount <= 0 or p_amount_per_point is null or p_amount_per_point <= 0
         or coalesce(p_points_per_step, 0) <= 0 then 0
    else (case coalesce(p_rounding, 'floor')
            when 'round' then round(p_amount / p_amount_per_point)
            when 'ceil'  then ceil(p_amount / p_amount_per_point)
            else floor(p_amount / p_amount_per_point) end)::integer * p_points_per_step
  end;
$$;
revoke all on function _loyalty_points_for(numeric, numeric, integer, text) from public, anon;
grant execute on function _loyalty_points_for(numeric, numeric, integer, text) to authenticated;

-- ── Programa ─────────────────────────────────────────────────────────────────
create table if not exists loyalty_programs (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null default current_tenant_id() references tenants(id) on delete cascade,
  is_active        boolean not null default true,
  amount_per_point numeric(12,2) not null default 100
                   check (amount_per_point > 0 and amount_per_point <= 100000000),
  points_per_step  integer not null default 1 check (points_per_step between 1 and 1000000),
  rounding         text not null default 'floor' check (rounding in ('floor', 'round', 'ceil')),
  expiry_days      integer check (expiry_days is null or expiry_days between 1 and 3650),
  point_value      numeric(12,4) not null default 1 check (point_value > 0 and point_value <= 1000000),
  tiers            jsonb not null default '[]'::jsonb check (_loyalty_tiers_ok(tiers)),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid default auth.uid(),
  updated_by       uuid,
  deleted_at       timestamptz
);
comment on table loyalty_programs is
  'PRD-06 (ADR-294): programa de puntos del negocio (uno vigente). Cada amount_per_point pesos = points_per_step puntos. Escritura sólo por loyalty_program_save.';
create unique index if not exists loyalty_programs_tenant_uq
  on loyalty_programs (tenant_id) where deleted_at is null;

drop trigger if exists loyalty_programs_updated_at on loyalty_programs;
create trigger loyalty_programs_updated_at
  before update on loyalty_programs
  for each row execute function set_updated_at();

alter table loyalty_programs enable row level security;
revoke all on loyalty_programs from anon, authenticated;
grant select on loyalty_programs to authenticated;
drop policy if exists loyalty_programs_select on loyalty_programs;
create policy loyalty_programs_select on loyalty_programs
  for select using (tenant_id = (select current_tenant_id()) or (select internal_scope()));

-- ── Libro de puntos ──────────────────────────────────────────────────────────
create table if not exists customer_points_ledger (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id) on delete cascade,
  customer_id uuid not null references customers(id) on delete cascade,
  kind        text not null check (kind in ('earn', 'redeem', 'expire', 'reverse', 'adjust')),
  points      integer not null check (points <> 0 and points between -1000000000 and 1000000000),
  sale_id     uuid references sales(id) on delete cascade,
  return_id   uuid references sale_returns(id) on delete cascade,
  amount      numeric(12,2),
  reason      text check (reason is null or char_length(reason) <= 300),
  expires_at  timestamptz,
  created_at  timestamptz not null default now(),
  created_by  uuid default auth.uid(),
  constraint customer_points_ledger_sign_check check (
    (kind = 'earn' and points > 0)
    or (kind in ('redeem', 'expire', 'reverse') and points < 0)
    or kind = 'adjust'),
  constraint customer_points_ledger_links_check check (
    (kind not in ('earn', 'reverse') or sale_id is not null)
    and (return_id is null or kind = 'reverse')
    and (expires_at is null or kind in ('earn', 'adjust')))
);
comment on table customer_points_ledger is
  'PRD-06 (ADR-294): libro append-only de puntos por cliente. Saldo = Σ points. earn único por venta; reverse único por anulación y por devolución.';

create index if not exists customer_points_ledger_tenant_idx
  on customer_points_ledger (tenant_id, created_at desc);
create index if not exists customer_points_ledger_customer_idx
  on customer_points_ledger (customer_id, created_at);
-- Idempotencia: un earn por venta, una reversa de anulación por venta y una
-- por devolución.
create unique index if not exists customer_points_ledger_earn_uq
  on customer_points_ledger (sale_id) where kind = 'earn';
create unique index if not exists customer_points_ledger_void_uq
  on customer_points_ledger (sale_id) where kind = 'reverse' and return_id is null;
create unique index if not exists customer_points_ledger_return_uq
  on customer_points_ledger (return_id) where return_id is not null;
create index if not exists customer_points_ledger_expiring_idx
  on customer_points_ledger (expires_at) where expires_at is not null;

alter table customer_points_ledger enable row level security;
revoke all on customer_points_ledger from anon, authenticated;
grant select on customer_points_ledger to authenticated;
drop policy if exists customer_points_ledger_select on customer_points_ledger;
create policy customer_points_ledger_select on customer_points_ledger
  for select using ((tenant_id = (select current_tenant_id())
                     and (select has_capability('customers.view')))
                    or (select internal_scope()));

-- Append-only: nadie corrige una fila (se compensa con otra). El DELETE sólo
-- llega por cascada al purgar un negocio (no hay grants para borrar).
create or replace function _loyalty_ledger_append_only()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  raise exception 'ledger_append_only';
end;
$$;
revoke all on function _loyalty_ledger_append_only() from public, anon, authenticated;

drop trigger if exists customer_points_ledger_append_only on customer_points_ledger;
create trigger customer_points_ledger_append_only
  before update on customer_points_ledger
  for each row execute function _loyalty_ledger_append_only();

-- ── Acumulación y reversa ────────────────────────────────────────────────────
-- Acredita la venta (si corresponde). Idempotente. Nunca rompe la venta: si
-- algo falla, avisa y sigue (los puntos se pueden ajustar a mano).
create or replace function _loyalty_accrue(p_sale uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_s    record;
  v_p    loyalty_programs%rowtype;
  v_sc   numeric;
  v_base numeric;
  v_pts  integer;
begin
  select s.id, s.tenant_id, s.customer_id, s.status, s.total, s.created_at
    into v_s from sales s where s.id = p_sale;
  if not found or v_s.status <> 'completed' or v_s.customer_id is null then return; end if;
  if exists (select 1 from customer_points_ledger l where l.sale_id = p_sale and l.kind = 'earn') then
    return;
  end if;
  select * into v_p from loyalty_programs lp
   where lp.tenant_id = v_s.tenant_id and lp.deleted_at is null and lp.is_active;
  if not found then return; end if;
  if not tenant_has_feature_for(v_s.tenant_id, 'fidelizacion') then return; end if;

  select coalesce(sum(py.amount), 0) into v_sc
    from payments py where py.sale_id = p_sale and py.method = 'store_credit';
  v_base := greatest(0, coalesce(v_s.total, 0) - v_sc);
  v_pts := _loyalty_points_for(v_base, v_p.amount_per_point, v_p.points_per_step, v_p.rounding);
  if v_pts <= 0 then return; end if;

  insert into customer_points_ledger (tenant_id, customer_id, kind, points, sale_id, amount, expires_at, created_by)
  values (v_s.tenant_id, v_s.customer_id, 'earn', v_pts, p_sale, v_base,
          case when v_p.expiry_days is not null
               then v_s.created_at + make_interval(days => v_p.expiry_days) end,
          auth.uid())
  on conflict do nothing;
exception when others then
  raise warning 'loyalty_accrue_failed sale=% sqlstate=% msg=%', p_sale, sqlstate, sqlerrm;
end;
$$;
revoke all on function _loyalty_accrue(uuid) from public, anon, authenticated;

-- Anulación: revierte lo que quede de la venta.
create or replace function _loyalty_reverse_sale(p_sale uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_e    record;
  v_left integer;
begin
  select l.tenant_id, l.customer_id, l.points into v_e
    from customer_points_ledger l where l.sale_id = p_sale and l.kind = 'earn';
  if not found then return; end if;
  select coalesce(sum(l.points), 0) into v_left
    from customer_points_ledger l
   where l.sale_id = p_sale and l.kind in ('earn', 'reverse');
  if v_left <= 0 then return; end if;
  insert into customer_points_ledger (tenant_id, customer_id, kind, points, sale_id, reason, created_by)
  values (v_e.tenant_id, v_e.customer_id, 'reverse', -v_left, p_sale, 'Venta anulada', auth.uid())
  on conflict do nothing;
exception when others then
  raise warning 'loyalty_reverse_sale_failed sale=% sqlstate=% msg=%', p_sale, sqlstate, sqlerrm;
end;
$$;
revoke all on function _loyalty_reverse_sale(uuid) from public, anon, authenticated;

-- Devolución: revierte la parte proporcional acumulada de la venta (espejo de
-- loyaltyReturnReversal en lib/loyalty/points.ts).
create or replace function _loyalty_reverse_return(p_return uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_r      record;
  v_e      record;
  v_total  numeric;
  v_cum    numeric;
  v_target integer;
  v_done   integer;
  v_left   integer;
  v_delta  integer;
begin
  select r.id, r.sale_id into v_r from sale_returns r where r.id = p_return;
  if not found then return; end if;
  select l.tenant_id, l.customer_id, l.points into v_e
    from customer_points_ledger l where l.sale_id = v_r.sale_id and l.kind = 'earn';
  if not found then return; end if;
  select s.total into v_total from sales s where s.id = v_r.sale_id;
  if coalesce(v_total, 0) <= 0 then return; end if;

  select coalesce(sum(i.subtotal), 0) into v_cum
    from sale_return_items i
    join sale_returns rr on rr.id = i.return_id
   where rr.sale_id = v_r.sale_id;
  v_target := round(v_e.points * least(1, greatest(0, v_cum) / v_total))::integer;
  select coalesce(-sum(l.points), 0) into v_done
    from customer_points_ledger l
   where l.sale_id = v_r.sale_id and l.kind = 'reverse' and l.return_id is not null;
  select coalesce(sum(l.points), 0) into v_left
    from customer_points_ledger l
   where l.sale_id = v_r.sale_id and l.kind in ('earn', 'reverse');
  v_delta := least(v_target - v_done, v_left);
  if v_delta <= 0 then return; end if;

  insert into customer_points_ledger (tenant_id, customer_id, kind, points, sale_id, return_id, amount, reason, created_by)
  values (v_e.tenant_id, v_e.customer_id, 'reverse', -v_delta, v_r.sale_id, v_r.id,
          (select coalesce(sum(i.subtotal), 0) from sale_return_items i where i.return_id = v_r.id),
          'Devolución', auth.uid())
  on conflict do nothing;
exception when others then
  raise warning 'loyalty_reverse_return_failed return=% sqlstate=% msg=%', p_return, sqlstate, sqlerrm;
end;
$$;
revoke all on function _loyalty_reverse_return(uuid) from public, anon, authenticated;

-- Triggers (constraint triggers diferidos: corren al commit, con la venta,
-- sus pagos y los renglones de la devolución ya grabados).
create or replace function _loyalty_sales_after_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform _loyalty_accrue(new.id);
  return null;
end;
$$;
revoke all on function _loyalty_sales_after_insert() from public, anon, authenticated;

create or replace function _loyalty_sales_after_status()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status = 'completed' then
    perform _loyalty_accrue(new.id);
  elsif new.status = 'voided' then
    perform _loyalty_reverse_sale(new.id);
  end if;
  return null;
end;
$$;
revoke all on function _loyalty_sales_after_status() from public, anon, authenticated;

create or replace function _loyalty_returns_after_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform _loyalty_reverse_return(new.id);
  return null;
end;
$$;
revoke all on function _loyalty_returns_after_insert() from public, anon, authenticated;

drop trigger if exists sales_loyalty_accrue on sales;
create constraint trigger sales_loyalty_accrue
  after insert on sales
  deferrable initially deferred
  for each row
  when (new.customer_id is not null and new.status = 'completed')
  execute function _loyalty_sales_after_insert();

drop trigger if exists sales_loyalty_status on sales;
create constraint trigger sales_loyalty_status
  after update of status on sales
  deferrable initially deferred
  for each row
  when (new.customer_id is not null and old.status is distinct from new.status
        and new.status in ('completed', 'voided'))
  execute function _loyalty_sales_after_status();

drop trigger if exists sale_returns_loyalty_reverse on sale_returns;
create constraint trigger sale_returns_loyalty_reverse
  after insert on sale_returns
  deferrable initially deferred
  for each row
  execute function _loyalty_returns_after_insert();

-- ── Saldo ────────────────────────────────────────────────────────────────────
create or replace function customer_points_balance(p_customer uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_t      record;
  v_p      loyalty_programs%rowtype;
  v_net    integer;
  v_tier   jsonb;
  v_next   jsonb;
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if not has_capability('customers.view') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not exists (select 1 from customers c where c.id = p_customer and c.tenant_id = v_tenant) then
    raise exception 'customer_not_found';
  end if;

  select coalesce(sum(l.points), 0)::integer as balance,
         coalesce(sum(l.points) filter (where l.kind = 'earn'), 0)::integer as earned,
         coalesce(-sum(l.points) filter (where l.kind = 'redeem'), 0)::integer as redeemed,
         coalesce(-sum(l.points) filter (where l.kind = 'expire'), 0)::integer as expired,
         coalesce(-sum(l.points) filter (where l.kind = 'reverse'), 0)::integer as reversed,
         coalesce(sum(l.points) filter (where l.kind = 'adjust'), 0)::integer as adjusted
    into v_t
    from customer_points_ledger l
   where l.tenant_id = v_tenant and l.customer_id = p_customer;

  select * into v_p from loyalty_programs lp where lp.tenant_id = v_tenant and lp.deleted_at is null;
  -- Nivel (informativo en PRD-06): por los puntos ganados netos de reversas.
  v_net := v_t.earned - v_t.reversed;
  if v_p.id is not null then
    select t into v_tier from jsonb_array_elements(v_p.tiers) t
     where (t ->> 'min_points')::numeric <= v_net
     order by (t ->> 'min_points')::numeric desc limit 1;
    select t into v_next from jsonb_array_elements(v_p.tiers) t
     where (t ->> 'min_points')::numeric > v_net
     order by (t ->> 'min_points')::numeric asc limit 1;
  end if;

  return jsonb_build_object(
    'customer_id', p_customer,
    'balance', v_t.balance,
    'earned', v_t.earned,
    'redeemed', v_t.redeemed,
    'expired', v_t.expired,
    'reversed', v_t.reversed,
    'adjusted', v_t.adjusted,
    'tier', v_tier,
    'next_tier', v_next,
    'enabled', tenant_has_feature_for(v_tenant, 'fidelizacion'),
    'program', case when v_p.id is null then null else jsonb_build_object(
      'is_active', v_p.is_active, 'amount_per_point', v_p.amount_per_point,
      'points_per_step', v_p.points_per_step, 'point_value', v_p.point_value,
      'expiry_days', v_p.expiry_days) end);
end;
$$;
revoke all on function customer_points_balance(uuid) from public, anon;
grant execute on function customer_points_balance(uuid) to authenticated;

-- ── Configuración del programa ───────────────────────────────────────────────
-- Upsert del programa vigente. Claves ausentes = se conservan (o default).
create or replace function loyalty_program_save(p_program jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_old    loyalty_programs%rowtype;
  v_new    loyalty_programs%rowtype;
  v_p      jsonb := coalesce(p_program, '{}'::jsonb);
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if not has_capability('config.edit') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform assert_account_active(v_tenant);
  if not tenant_has_feature_for(v_tenant, 'fidelizacion') then
    raise exception 'feature_not_in_plan: fidelizacion';
  end if;
  if jsonb_typeof(v_p) <> 'object' then raise exception 'invalid_program'; end if;
  if exists (select 1 from jsonb_object_keys(v_p) k
              where k not in ('is_active', 'amount_per_point', 'points_per_step', 'rounding',
                              'expiry_days', 'point_value', 'tiers')) then
    raise exception 'invalid_program';
  end if;

  select * into v_old from loyalty_programs lp
   where lp.tenant_id = v_tenant and lp.deleted_at is null for update;

  begin
    if v_old.id is null then
      insert into loyalty_programs (tenant_id, is_active, amount_per_point, points_per_step, rounding,
                                    expiry_days, point_value, tiers, created_by, updated_by)
      values (v_tenant,
              coalesce((v_p ->> 'is_active')::boolean, true),
              coalesce((v_p ->> 'amount_per_point')::numeric, 100),
              coalesce((v_p ->> 'points_per_step')::integer, 1),
              coalesce(v_p ->> 'rounding', 'floor'),
              case when v_p ? 'expiry_days' then (v_p ->> 'expiry_days')::integer end,
              coalesce((v_p ->> 'point_value')::numeric, 1),
              coalesce(v_p -> 'tiers', '[]'::jsonb),
              auth.uid(), auth.uid())
      returning * into v_new;
    else
      update loyalty_programs lp set
        is_active        = case when v_p ? 'is_active' then (v_p ->> 'is_active')::boolean else lp.is_active end,
        amount_per_point = case when v_p ? 'amount_per_point' then (v_p ->> 'amount_per_point')::numeric else lp.amount_per_point end,
        points_per_step  = case when v_p ? 'points_per_step' then (v_p ->> 'points_per_step')::integer else lp.points_per_step end,
        rounding         = case when v_p ? 'rounding' then v_p ->> 'rounding' else lp.rounding end,
        expiry_days      = case when v_p ? 'expiry_days' then (v_p ->> 'expiry_days')::integer else lp.expiry_days end,
        point_value      = case when v_p ? 'point_value' then (v_p ->> 'point_value')::numeric else lp.point_value end,
        tiers            = case when v_p ? 'tiers' then v_p -> 'tiers' else lp.tiers end,
        updated_by       = auth.uid()
       where lp.id = v_old.id
      returning * into v_new;
    end if;
  exception
    when check_violation or not_null_violation or invalid_text_representation
         or numeric_value_out_of_range or datatype_mismatch then
      raise exception 'invalid_program';
  end;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'loyalty_programs', v_new.id,
          case when v_old.id is null then 'loyalty_program_created' else 'loyalty_program_updated' end,
          case when v_old.id is null then null else to_jsonb(v_old) end, to_jsonb(v_new));
  return to_jsonb(v_new);
end;
$$;
revoke all on function loyalty_program_save(jsonb) from public, anon;
grant execute on function loyalty_program_save(jsonb) to authenticated;

-- ── Ajuste manual ────────────────────────────────────────────────────────────
create or replace function loyalty_points_adjust(p_customer uuid, p_points integer, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_reason text := btrim(coalesce(p_reason, ''));
  v_id     uuid;
  v_bal    integer;
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if not has_capability('config.edit') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform assert_account_active(v_tenant);
  if not tenant_has_feature_for(v_tenant, 'fidelizacion') then
    raise exception 'feature_not_in_plan: fidelizacion';
  end if;
  if p_points is null or p_points = 0 or abs(p_points) > 1000000 then
    raise exception 'invalid_points';
  end if;
  if char_length(v_reason) not between 3 and 300 then
    raise exception 'reason_required';
  end if;
  if not exists (select 1 from customers c where c.id = p_customer and c.tenant_id = v_tenant) then
    raise exception 'customer_not_found';
  end if;

  insert into customer_points_ledger (tenant_id, customer_id, kind, points, reason, created_by)
  values (v_tenant, p_customer, 'adjust', p_points, v_reason, auth.uid())
  returning id into v_id;
  select coalesce(sum(l.points), 0)::integer into v_bal
    from customer_points_ledger l where l.tenant_id = v_tenant and l.customer_id = p_customer;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, reason)
  values (v_tenant, auth.uid(), 'customers', p_customer, 'loyalty_points_adjusted',
          jsonb_build_object('ledger_id', v_id, 'points', p_points, 'balance', v_bal), v_reason);
  return jsonb_build_object('id', v_id, 'balance', v_bal);
end;
$$;
revoke all on function loyalty_points_adjust(uuid, integer, text) from public, anon;
grant execute on function loyalty_points_adjust(uuid, integer, text) to authenticated;

-- ── Vencimiento ──────────────────────────────────────────────────────────────
-- FIFO: los débitos (canje, vencimiento, reversa, ajuste negativo) consumen
-- primero lo más viejo. Vence max(0, créditos con expires_at <= now() − Σ
-- débitos). Idempotente: el vencimiento escrito suma a los débitos. Espejo de
-- loyaltyExpirable en lib/loyalty/points.ts.
create or replace function loyalty_expire_points(p_limit integer default 5000)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_n integer;
begin
  with due as (
    select distinct l.tenant_id, l.customer_id
      from customer_points_ledger l
     where l.expires_at is not null and l.expires_at <= now()
  ), calc as (
    select d.tenant_id, d.customer_id,
           coalesce(sum(l.points) filter (where l.points > 0 and l.expires_at is not null and l.expires_at <= now()), 0)
         - coalesce(-sum(l.points) filter (where l.points < 0), 0) as amt
      from due d
      join customer_points_ledger l on l.tenant_id = d.tenant_id and l.customer_id = d.customer_id
     group by d.tenant_id, d.customer_id
  ), ins as (
    insert into customer_points_ledger (tenant_id, customer_id, kind, points, reason, created_by)
    select c.tenant_id, c.customer_id, 'expire', -c.amt::integer, 'Vencimiento', null
      from calc c
     where c.amt > 0
     limit greatest(1, least(coalesce(p_limit, 5000), 50000))
    returning 1
  )
  select count(*) into v_n from ins;
  return v_n;
end;
$$;
revoke all on function loyalty_expire_points(integer) from public, anon, authenticated;
grant execute on function loyalty_expire_points(integer) to service_role;

-- pg_cron: todos los días 06:15 UTC (03:15 AR). Sin pg_cron (local, CI) se omite.
do $cron$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron no disponible; se omite el vencimiento de puntos.';
    return;
  end if;
  if exists (select 1 from cron.job where jobname = 'loyalty-expire-daily') then
    perform cron.unschedule('loyalty-expire-daily');
  end if;
  perform cron.schedule('loyalty-expire-daily', '15 6 * * *', $$select public.loyalty_expire_points(5000)$$);
end
$cron$;
