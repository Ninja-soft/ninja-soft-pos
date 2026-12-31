-- =============================================================================
-- 20270212140000_prd07_canje_puntos  (PRD-07 · H55 / F9, ADR-298)
--
-- Fidelización: canje de puntos a saldo a favor, canje mínimo y eventos de
-- puntos en la línea de tiempo del cliente 360. Aditiva: create_sale NO se
-- recrea y no se toca nada de gift cards ni de vales.
--
--   · loyalty_programs.min_redeem_points: canje mínimo que define el dueño
--     (default 1). loyalty_program_save se recrea sólo para aceptar la clave.
--   · customer_points_ledger.client_request_id (idempotencia del canje, único
--     por negocio) y store_credit_movement_id (el saldo a favor que generó el
--     canje). El libro sigue append-only.
--   · loyalty_redeem(cliente, puntos, clave): en una transacción bloquea la
--     fila del cliente (FOR UPDATE: dos canjes del mismo cliente se ordenan),
--     exige saldo disponible ≥ puntos (saldo menos lo ya vencido que el job
--     diario todavía no escribió), escribe `redeem` en el libro y un
--     store_credit_movements por puntos × point_value, y audita. Mismo
--     reintento con la misma clave = mismo resultado, sin duplicar.
--     Permisos: sales.create + customers.view (el cajero canjea en el POS; el
--     Vendedor, que no cobra, y el Solo lectura no). Gating real:
--     tenant_has_feature_for(tenant, 'fidelizacion').
--   · customer_points_balance se recrea para sumar `available` y el canje
--     mínimo; customer_360_timeline suma el tipo `points`.
-- =============================================================================

-- ── Canje mínimo ─────────────────────────────────────────────────────────────
alter table loyalty_programs
  add column if not exists min_redeem_points integer not null default 1;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'loyalty_programs_min_redeem_check') then
    alter table loyalty_programs
      add constraint loyalty_programs_min_redeem_check check (min_redeem_points between 1 and 1000000);
  end if;
end
$$;

-- ── Libro: clave del canje y saldo a favor generado ──────────────────────────
alter table customer_points_ledger
  add column if not exists client_request_id uuid,
  add column if not exists store_credit_movement_id uuid references store_credit_movements(id) on delete cascade;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'customer_points_ledger_redeem_links_check') then
    alter table customer_points_ledger
      add constraint customer_points_ledger_redeem_links_check check (
        (client_request_id is null or kind = 'redeem')
        and (store_credit_movement_id is null or kind = 'redeem'));
  end if;
end
$$;
create unique index if not exists customer_points_ledger_request_uq
  on customer_points_ledger (tenant_id, client_request_id) where client_request_id is not null;
create index if not exists customer_points_ledger_store_credit_movement_id_idx
  on customer_points_ledger (store_credit_movement_id) where store_credit_movement_id is not null;

-- ── Configuración del programa (recreada: suma min_redeem_points) ───────────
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
                              'expiry_days', 'point_value', 'tiers', 'min_redeem_points')) then
    raise exception 'invalid_program';
  end if;

  select * into v_old from loyalty_programs lp
   where lp.tenant_id = v_tenant and lp.deleted_at is null for update;

  begin
    if v_old.id is null then
      insert into loyalty_programs (tenant_id, is_active, amount_per_point, points_per_step, rounding,
                                    expiry_days, point_value, tiers, min_redeem_points, created_by, updated_by)
      values (v_tenant,
              coalesce((v_p ->> 'is_active')::boolean, true),
              coalesce((v_p ->> 'amount_per_point')::numeric, 100),
              coalesce((v_p ->> 'points_per_step')::integer, 1),
              coalesce(v_p ->> 'rounding', 'floor'),
              case when v_p ? 'expiry_days' then (v_p ->> 'expiry_days')::integer end,
              coalesce((v_p ->> 'point_value')::numeric, 1),
              coalesce(v_p -> 'tiers', '[]'::jsonb),
              coalesce((v_p ->> 'min_redeem_points')::integer, 1),
              auth.uid(), auth.uid())
      returning * into v_new;
    else
      update loyalty_programs lp set
        is_active         = case when v_p ? 'is_active' then (v_p ->> 'is_active')::boolean else lp.is_active end,
        amount_per_point  = case when v_p ? 'amount_per_point' then (v_p ->> 'amount_per_point')::numeric else lp.amount_per_point end,
        points_per_step   = case when v_p ? 'points_per_step' then (v_p ->> 'points_per_step')::integer else lp.points_per_step end,
        rounding          = case when v_p ? 'rounding' then v_p ->> 'rounding' else lp.rounding end,
        expiry_days       = case when v_p ? 'expiry_days' then (v_p ->> 'expiry_days')::integer else lp.expiry_days end,
        point_value       = case when v_p ? 'point_value' then (v_p ->> 'point_value')::numeric else lp.point_value end,
        tiers             = case when v_p ? 'tiers' then v_p -> 'tiers' else lp.tiers end,
        min_redeem_points = case when v_p ? 'min_redeem_points' then (v_p ->> 'min_redeem_points')::integer else lp.min_redeem_points end,
        updated_by        = auth.uid()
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

-- ── Saldo (recreado: suma disponible y canje mínimo) ─────────────────────────
-- available = saldo − lo vencido que el job diario todavía no escribió (FIFO,
-- mismo cálculo que loyalty_expire_points). Es lo que se puede canjear.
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
         coalesce(sum(l.points) filter (where l.kind = 'adjust'), 0)::integer as adjusted,
         greatest(0,
           coalesce(sum(l.points) filter (where l.points > 0 and l.expires_at is not null and l.expires_at <= now()), 0)
           - coalesce(-sum(l.points) filter (where l.points < 0), 0))::integer as due
    into v_t
    from customer_points_ledger l
   where l.tenant_id = v_tenant and l.customer_id = p_customer;

  select * into v_p from loyalty_programs lp where lp.tenant_id = v_tenant and lp.deleted_at is null;
  -- Nivel: por los puntos ganados netos de reversas (canjear no baja de nivel).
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
    'available', greatest(0, v_t.balance - v_t.due),
    'earned', v_t.earned,
    'redeemed', v_t.redeemed,
    'expired', v_t.expired,
    'reversed', v_t.reversed,
    'adjusted', v_t.adjusted,
    'tier_points', v_net,
    'tier', v_tier,
    'next_tier', v_next,
    'enabled', tenant_has_feature_for(v_tenant, 'fidelizacion'),
    'program', case when v_p.id is null then null else jsonb_build_object(
      'is_active', v_p.is_active, 'amount_per_point', v_p.amount_per_point,
      'points_per_step', v_p.points_per_step, 'point_value', v_p.point_value,
      'expiry_days', v_p.expiry_days, 'min_redeem_points', v_p.min_redeem_points) end);
end;
$$;
revoke all on function customer_points_balance(uuid) from public, anon;
grant execute on function customer_points_balance(uuid) to authenticated;

-- ── Canje a saldo a favor ────────────────────────────────────────────────────
create or replace function loyalty_redeem(p_customer uuid, p_points integer, p_client_request_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_prev   customer_points_ledger%rowtype;
  v_p      loyalty_programs%rowtype;
  v_bal    integer;
  v_due    integer;
  v_avail  integer;
  v_amount numeric(12,2);
  v_mov    uuid;
  v_id     uuid;
  v_sc     numeric;
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  -- El permiso va antes de buscar filas (OPS-27b · ADR-267).
  if not (has_capability('sales.create') and has_capability('customers.view')) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform assert_account_active(v_tenant);
  if not tenant_has_feature_for(v_tenant, 'fidelizacion') then
    raise exception 'feature_not_in_plan: fidelizacion';
  end if;
  if p_points is null or p_points <= 0 or p_points > 1000000 then
    raise exception 'invalid_points';
  end if;

  -- Bloqueo de la fila del cliente: los canjes del mismo cliente se ordenan y
  -- el segundo ve el saldo que dejó el primero (sin saldo negativo).
  perform 1 from customers c
   where c.id = p_customer and c.tenant_id = v_tenant and c.deleted_at is null
     for update;
  if not found then raise exception 'customer_not_found'; end if;

  -- Idempotencia (después del bloqueo: un reintento concurrente espera y ve
  -- el canje ya grabado).
  if p_client_request_id is not null then
    select * into v_prev from customer_points_ledger l
     where l.tenant_id = v_tenant and l.client_request_id = p_client_request_id;
    if found then
      if v_prev.customer_id <> p_customer or v_prev.points <> -p_points then
        raise exception 'idempotency_key_mismatch';
      end if;
      select coalesce(sum(l.points), 0)::integer into v_bal
        from customer_points_ledger l where l.tenant_id = v_tenant and l.customer_id = p_customer;
      select coalesce(sum(m.delta), 0) into v_sc
        from store_credit_movements m where m.tenant_id = v_tenant and m.customer_id = p_customer;
      return jsonb_build_object('id', v_prev.id, 'points', p_points, 'amount', v_prev.amount,
                                'balance', v_bal, 'store_credit', round(v_sc, 2),
                                'store_credit_movement_id', v_prev.store_credit_movement_id,
                                'replayed', true);
    end if;
  end if;

  select * into v_p from loyalty_programs lp
   where lp.tenant_id = v_tenant and lp.deleted_at is null;
  if not found or not v_p.is_active then raise exception 'loyalty_program_inactive'; end if;
  if p_points < v_p.min_redeem_points then
    raise exception 'below_min_redeem' using detail = v_p.min_redeem_points::text;
  end if;

  select coalesce(sum(l.points), 0)::integer,
         greatest(0,
           coalesce(sum(l.points) filter (where l.points > 0 and l.expires_at is not null and l.expires_at <= now()), 0)
           - coalesce(-sum(l.points) filter (where l.points < 0), 0))::integer
    into v_bal, v_due
    from customer_points_ledger l
   where l.tenant_id = v_tenant and l.customer_id = p_customer;
  v_avail := greatest(0, v_bal - v_due);
  if v_avail < p_points then
    raise exception 'insufficient_points' using detail = v_avail::text;
  end if;

  v_amount := round(p_points * v_p.point_value, 2);
  if v_amount <= 0 then raise exception 'invalid_points'; end if;

  insert into store_credit_movements (tenant_id, customer_id, delta, reason, created_by)
  values (v_tenant, p_customer, v_amount, 'Canje de ' || p_points || ' puntos', auth.uid())
  returning id into v_mov;

  insert into customer_points_ledger (tenant_id, customer_id, kind, points, amount, reason,
                                      client_request_id, store_credit_movement_id, created_by)
  values (v_tenant, p_customer, 'redeem', -p_points, v_amount, 'Canje a saldo a favor',
          p_client_request_id, v_mov, auth.uid())
  returning id into v_id;

  select coalesce(sum(m.delta), 0) into v_sc
    from store_credit_movements m where m.tenant_id = v_tenant and m.customer_id = p_customer;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'customers', p_customer, 'loyalty_points_redeemed',
          jsonb_build_object('ledger_id', v_id, 'points', p_points, 'amount', v_amount,
                             'point_value', v_p.point_value, 'balance', v_bal - p_points,
                             'store_credit_movement_id', v_mov, 'client_request_id', p_client_request_id));

  return jsonb_build_object('id', v_id, 'points', p_points, 'amount', v_amount,
                            'balance', v_bal - p_points, 'store_credit', round(v_sc, 2),
                            'store_credit_movement_id', v_mov, 'replayed', false);
end;
$$;
revoke all on function loyalty_redeem(uuid, integer, uuid) from public, anon;
grant execute on function loyalty_redeem(uuid, integer, uuid) to authenticated;

-- ── Línea de tiempo del cliente 360 (recreada: suma el tipo `points`) ────────
-- Copia de la definición viva de 20270108100000_cliente_360_completo.sql con
-- una rama más: los movimientos del libro de puntos (amount = puntos, con signo;
-- extra.amount = pesos de la base o del canje).
create or replace function public.customer_360_timeline(p_customer uuid, p_kinds text[] DEFAULT NULL::text[], p_from timestamp with time zone DEFAULT NULL::timestamp with time zone, p_to timestamp with time zone DEFAULT NULL::timestamp with time zone, p_store uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 50, p_before_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_before_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_tenant  uuid := _c360_assert(p_customer);
  v_ids     uuid[] := report_store_filter(p_store);
  v_manager boolean := is_tenant_manager();
  v_lim     int := greatest(1, least(coalesce(p_limit, 50), 200));
  v_items   jsonb;
  v_n       int;
  v_last    jsonb;
begin
  with ev as (
    -- Ventas (completas y anuladas).
    (select 'sale'::text as kind, s.status as sub, s.id, s.created_at as at, s.total as amount,
            s.number::text as ref, s.status as status, s.store_id, s.id as sale_id,
            (select string_agg(distinct p.method, ', ') from payments p where p.sale_id = s.id) as detail,
            null::jsonb as extra
       from sales s
      where s.tenant_id = v_tenant and s.customer_id = p_customer
        and (p_kinds is null or 'sale' = any (p_kinds))
        and (v_ids is null or s.store_id = any (v_ids))
        and (p_from is null or s.created_at >= p_from) and (p_to is null or s.created_at < p_to)
        and (p_before_at is null or (s.created_at, s.id) < (p_before_at, p_before_id))
      order by s.created_at desc, s.id desc
      limit v_lim + 1)
    union all
    -- Devoluciones (del cliente o de sus ventas).
    (select 'return', r.refund_method, r.id, r.created_at, -r.total,
            r.number::text, r.refund_method, s.store_id, r.sale_id,
            coalesce(r.reason, '') || case when r.mp_refund_amount > 0
                                           then ' · Mercado Pago ' || _ars(r.mp_refund_amount) else '' end, null::jsonb
       from sale_returns r
       join sales s on s.id = r.sale_id and s.tenant_id = v_tenant
      where r.tenant_id = v_tenant and (r.customer_id = p_customer or s.customer_id = p_customer)
        and (p_kinds is null or 'return' = any (p_kinds))
        and (v_ids is null or s.store_id = any (v_ids))
        and (p_from is null or r.created_at >= p_from) and (p_to is null or r.created_at < p_to)
        and (p_before_at is null or (r.created_at, r.id) < (p_before_at, p_before_id))
      order by r.created_at desc, r.id desc
      limit v_lim + 1)
    union all
    -- Cuenta corriente: cargos, cobros, intereses, ajustes y reversas.
    (select 'account', m.kind, m.id, m.created_at, m.delta,
            coalesce(m.receipt_no::text, ''), case when m.voided_at is not null then 'voided' else 'ok' end,
            null::uuid, m.sale_id,
            coalesce(m.note, m.reason, '') || case when m.method is not null then ' · ' || m.method else '' end, null::jsonb
       from customer_account_movements m
      where m.tenant_id = v_tenant and m.customer_id = p_customer
        and (p_kinds is null or 'account' = any (p_kinds))
        and p_store is null
        and (p_from is null or m.created_at >= p_from) and (p_to is null or m.created_at < p_to)
        and (p_before_at is null or (m.created_at, m.id) < (p_before_at, p_before_id))
      order by m.created_at desc, m.id desc
      limit v_lim + 1)
    union all
    -- Gestión de cobranza (notas, promesas, tareas, recordatorios): encargados.
    (select 'collection', a.type, a.id, a.created_at, coalesce(a.promise_amount, 0),
            coalesce(to_char(a.promise_date, 'DD/MM/YYYY'), ''), a.status, null::uuid, null::uuid,
            coalesce(a.body, ''), null::jsonb
       from account_collection_items a
      where v_manager and a.tenant_id = v_tenant and a.customer_id = p_customer and a.deleted_at is null
        and (p_kinds is null or 'collection' = any (p_kinds))
        and p_store is null
        and (p_from is null or a.created_at >= p_from) and (p_to is null or a.created_at < p_to)
        and (p_before_at is null or (a.created_at, a.id) < (p_before_at, p_before_id))
      order by a.created_at desc, a.id desc
      limit v_lim + 1)
    union all
    -- Vales y saldo a favor.
    (select 'store_credit', case when m.delta >= 0 then 'credit' else 'debit' end, m.id, m.created_at, m.delta,
            '', 'ok', null::uuid, null::uuid, coalesce(m.reason, ''), null::jsonb
       from store_credit_movements m
      where m.tenant_id = v_tenant and m.customer_id = p_customer
        and (p_kinds is null or 'store_credit' = any (p_kinds))
        and p_store is null
        and (p_from is null or m.created_at >= p_from) and (p_to is null or m.created_at < p_to)
        and (p_before_at is null or (m.created_at, m.id) < (p_before_at, p_before_id))
      order by m.created_at desc, m.id desc
      limit v_lim + 1)
    union all
    -- Cobros en espera.
    (select 'pending_charge', pc.channel, pc.id, pc.created_at, pc.amount,
            '', pc.status, pc.store_id, pc.sale_id, pc.provider_key, null::jsonb
       from pending_charges pc
      where pc.tenant_id = v_tenant and pc.customer_id = p_customer
        and (p_kinds is null or 'pending_charge' = any (p_kinds))
        and (v_ids is null or pc.store_id = any (v_ids))
        and (p_from is null or pc.created_at >= p_from) and (p_to is null or pc.created_at < p_to)
        and (p_before_at is null or (pc.created_at, pc.id) < (p_before_at, p_before_id))
      order by pc.created_at desc, pc.id desc
      limit v_lim + 1)
    union all
    -- Reintegros por Mercado Pago (H21h).
    (select 'mp_refund', mr.status, mr.id, mr.created_at, -mr.amount,
            coalesce(mr.mp_refund_id, ''), mr.status, mr.store_id, mr.sale_id,
            coalesce(mr.error_code, mr.fallback_method, ''), null::jsonb
       from mp_refunds mr
       join sales s on s.id = mr.sale_id and s.tenant_id = v_tenant
      where mr.tenant_id = v_tenant and s.customer_id = p_customer
        and (p_kinds is null or 'mp_refund' = any (p_kinds))
        and (v_ids is null or s.store_id = any (v_ids))
        and (p_from is null or mr.created_at >= p_from) and (p_to is null or mr.created_at < p_to)
        and (p_before_at is null or (mr.created_at, mr.id) < (p_before_at, p_before_id))
      order by mr.created_at desc, mr.id desc
      limit v_lim + 1)
    union all
    -- Contracargos, reclamos y devoluciones de Mercado Pago (ADR-064): encargados.
    (select 'dispute', d.kind, d.id, d.first_seen_at, -d.amount,
            coalesce(d.provider_case_id, d.provider_payment_id), d.status, s.store_id, d.sale_id,
            d.origin, null::jsonb
       from payment_disputes d
       join sales s on s.id = d.sale_id and s.tenant_id = v_tenant
      where v_manager and d.tenant_id = v_tenant and s.customer_id = p_customer and d.deleted_at is null
        and (p_kinds is null or 'dispute' = any (p_kinds))
        and (v_ids is null or s.store_id = any (v_ids))
        and (p_from is null or d.first_seen_at >= p_from) and (p_to is null or d.first_seen_at < p_to)
        and (p_before_at is null or (d.first_seen_at, d.id) < (p_before_at, p_before_id))
      order by d.first_seen_at desc, d.id desc
      limit v_lim + 1)
    union all
    -- Notas internas.
    (select 'note', case when n.pinned then 'pinned' else 'note' end, n.id, n.created_at, 0::numeric,
            coalesce(u.full_name, ''), 'ok', null::uuid, null::uuid, n.body, null::jsonb
       from customer_notes n
       left join public.users u on u.id = n.created_by
      where n.tenant_id = v_tenant and n.customer_id = p_customer and n.deleted_at is null
        and (p_kinds is null or 'note' = any (p_kinds))
        and (p_from is null or n.created_at >= p_from) and (p_to is null or n.created_at < p_to)
        and (p_before_at is null or (n.created_at, n.id) < (p_before_at, p_before_id))
      order by n.created_at desc, n.id desc
      limit v_lim + 1)
    union all
    -- Cambios de la ficha (ADR-169): altas, ediciones y verificaciones
    -- auditadas, con el antes y el después para el presentador de ADR-160.
    -- Las ediciones que sólo tocan updated_at no se auditan (trigger).
    (select 'change', a.action, a.id, a.created_at, 0::numeric,
            coalesce(u.full_name, ''), 'ok', null::uuid, null::uuid, '',
            jsonb_build_object('action', a.action, 'before', a.before_data, 'after', a.after_data)
       from audit_logs a
       left join public.users u on u.id = a.actor_user_id
      where a.tenant_id = v_tenant and a.entity_type = 'customers' and a.entity_id = p_customer
        and a.action in ('INSERT', 'UPDATE', 'customer_fiscal_verified')
        and (p_kinds is null or 'change' = any (p_kinds))
        and p_store is null
        and (p_from is null or a.created_at >= p_from) and (p_to is null or a.created_at < p_to)
        and (p_before_at is null or (a.created_at, a.id) < (p_before_at, p_before_id))
      order by a.created_at desc, a.id desc
      limit v_lim + 1)
    union all
    -- Adjuntos de la ficha (ADR-169).
    (select 'attachment', case when f.deleted_at is null then 'active' else 'deleted' end, f.id, f.created_at, 0::numeric,
            coalesce(u.full_name, ''), case when f.deleted_at is null then 'ok' else 'voided' end, null::uuid, null::uuid,
            f.file_name || case when f.note is not null then ' · ' || f.note else '' end,
            jsonb_build_object('mime_type', f.mime_type, 'size_bytes', f.size_bytes)
       from customer_attachments f
       left join public.users u on u.id = f.created_by
      where f.tenant_id = v_tenant and f.customer_id = p_customer
        and (p_kinds is null or 'attachment' = any (p_kinds))
        and (p_from is null or f.created_at >= p_from) and (p_to is null or f.created_at < p_to)
        and (p_before_at is null or (f.created_at, f.id) < (p_before_at, p_before_id))
      order by f.created_at desc, f.id desc
      limit v_lim + 1)
    union all
    -- Puntos de fidelización (PRD-07 · ADR-298): ganados, canjeados, vencidos,
    -- revertidos y ajustados. amount = puntos con signo.
    (select 'points', l.kind, l.id, l.created_at, l.points::numeric,
            '', 'ok', null::uuid, l.sale_id, coalesce(l.reason, ''),
            jsonb_build_object('amount', l.amount)
       from customer_points_ledger l
      where l.tenant_id = v_tenant and l.customer_id = p_customer
        and (p_kinds is null or 'points' = any (p_kinds))
        and p_store is null
        and (p_from is null or l.created_at >= p_from) and (p_to is null or l.created_at < p_to)
        and (p_before_at is null or (l.created_at, l.id) < (p_before_at, p_before_id))
      order by l.created_at desc, l.id desc
      limit v_lim + 1)
  ),
  page as (
    select ev.*, st.name as store_name
      from ev
      left join stores st on st.id = ev.store_id
     order by ev.at desc, ev.id desc
     limit v_lim + 1
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'kind', p.kind, 'sub', p.sub, 'id', p.id, 'at', p.at, 'amount', round(coalesce(p.amount, 0), 2),
           'ref', p.ref, 'status', p.status, 'store_id', p.store_id, 'store_name', p.store_name,
           'sale_id', p.sale_id, 'detail', nullif(p.detail, ''), 'extra', p.extra)
           order by p.at desc, p.id desc), '[]'::jsonb),
         count(*)
    into v_items, v_n
    from page p;

  -- Hay más: se corta en el límite y el cursor es la última fila mostrada.
  if v_n > v_lim then
    v_items := (select jsonb_agg(e order by o) from jsonb_array_elements(v_items) with ordinality as x(e, o) where o <= v_lim);
    v_last := v_items -> (v_lim - 1);
    return jsonb_build_object('items', v_items,
                              'next_cursor', jsonb_build_object('at', v_last -> 'at', 'id', v_last -> 'id'));
  end if;
  return jsonb_build_object('items', v_items, 'next_cursor', null);
end;
$function$
;
revoke all on function public.customer_360_timeline(uuid, text[], timestamptz, timestamptz, uuid, integer, timestamptz, uuid) from public, anon;
grant execute on function public.customer_360_timeline(uuid, text[], timestamptz, timestamptz, uuid, integer, timestamptz, uuid) to authenticated;
