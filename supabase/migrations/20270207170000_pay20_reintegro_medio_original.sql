-- =============================================================================
-- 20270207170000_pay20_reintegro_medio_original  (PAY-20 · ADR-067, adenda)
--
-- Reintegro por el medio original dentro del wizard de devolución, además de
-- Mercado Pago: Talo, Ualá Bis y dLocal Go.
--
-- Mismo flujo de dos tiempos que H21h (20261030100100):
--   1) return_sale_v2 registra la devolución y la pata del medio en
--      mp_refunds (provider_key = talo | ualabis | dlocalgo) en 'pending'.
--      Parámetro nuevo p_refund_provider (default null = Mercado Pago): la
--      llamada actual de 9 argumentos sigue igual.
--   2) La Edge del medio (talo / ualabis / dlocalgo, action 'refund' con
--      return_refund_id) toma la fila con _mp_refund_claim(p_provider), pide la
--      devolución con su lógica de siempre (talo_refunds / ualabis_refunds /
--      dlocalgo_refunds) y la cierra con _mp_refund_finish.
--   3) Si el medio la rechaza, mp_refund_fallback la pasa a efectivo o vale.
--
-- Gating (decisión por defecto de la tarjeta): reintegro_mp + la feature del
-- medio (tenant_has_feature_for), sin feature nueva. PIN: 'reintegro_mp'.
-- Ualá Bis y dLocal Go sólo devuelven el cobro completo: una devolución parcial
-- no ofrece el reintegro por esos medios (provider_refund_full_only). Talo
-- devuelve el total o una parte.
--
--   A) sale_returns.refund_method acepta talo / ualabis / dlocalgo.
--   B) talo_refunds.kind 'return' (parcial por devolución); el índice de
--      "una devolución hecha por tipo" no aplica a ese tipo.
--   C) provider_refund_partial(medio) y _provider_refundable(tenant, pago).
--   D) provider_refund_options(venta) para el wizard.
--   E) return_sale_v2 (copia de 20261108600000 + p_refund_provider).
--   F) _mp_refund_claim con p_provider (sin él, sólo filas de Mercado Pago:
--      la Edge mp_refund no puede tomar una fila de otro medio) y p_intent
--      (se valida antes de tocar la pata); una pata de otro medio trabada en
--      'processing' pasa a 'error' en vez de volver a mandarse.
--   B') return_refund_id en talo_refunds / ualabis_refunds / dlocalgo_refunds.
--   G) _mp_refund_finish: payment_disputes sólo para Mercado Pago.
--   H) mp_refund_fallback: textos por medio y refund_method de cualquier medio;
--      no paga en efectivo o vale si la plata del medio pudo haber salido.
--   I) acc_sync_sale_return (copia de 20270204130000): el asiento del
--      reintegro por el medio va a su cuenta de cobro ('*:<medio>').
--
-- Compatible hacia atrás: el front de main sigue llamando return_sale_v2 con 9
-- argumentos y mp_refund_options no cambia (sólo Mercado Pago).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) sale_returns
-- -----------------------------------------------------------------------------
alter table sale_returns drop constraint if exists sale_returns_refund_method_check;
alter table sale_returns add constraint sale_returns_refund_method_check
  check (refund_method in ('cash', 'store_credit', 'account', 'mercadopago', 'talo', 'ualabis', 'dlocalgo'));

comment on table mp_refunds is
  'ADR-067 (PAY-20): reintegros por el medio original de una devolución (Mercado Pago, Talo, Ualá Bis, dLocal Go). Escritura sólo por RPC (return_sale_v2, _mp_refund_claim/_finish, mp_refund_fallback).';

-- -----------------------------------------------------------------------------
-- B) talo_refunds: devolución parcial por una devolución de mercadería
-- -----------------------------------------------------------------------------
alter table talo_refunds drop constraint if exists talo_refunds_kind_check;
alter table talo_refunds add constraint talo_refunds_kind_check
  check (kind in ('full', 'excess', 'return'));
-- Varias devoluciones parciales hechas del mismo cobro son válidas; el tope lo
-- pone lo cobrado menos lo devuelto (Talo y _provider_refundable).
drop index if exists talo_refunds_done_uniq;
create unique index if not exists talo_refunds_done_uniq
  on talo_refunds (intent_id, kind) where status = 'refunded' and kind in ('full', 'excess');

-- Fila de la tabla del medio ↔ pata de la devolución (mp_refunds) que la pidió.
-- Sirve para no contar dos veces lo devuelto, para no volver a mandar un pedido
-- que ya salió (reintento) y para no pasar a efectivo o vale lo que el medio
-- pudo haber devuelto.
alter table talo_refunds add column if not exists return_refund_id uuid references mp_refunds(id) on delete set null;
alter table ualabis_refunds add column if not exists return_refund_id uuid references mp_refunds(id) on delete set null;
alter table dlocalgo_refunds add column if not exists return_refund_id uuid references mp_refunds(id) on delete set null;
create index if not exists talo_refunds_return_refund_idx on talo_refunds (return_refund_id) where return_refund_id is not null;
create index if not exists ualabis_refunds_return_refund_idx on ualabis_refunds (return_refund_id) where return_refund_id is not null;
create index if not exists dlocalgo_refunds_return_refund_idx on dlocalgo_refunds (return_refund_id) where return_refund_id is not null;

-- -----------------------------------------------------------------------------
-- C) Qué medios devuelven una parte y cuánto queda por devolver
-- -----------------------------------------------------------------------------
-- Espejo de lib/payments/refundProviders.ts (partial).
create or replace function provider_refund_partial(p_provider text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(p_provider in ('mercadopago', 'mercadopago_point', 'talo'), false)
$$;
revoke all on function provider_refund_partial(text) from public, anon;
grant execute on function provider_refund_partial(text) to authenticated, service_role;

-- Cobro de Talo, Ualá Bis o dLocal Go de una venta: mismas columnas que
-- _mp_refundable. Lo reintegrado = patas de devolución vivas (mp_refunds) +
-- devoluciones vivas o hechas de Talo de cualquier tipo (Cobros QR, una
-- diferencia, o la fila de una pata que ya no está viva), sin contar dos veces
-- la fila de una pata viva. Ualá Bis y dLocal Go: una sola devolución por cobro (índice
-- único de sus tablas), así que con una viva o hecha no queda nada; y como
-- devuelven el cobro completo, el pago de la venta tiene que cubrir el intent.
-- Sin plazo propio conocido: expired = false (el medio decide al pedirla).
create or replace function _provider_refundable(p_tenant uuid, p_payment uuid)
returns table (
  payment_id   uuid,
  sale_id      uuid,
  intent_id    uuid,
  provider_key text,
  paid         numeric,
  refunded     numeric,
  refundable   numeric,
  expired      boolean,
  paid_at      timestamptz
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with p as (
    select pa.id, pa.sale_id, pa.amount, pa.created_at,
           case when pa.reference ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                then pa.reference::uuid end as intent_ref
      from payments pa
     where pa.id = p_payment and pa.tenant_id = p_tenant
  ),
  i as (
    select p.*, it.id as iid, it.provider_key as pkey, it.amount as iamount
      from p
      join mp_payment_intents it on it.id = p.intent_ref and it.tenant_id = p_tenant
     where it.provider_key in ('talo', 'ualabis', 'dlocalgo') and it.status = 'approved'
  ),
  r as (
    select coalesce(sum(m.amount), 0) as pos_refunded
      from mp_refunds m, i
     where m.payment_id = i.id and m.tenant_id = p_tenant
       and m.status in ('pending', 'processing', 'approved', 'in_process', 'error')
  ),
  t as (
    select coalesce(sum(tr.amount), 0) as talo_refunded
      from talo_refunds tr, i
     where tr.intent_id = i.iid and tr.tenant_id = p_tenant
       and tr.status in ('requested', 'initiated', 'refunded')
       and not exists (select 1 from mp_refunds m
                        where m.id = tr.return_refund_id
                          and m.status in ('pending', 'processing', 'approved', 'in_process', 'error'))
  ),
  l as (
    -- Devolución viva o hecha en la tabla del medio (Cobros QR o una pata).
    select (exists (select 1 from ualabis_refunds u, i
                     where u.intent_id = i.iid and u.tenant_id = p_tenant
                       and u.status in ('requested', 'initiated', 'refunded'))
         or exists (select 1 from dlocalgo_refunds d, i
                     where d.intent_id = i.iid and d.tenant_id = p_tenant
                       and d.status in ('requested', 'initiated', 'refunded'))) as taken
  )
  select i.id, i.sale_id, i.iid, i.pkey,
         round(least(i.amount, i.iamount), 2),
         round(r.pos_refunded + case when i.pkey = 'talo' then t.talo_refunded else 0 end, 2),
         case
           when i.pkey = 'talo' then greatest(round(least(i.amount, i.iamount) - r.pos_refunded - t.talo_refunded, 2), 0)
           when l.taken or r.pos_refunded > 0 or i.amount + 0.001 < i.iamount then 0
           else round(i.iamount, 2)
         end,
         false,
         i.created_at
    from i, r, t, l;
$$;
revoke all on function _provider_refundable(uuid, uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) Opciones del wizard (Talo, Ualá Bis, dLocal Go)
-- -----------------------------------------------------------------------------
-- Como mp_refund_options: features, si quien opera es supervisor y los cobros
-- de esos medios en la venta con lo que se puede devolver de cada uno.
create or replace function provider_refund_options(p_sale_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_store  uuid;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  select store_id into v_store from sales where id = p_sale_id and tenant_id = v_tenant;
  if not found then raise exception 'sale_not_found'; end if;
  if v_store is not null and not coalesce(user_can_access_store(v_store), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'feature', tenant_has_feature_for(v_tenant, 'reintegro_mp'),
    'is_supervisor', is_supervisor(v_tenant, auth.uid()),
    'providers', jsonb_build_object(
      'talo', tenant_has_feature_for(v_tenant, 'talo'),
      'ualabis', tenant_has_feature_for(v_tenant, 'ualabis'),
      'dlocalgo', tenant_has_feature_for(v_tenant, 'dlocalgo')),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object(
               'payment_id', x.payment_id, 'intent_id', x.intent_id, 'provider_key', x.provider_key,
               'paid', x.paid, 'refunded', x.refunded, 'refundable', x.refundable,
               'expired', x.expired, 'paid_at', x.paid_at)
               order by x.paid_at)
        from payments pa
        cross join lateral _provider_refundable(v_tenant, pa.id) x
       where pa.tenant_id = v_tenant and pa.sale_id = p_sale_id), '[]'::jsonb));
end;
$$;
revoke all on function provider_refund_options(uuid) from public, anon;
grant execute on function provider_refund_options(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- E) return_sale_v2: copia exacta de 20261108600000_perf_f4_create_sale_tenant
--    (A.2) + p_refund_provider. Con null o 'mercadopago' es la de siempre.
-- -----------------------------------------------------------------------------
drop function if exists public.return_sale_v2(uuid, jsonb, uuid, text, uuid, uuid[], uuid, uuid, numeric);

create or replace function return_sale_v2(
  p_sale_id uuid,
  p_items jsonb,
  p_reason_id uuid default null,
  p_refund text default 'cash',
  p_customer_id uuid default null,
  p_allowed_branch_ids uuid[] default null,
  p_cash_shift_id uuid default null,
  p_mp_payment_id uuid default null,
  p_mp_amount numeric default null, -- PAY-20 era: p_mp_amount numeric default null
  p_refund_provider text default null -- PAY-20
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant   uuid := current_tenant_id();
  v_sale     record;
  v_reason   record;
  v_dest     text := 'resale';
  v_reason_label text;
  v_store    uuid;
  v_shift    uuid;
  v_number   bigint;
  v_total    numeric := 0;
  v_ret      uuid;
  v_it       record;
  v_si       record;
  v_unit     numeric;
  v_qty      numeric;
  v_line     numeric;
  v_ratio    numeric := 1;
  v_policy   text := 'cashier_choice';
  v_validity int;
  v_refund   text;
  v_customer uuid;
  v_voucher_id uuid;
  v_voucher_code text;
  v_expires  timestamptz;
  v_restock  text;
  -- CC v2: parte acreditada en la cuenta corriente.
  v_acc      numeric := 0;
  -- H21h: parte por Mercado Pago y resto por el medio elegido.
  v_mp_req   boolean := coalesce(p_mp_amount, 0) > 0;
  v_mp       numeric := 0;
  v_rest     numeric := 0;
  v_mpi      record;
  v_mp_id    uuid;
  v_sup      uuid;
  -- PAY-20: medio original de la pata (null = Mercado Pago, como antes).
  v_prov     text := lower(coalesce(nullif(btrim(p_refund_provider), ''), 'mercadopago')); -- PAY-20
  -- ADR-088 (ADR-074): promo repartida por línea en la venta.
  v_promo_alloc numeric := 0;
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  -- BUG A: no se opera con la cuenta bloqueada por falta de pago.
  perform assert_account_active(v_tenant);
  -- CC v2: se acepta el reintegro a la cuenta corriente.
  if p_refund not in ('cash','store_credit','account') then raise exception 'invalid_refund'; end if;

  select * into v_sale from sales where id = p_sale_id and tenant_id = v_tenant;
  if not found then raise exception 'sale_not_found'; end if;
  if v_sale.status <> 'completed' then raise exception 'sale_not_returnable'; end if;

  -- H21h: validaciones de la pata Mercado Pago antes de tocar nada.
  -- PAY-20 >>>
  if v_mp_req and v_prov <> 'mercadopago' then
    -- PAY-20: Talo, Ualá Bis o dLocal Go. Gating: reintegro_mp + la feature
    -- del medio (ADR-067, adenda). Sin el ajuste mp_refunds_enabled (es de MP).
    if v_prov not in ('talo', 'ualabis', 'dlocalgo') then raise exception 'invalid_refund_provider'; end if;
    if not tenant_has_feature_for(v_tenant, 'reintegro_mp') then
      raise exception 'feature_not_in_plan: reintegro_mp' using errcode = '42501';
    end if;
    if not tenant_has_feature_for(v_tenant, v_prov) then
      raise exception 'feature_not_in_plan: %', v_prov using errcode = '42501';
    end if;
    if p_reason_id is null then raise exception 'provider_refund_reason_required'; end if;
    if p_mp_payment_id is null then raise exception 'provider_payment_required'; end if;
    perform 1 from payments where id = p_mp_payment_id and tenant_id = v_tenant for update;
    select * into v_mpi from _provider_refundable(v_tenant, p_mp_payment_id);
    if v_mpi.payment_id is null or v_mpi.sale_id is distinct from p_sale_id
       or v_mpi.provider_key is distinct from v_prov then
      raise exception 'provider_payment_not_refundable';
    end if;
    v_mp := round(p_mp_amount, 2);
    if v_mp > v_mpi.refundable + 0.001 then raise exception 'provider_amount_exceeds_refundable'; end if;
    -- Ualá Bis y dLocal Go sólo devuelven el cobro completo.
    if not provider_refund_partial(v_prov) and abs(v_mp - v_mpi.refundable) > 0.001 then
      raise exception 'provider_refund_full_only';
    end if;
  -- <<< PAY-20
  elsif v_mp_req then -- PAY-20 era: if v_mp_req then
    if not tenant_has_feature_for(v_tenant, 'reintegro_mp') then
      raise exception 'feature_not_in_plan: reintegro_mp' using errcode = '42501';
    end if;
    if not coalesce((select (config ->> 'mp_refunds_enabled')::boolean from tenant_payment_methods
                      where tenant_id = v_tenant and provider_key = 'mercadopago'), false) then
      raise exception 'mp_refunds_disabled';
    end if;
    if p_reason_id is null then raise exception 'mp_refund_reason_required'; end if;
    if p_mp_payment_id is null then raise exception 'mp_payment_required'; end if;
    -- Un reintegro a la vez por cobro (lo que se resta lo leen las filas).
    perform 1 from payments where id = p_mp_payment_id and tenant_id = v_tenant for update;
    select * into v_mpi from _mp_refundable(v_tenant, p_mp_payment_id);
    if v_mpi.payment_id is null or v_mpi.sale_id is distinct from p_sale_id then
      raise exception 'mp_payment_not_refundable';
    end if;
    if v_mpi.expired then raise exception 'mp_refund_period_expired'; end if;
    v_mp := round(p_mp_amount, 2);
    if v_mp > v_mpi.refundable + 0.001 then raise exception 'mp_amount_exceeds_refundable'; end if;
  end if;

  select coalesce(return_policy, 'cashier_choice'), voucher_validity_months
    into v_policy, v_validity
  from pos_settings where tenant_id = v_tenant;
  if not found then v_policy := 'cashier_choice'; end if;

  v_refund := p_refund;
  -- CC v2: el reintegro a la cuenta corriente (cancelar deuda) no lo pisa la
  -- política de devoluciones (que rige efectivo vs vale).
  if v_refund <> 'account' then
    if v_policy = 'always_credit' then v_refund := 'store_credit';
    elsif v_policy = 'always_cash' then v_refund := 'cash';
    end if;
  end if;

  v_customer := coalesce(v_sale.customer_id, p_customer_id);
  -- H21h: con pata MP el cliente del vale se exige después, si queda resto.
  if v_refund = 'store_credit' and v_customer is null and not v_mp_req then
    raise exception 'store_credit_needs_customer';
  end if;
  if v_refund = 'account' and v_sale.customer_id is null then
    raise exception 'account_needs_customer';
  end if;

  if p_reason_id is not null then
    select * into v_reason from return_reasons
      where id = p_reason_id and tenant_id = v_tenant and deleted_at is null;
    if found then
      v_dest := coalesce(v_reason.stock_destination, 'resale');
      v_reason_label := v_reason.label;
    end if;
  end if;
  v_restock := case v_dest
                 when 'resale' then 'stock'
                 when 'warehouse' then 'review'
                 when 'review' then 'review'
                 else 'discard'
               end;

  if v_sale.subtotal is not null and v_sale.subtotal > 0 then
    v_ratio := v_sale.total / v_sale.subtotal;
  end if;
  -- ADR-088 (ADR-074): con la promo repartida por línea, cada línea se toma neta
  -- de su promo y el resto de los ajustes (descuento manual, cupón, redondeo,
  -- percepciones, envío) se prorratea sobre lo que queda. Así la suma de todas
  -- las devoluciones sigue dando el total de la venta. Sin reparto, como antes.
  select coalesce(sum(si.promo_discount), 0) into v_promo_alloc
    from sale_items si where si.sale_id = p_sale_id;
  if v_promo_alloc > 0 and coalesce(v_sale.subtotal, 0) - v_promo_alloc > 0 then
    v_ratio := v_sale.total / (v_sale.subtotal - v_promo_alloc);
  else
    v_promo_alloc := 0;
  end if;

  -- F17 · H90: turno y sucursal de la caja en uso; el reingreso de stock va a
  -- esa sucursal (o a la de la venta si no hay turno y no hace falta).
  -- H21h: con pata MP el turno se exige después, sólo si queda resto en efectivo.
  select r.o_shift_id, r.o_store_id into v_shift, v_store
    from resolve_sale_shift(p_cash_shift_id, v_refund = 'cash' and not v_mp_req) r;
  v_store := coalesce(v_store, v_sale.store_id);

  if v_refund = 'cash' and not v_mp_req then
    if v_shift is null then raise exception 'no_open_shift'; end if;
  end if;

  -- Correlativo de devolución con advisory lock por tenant.
  perform pg_advisory_xact_lock(hashtext('sale_return_number:' || v_tenant::text));

  select coalesce(max(number), 0) + 1 into v_number from sale_returns where tenant_id = v_tenant;
  -- ADR-093: tenant_id explícito.
  insert into sale_returns (tenant_id, sale_id, customer_id, number, reason, refund_method, total)
  values (v_tenant, p_sale_id, v_customer, v_number, v_reason_label, v_refund, 0)
  returning id into v_ret;

  for v_it in
    select * from jsonb_to_recordset(p_items) as x(sale_item_id uuid, quantity numeric)
  loop
    v_qty := coalesce(v_it.quantity, 0);
    if v_qty <= 0 then continue; end if;

    select * into v_si from sale_items
      where id = v_it.sale_item_id and sale_id = p_sale_id for update;
    if not found then raise exception 'item_not_found'; end if;
    if v_qty > (v_si.quantity - coalesce(v_si.returned_qty, 0)) then
      raise exception 'qty_exceeds';
    end if;

    v_unit := case when v_si.quantity > 0 then v_si.subtotal / v_si.quantity else v_si.unit_price end;
    -- ADR-088 (ADR-074): neto de la promo de la línea.
    if v_promo_alloc > 0 and v_si.quantity > 0 then
      v_unit := (v_si.subtotal - coalesce(v_si.promo_discount, 0)) / v_si.quantity;
    end if;
    v_line := round(v_unit * v_qty * v_ratio, 2);
    v_total := v_total + v_line;

    insert into sale_return_items (return_id, sale_item_id, product_id, quantity, unit_price, subtotal, restock)
    values (v_ret, v_si.id, v_si.product_id, v_qty, v_unit, v_line, v_restock);

    update sale_items set returned_qty = coalesce(returned_qty, 0) + v_qty where id = v_si.id;

    if v_dest = 'resale' and v_si.product_id is not null then
      update products set stock = stock + v_qty, updated_at = now()
        where id = v_si.product_id and tenant_id = v_tenant and track_stock;
      if found then
        insert into stock_movements (tenant_id, product_id, store_id, delta, reason, reference_id)
        values (v_tenant, v_si.product_id, v_store, v_qty, 'return', v_ret);
        insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
        values (v_tenant, auth.uid(), 'stock_movements', v_si.product_id, 'return_restock',
          jsonb_build_object('return_id', v_ret, 'product_id', v_si.product_id,
            'qty', v_qty, 'destination', v_dest));
      end if;
    end if;
  end loop;

  if v_total <= 0 then raise exception 'empty_return'; end if;
  update sale_returns set total = v_total where id = v_ret;

  -- H21h: parte por Mercado Pago (nunca más que lo devuelto) y resto.
  if v_mp_req then
    if v_mp > v_total + 0.001 then raise exception 'mp_amount_exceeds_return'; end if;
    v_mp := least(v_mp, v_total);
    v_rest := round(v_total - v_mp, 2);
    if v_rest > 0 and v_refund = 'store_credit' and v_customer is null then
      raise exception 'store_credit_needs_customer';
    end if;
    if v_rest > 0 and v_refund = 'cash' and v_shift is null then
      raise exception 'no_open_shift';
    end if;
    -- Rol supervisor o PIN 'reintegro_mp' (token en el header).
    v_sup := require_supervisor('reintegro_mp', v_mp, p_sale_id);

    insert into mp_refunds (tenant_id, sale_id, sale_return_id, payment_id, intent_id, store_id, provider_key,
                            amount, requested_by, authorized_by, mp_env, secret_store_id)
    select v_tenant, p_sale_id, v_ret, v_mpi.payment_id, v_mpi.intent_id, v_sale.store_id, v_mpi.provider_key,
           v_mp, auth.uid(), coalesce(v_sup, auth.uid()), it.mp_env, it.secret_store_id
      from mp_payment_intents it where it.id = v_mpi.intent_id
    returning id into v_mp_id;

    update sale_returns
       set mp_refund_amount = v_mp,
           refund_method = case when v_rest <= 0 then v_prov else refund_method end -- PAY-20 era: refund_method = case when v_rest <= 0 then 'mercadopago' else refund_method end
     where id = v_ret;

    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), 'mp_refunds', v_mp_id, 'mp_refund_requested',
      jsonb_build_object('return_id', v_ret, 'sale_id', p_sale_id, 'payment_id', v_mpi.payment_id,
        'amount', v_mp, 'refundable_before', v_mpi.refundable, 'authorized_by', v_sup, -- PAY-20 era: 'amount', v_mp, 'refundable_before', v_mpi.refundable, 'authorized_by', v_sup));
        'provider', v_prov)); -- PAY-20
  else
    v_rest := v_total;
  end if;

  -- CC v2: lo pagado con cuenta corriente vuelve a la cuenta (no en efectivo);
  -- con reintegro 'account' vuelve todo a la cuenta. El vale no cambia (el
  -- cambio de mercadería lo usa y la deuda original sigue correspondiendo).
  -- H21h: sobre el resto (lo que no va por Mercado Pago).
  if v_rest > 0 and v_refund in ('cash', 'account') then
    v_acc := account_return_credit(p_sale_id, v_rest, v_refund = 'account',
                                   'Devolución #' || v_number || ' venta #' || v_sale.number);
    update sale_returns
       set account_credited = v_acc,
           refund_method = case when v_mp <= 0 and (v_refund = 'account' or v_acc >= v_total) then 'account'
                                else refund_method end
     where id = v_ret;
  end if;

  if v_rest > 0 and v_refund = 'cash' then
    if v_rest - v_acc > 0 then
      -- ADR-093: tenant_id explícito.
      insert into cash_movements (tenant_id, cash_shift_id, type, amount, payment_method, reason, reference_id)
      values (v_tenant, v_shift, 'expense', v_rest - v_acc, 'cash', 'Devolución venta #' || v_sale.number, v_ret);
    end if;
  elsif v_rest > 0 and v_refund = 'store_credit' then
    v_expires := case when v_validity is not null
                      then now() + make_interval(months => v_validity)
                      else null end;
    v_voucher_code := gen_voucher_code();
    insert into store_credit_vouchers
      (tenant_id, code, amount, customer_id, status, expires_at, allowed_branch_ids, sale_return_id)
    values
      (v_tenant, v_voucher_code, v_rest, v_customer, 'active', v_expires, p_allowed_branch_ids, v_ret)
    returning id into v_voucher_id;

    -- ADR-093: tenant_id explícito.
    insert into store_credit_movements (tenant_id, customer_id, delta, reason, sale_return_id, voucher_id)
    values (v_tenant, v_customer, v_rest, 'Vale ' || v_voucher_code || ' (dev #' || v_number || ')', v_ret, v_voucher_id);

    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), 'store_credit_vouchers', v_voucher_id, 'voucher_issued',
      jsonb_build_object('code', v_voucher_code, 'amount', v_rest, 'customer_id', v_customer,
        'expires_at', v_expires, 'allowed_branch_ids', p_allowed_branch_ids, 'return_id', v_ret));
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'sale_returns', v_ret, 'return_created',
    jsonb_build_object('number', v_number, 'sale_id', p_sale_id, 'total', v_total,
      'refund', v_refund, 'reason_id', p_reason_id, 'stock_destination', v_dest,
      'mp_amount', v_mp, 'mp_refund_id', v_mp_id, -- PAY-20 era: 'mp_amount', v_mp, 'mp_refund_id', v_mp_id));
      'refund_provider', case when v_mp_req then v_prov end)); -- PAY-20

  return jsonb_build_object(
    'return_id', v_ret, 'number', v_number, 'total', v_total,
    'refund', v_refund, 'stock_destination', v_dest,
    'voucher_code', v_voucher_code, 'voucher_expires_at', v_expires,
    'account_credited', v_acc,
    'cash_refund', case when v_refund = 'cash' and v_rest > 0 then v_rest - v_acc else 0 end,
    'mp_amount', v_mp,
    'mp_refund_id', v_mp_id,
    'rest_amount', v_rest, -- PAY-20 era: 'rest_amount', v_rest
    'refund_provider', case when v_mp_req then v_prov end -- PAY-20
  );
end;
$$;

revoke all on function public.return_sale_v2(uuid, jsonb, uuid, text, uuid, uuid[], uuid, uuid, numeric, text) from public, anon;
grant execute on function public.return_sale_v2(uuid, jsonb, uuid, text, uuid, uuid[], uuid, uuid, numeric, text) to authenticated;

-- -----------------------------------------------------------------------------
-- F) _mp_refund_claim: copia de 20261030100100 + p_provider
-- -----------------------------------------------------------------------------
-- Sin p_provider (la Edge mp_refund de siempre) sólo toma filas de Mercado
-- Pago; con él, sólo filas de ese medio. Así ninguna Edge pide la devolución
-- de un cobro de otro medio. p_intent: el cobro que la Edge cargó; si no es el
-- de la pata, se rechaza ANTES de tocarla (nadie puede mover una pata ajena a
-- 'failed' pasando otro intent).
-- Pata de otro medio trabada en 'processing' más de 2 minutos: no se vuelve a
-- mandar a ciegas (Talo, Ualá Bis y dLocal Go no tienen clave de idempotencia
-- en su API). Pasa a 'error' (stale_processing): el reintento primero mira la
-- fila del medio enlazada a la pata (returnRefundLeg.priorAttempt) y sólo
-- vuelve a pedir si nunca salió.
drop function if exists public._mp_refund_claim(uuid, uuid, uuid);
create or replace function _mp_refund_claim(
  p_id       uuid,
  p_tenant   uuid,
  p_user     uuid,
  p_provider text default null,
  p_intent   uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v   mp_refunds%rowtype;
  v_i mp_payment_intents%rowtype;
  v_role text;
begin
  select * into v from mp_refunds where id = p_id and tenant_id = p_tenant for update;
  if not found then return jsonb_build_object('error', 'refund_not_found'); end if;
  if (p_provider is null and v.provider_key not in ('mercadopago', 'mercadopago_point'))
     or (p_provider is not null and v.provider_key is distinct from p_provider) then
    return jsonb_build_object('error', 'provider_mismatch');
  end if;
  if p_intent is not null and v.intent_id is distinct from p_intent then
    return jsonb_build_object('error', 'intent_mismatch');
  end if;
  select role into v_role from tenant_users
   where tenant_id = p_tenant and user_id = p_user and status = 'active';
  if v_role is null or (v.requested_by is distinct from p_user and v_role not in ('owner', 'manager')) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if not tenant_has_feature_for(p_tenant, 'reintegro_mp') then
    return jsonb_build_object('error', 'feature_not_in_plan');
  end if;
  if v.status in ('approved', 'in_process', 'fallback') then
    return jsonb_build_object('error', 'already_final', 'status', v.status, 'mp_refund_id', v.mp_refund_id);
  end if;
  if v.status = 'processing' and v.updated_at > now() - interval '2 minutes' then
    return jsonb_build_object('error', 'in_progress');
  end if;
  if v.status = 'processing' and v.provider_key not in ('mercadopago', 'mercadopago_point') then
    update mp_refunds set status = 'error', error_code = 'stale_processing' where id = v.id;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (p_tenant, p_user, 'mp_refunds', v.id, 'mp_refund_error',
            jsonb_build_object('error_code', 'stale_processing', 'provider', v.provider_key,
                               'sale_id', v.sale_id, 'return_id', v.sale_return_id));
    return jsonb_build_object('error', 'stale_processing');
  end if;
  select * into v_i from mp_payment_intents where id = v.intent_id and tenant_id = p_tenant;
  if not found then return jsonb_build_object('error', 'intent_not_found'); end if;

  update mp_refunds
     set status = 'processing', attempts = attempts + 1,
         idem_seq = idem_seq + case when v.status = 'failed' then 1 else 0 end
   where id = v.id
  returning * into v;

  return jsonb_build_object(
    'id', v.id, 'amount', v.amount, 'attempts', v.attempts,
    'idempotency_key', v.id::text || ':' || v.idem_seq::text,
    'sale_id', v.sale_id, 'payment_id', v.payment_id, 'intent_id', v.intent_id,
    'provider_key', v_i.provider_key,
    'mp_payment_id', v_i.mp_payment_id, 'mp_order_id', v_i.mp_order_id,
    'mp_env', coalesce(v.mp_env, v_i.mp_env), 'secret_store_id', coalesce(v.secret_store_id, v_i.secret_store_id),
    'provider_payment_id', v.provider_payment_id);
end;
$$;
revoke all on function _mp_refund_claim(uuid, uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function _mp_refund_claim(uuid, uuid, uuid, text, uuid) to service_role;

-- -----------------------------------------------------------------------------
-- G) _mp_refund_finish: copia de 20261030100100; payment_disputes (ADR-064)
--    sólo para Mercado Pago.
-- -----------------------------------------------------------------------------
create or replace function _mp_refund_finish(
  p_id                  uuid,
  p_tenant              uuid,
  p_user                uuid,
  p_status              text,
  p_mp_refund_id        text default null,
  p_mp_status           text default null,
  p_error_code          text default null,
  p_error_detail        text default null,
  p_provider_payment_id text default null,
  p_raw                 jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v       mp_refunds%rowtype;
  v_ppid  text := nullif(left(btrim(coalesce(p_provider_payment_id, '')), 80), '');
  v_rid   text := nullif(left(btrim(coalesce(p_mp_refund_id, '')), 80), '');
begin
  if p_status not in ('approved', 'in_process', 'failed', 'error') then raise exception 'invalid_status'; end if;
  select * into v from mp_refunds where id = p_id and tenant_id = p_tenant for update;
  if not found then raise exception 'refund_not_found'; end if;
  if v.status <> 'processing' then
    return jsonb_build_object('status', v.status, 'unchanged', true);
  end if;

  update mp_refunds set
    status              = p_status,
    mp_refund_id        = coalesce(v_rid, mp_refund_id),
    mp_status           = left(p_mp_status, 40),
    error_code          = case when p_status in ('failed', 'error') then left(p_error_code, 60) end,
    error_detail        = case when p_status in ('failed', 'error') then left(p_error_detail, 300) end,
    provider_payment_id = coalesce(v_ppid, provider_payment_id),
    completed_at        = case when p_status in ('approved', 'in_process', 'failed') then now() end,
    raw                 = coalesce(p_raw, raw)
  where id = v.id;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (p_tenant, p_user, 'mp_refunds', v.id,
          case p_status when 'approved' then 'mp_refund_approved'
                        when 'in_process' then 'mp_refund_in_process'
                        when 'failed' then 'mp_refund_failed'
                        else 'mp_refund_error' end,
          jsonb_build_object('amount', v.amount, 'mp_refund_id', v_rid, 'mp_status', p_mp_status,
                             'error_code', p_error_code, 'sale_id', v.sale_id, 'return_id', v.sale_return_id,
                             'provider_payment_id', coalesce(v_ppid, v.provider_payment_id),
                             'provider', v.provider_key));

  -- ADR-064: la devolución queda registrada como hecha desde el POS. Si la
  -- sincronización ya la había traído, se corrige el origen y no avisa.
  -- PAY-20: sólo Mercado Pago (los otros medios no sincronizan disputas).
  if v.provider_key in ('mercadopago', 'mercadopago_point')
     and p_status in ('approved', 'in_process') and v_rid is not null and coalesce(v_ppid, v.provider_payment_id) is not null then
    insert into payment_disputes (tenant_id, provider_key, kind, dispute_key, provider_payment_id, provider_case_id,
                                  scope_store_id, payment_id, sale_id, intent_id, amount, currency, status,
                                  provider_status, refund_source, origin, occurred_at, resolved_at, raw)
    values (p_tenant, 'mercadopago', 'refund', 'mp_refund:' || v_rid, coalesce(v_ppid, v.provider_payment_id), v_rid,
            v.secret_store_id, v.payment_id, v.sale_id, v.intent_id, v.amount, 'ARS',
            case when p_status = 'approved' then 'refunded' else 'open' end,
            left(p_mp_status, 40), 'pos', 'pos', now(),
            case when p_status = 'approved' then now() end,
            jsonb_build_object('mp_refund_row', v.id))
    on conflict (tenant_id, provider_key, dispute_key) do update
      set origin = 'pos',
          payment_id = coalesce(payment_disputes.payment_id, excluded.payment_id),
          sale_id = coalesce(payment_disputes.sale_id, excluded.sale_id),
          intent_id = coalesce(payment_disputes.intent_id, excluded.intent_id);
  end if;

  return jsonb_build_object('status', p_status, 'mp_refund_id', v_rid);
end;
$$;
revoke all on function _mp_refund_finish(uuid, uuid, uuid, text, text, text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function _mp_refund_finish(uuid, uuid, uuid, text, text, text, text, text, text, jsonb) to service_role;

-- -----------------------------------------------------------------------------
-- H) mp_refund_fallback: copia de 20261030100100 con el nombre del medio en
--    los textos y el refund_method de cualquier medio.
-- -----------------------------------------------------------------------------
create or replace function mp_refund_fallback(
  p_refund_id     uuid,
  p_method        text,
  p_cash_shift_id uuid default null,
  p_customer_id   uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v         mp_refunds%rowtype;
  v_sale    record;
  v_ret     record;
  v_shift   uuid;
  v_store   uuid;
  v_cust    uuid;
  v_code    text;
  v_vid     uuid;
  v_exp     timestamptz;
  v_valid   int;
  v_mov     uuid;
  v_label   text;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if p_method not in ('cash', 'store_credit') then raise exception 'invalid_method'; end if;
  select * into v from mp_refunds where id = p_refund_id and tenant_id = v_tenant for update;
  if not found then raise exception 'refund_not_found'; end if;
  if v.requested_by is distinct from auth.uid() and not is_tenant_manager() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if v.status not in ('failed', 'pending') then raise exception 'refund_not_fallbackable'; end if;
  -- PAY-20: con Talo, Ualá Bis o dLocal Go no se paga en efectivo o vale si la
  -- plata pudo haber salido: hay una devolución del medio viva o hecha
  -- enlazada a la pata, el medio dijo que ya se devolvió (tope superado) o la
  -- pata está marcada para revisar.
  if v.provider_key in ('talo', 'ualabis', 'dlocalgo') and (
       coalesce(v.error_code, '') ~* '(exceed|nothing_to_refund|already|needs_review|stale_processing)'
       or exists (select 1 from talo_refunds x where x.return_refund_id = v.id
                     and x.status in ('requested', 'initiated', 'refunded'))
       or exists (select 1 from ualabis_refunds x where x.return_refund_id = v.id
                     and x.status in ('requested', 'initiated', 'refunded'))
       or exists (select 1 from dlocalgo_refunds x where x.return_refund_id = v.id
                     and x.status in ('requested', 'initiated', 'refunded'))) then
    raise exception 'refund_needs_review';
  end if;
  select * into v_sale from sales where id = v.sale_id and tenant_id = v_tenant;
  select * into v_ret from sale_returns where id = v.sale_return_id and tenant_id = v_tenant;
  v_label := case v.provider_key when 'talo' then 'Talo'
                                 when 'ualabis' then 'Ualá Bis'
                                 when 'dlocalgo' then 'dLocal Go'
                                 else 'Mercado Pago' end;

  if p_method = 'cash' then
    perform assert_account_active(v_tenant);
    select r.o_shift_id, r.o_store_id into v_shift, v_store from resolve_sale_shift(p_cash_shift_id, true) r;
    if v_shift is null then raise exception 'no_open_shift'; end if;
    insert into cash_movements (cash_shift_id, type, amount, payment_method, reason, reference_id)
    values (v_shift, 'expense', v.amount, 'cash',
            'Devolución venta #' || v_sale.number || ' (' || v_label || ' no pudo)', v.sale_return_id)
    returning id into v_mov;
  else
    v_cust := coalesce(v_sale.customer_id, v_ret.customer_id, p_customer_id);
    if v_cust is null then raise exception 'store_credit_needs_customer'; end if;
    if not exists (select 1 from customers c where c.id = v_cust and c.tenant_id = v_tenant) then
      raise exception 'customer_not_found';
    end if;
    select voucher_validity_months into v_valid from pos_settings where tenant_id = v_tenant;
    v_exp := case when v_valid is not null then now() + make_interval(months => v_valid) end;
    v_code := gen_voucher_code();
    insert into store_credit_vouchers (tenant_id, code, amount, customer_id, status, expires_at, sale_return_id)
    values (v_tenant, v_code, v.amount, v_cust, 'active', v_exp, v.sale_return_id)
    returning id into v_vid;
    insert into store_credit_movements (customer_id, delta, reason, sale_return_id, voucher_id)
    values (v_cust, v.amount, 'Vale ' || v_code || ' (dev #' || v_ret.number || ', ' || v_label || ' no pudo)',
            v.sale_return_id, v_vid);
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), 'store_credit_vouchers', v_vid, 'voucher_issued',
      jsonb_build_object('code', v_code, 'amount', v.amount, 'customer_id', v_cust,
        'expires_at', v_exp, 'return_id', v.sale_return_id, 'mp_refund_id', v.id));
  end if;

  update mp_refunds
     set status = 'fallback', fallback_method = p_method, fallback_by = auth.uid(), fallback_at = now(),
         fallback_ref = coalesce(v_mov, v_vid)
   where id = v.id;
  update sale_returns
     set mp_refund_amount = greatest(mp_refund_amount - v.amount, 0),
         refund_method = case when refund_method in ('mercadopago', 'talo', 'ualabis', 'dlocalgo')
                              then p_method else refund_method end
   where id = v.sale_return_id;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'mp_refunds', v.id, 'mp_refund_fallback',
          jsonb_build_object('status', v.status, 'error_code', v.error_code),
          jsonb_build_object('method', p_method, 'amount', v.amount, 'return_id', v.sale_return_id,
                             'voucher_code', v_code, 'cash_shift_id', v_shift, 'provider', v.provider_key));

  return jsonb_build_object('method', p_method, 'amount', v.amount, 'voucher_code', v_code,
                            'voucher_expires_at', v_exp);
end;
$$;
revoke all on function mp_refund_fallback(uuid, text, uuid, uuid) from public, anon;
grant execute on function mp_refund_fallback(uuid, text, uuid, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- I) acc_sync_sale_return: definición viva (20270204130000, FIS-014) con el
--    reintegro por Talo, Ualá Bis o dLocal Go a la cuenta de cobro del medio.
-- -----------------------------------------------------------------------------
create or replace function acc_sync_sale_return(p_tenant uuid, p_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r sale_returns%rowtype;
  s sales%rowtype;
  cfg acc_settings%rowtype;
  v_lines jsonb := '[]'::jsonb;
  v_items jsonb;
  v_acc numeric;
  v_rest numeric;
  v_cost numeric;
  v_perc numeric := 0;
  v record;
begin
  select * into r from sale_returns where id = p_id and tenant_id = p_tenant;
  if not found or coalesce(r.total, 0) <= 0 then
    return;
  end if;
  select * into cfg from acc_settings where tenant_id = p_tenant;
  if acc_ar_date(r.created_at) < cfg.start_date or acc_entry_of(p_tenant, 'sale_return', r.id, 'return') is not null then
    return;
  end if;
  select * into s from sales where id = r.sale_id;

  -- FIS-014: la reversa de cada percepción baja su pasivo (como el asiento de la venta, H158).
  if cfg.vat_mode <> 'none'
     and exists (select 1 from sale_return_tax_lines t where t.return_id = r.id and t.tenant_id = p_tenant) then
    perform _acc_sales_tax_setup(p_tenant);
    for v in
      select t.tax, round(sum(-t.amount), 2) as amt
        from sale_return_tax_lines t
       where t.return_id = r.id and t.tenant_id = p_tenant
       group by t.tax
       order by t.tax loop
      continue when v.amt = 0;
      v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'percepcion_venta', v.tax, s.store_id),
                                     v.amt, 'Percepción ' || upper(v.tax));
      v_perc := v_perc + v.amt;
    end loop;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('amount', ri.subtotal, 'rate', pr.tax_rate)), '[]'::jsonb)
    into v_items
    from sale_return_items ri
    join sale_items si on si.id = ri.sale_item_id
    left join products pr on pr.id = si.product_id
   where ri.return_id = r.id;
  for v in select * from acc_vat_split(r.total - v_perc, v_items, cfg.vat_mode, cfg.default_vat_rate) loop
    v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'devoluciones_ventas', '*', s.store_id), v.net, 'Devolución');
    if v.vat <> 0 then
      v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'iva_df', acc_rate_text(v.rate), s.store_id),
                                     v.vat, 'IVA ' || acc_rate_text(v.rate) || ' %');
    end if;
  end loop;

  v_acc := least(coalesce(r.account_credited, 0), r.total);
  v_rest := r.total - v_acc;
  if v_acc > 0 then
    v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'cobro', 'account', s.store_id), -v_acc, 'A cuenta corriente');
  end if;
  if v_rest > 0 then
    v_lines := v_lines || acc_line(
      acc_account_for(p_tenant, 'cobro',
                      case r.refund_method when 'store_credit' then 'store_credit'
                                           when 'account' then 'account'
                                           when 'mercadopago' then '*:mercadopago'
                                           when 'talo' then '*:talo'
                                           when 'ualabis' then '*:ualabis'
                                           when 'dlocalgo' then '*:dlocalgo'
                                           else 'cash' end,
                      s.store_id),
      -v_rest, case r.refund_method when 'mercadopago' then 'Reintegro por Mercado Pago'
                                    when 'talo' then 'Reintegro por Talo'
                                    when 'ualabis' then 'Reintegro por Ualá Bis'
                                    when 'dlocalgo' then 'Reintegro por dLocal Go'
                                    else 'Reintegro' end);
  end if;

  if cfg.cmv_mode = 'perpetual' then
    -- H161: el costo con el que salió (el del renglón de la venta).
    select round(coalesce(sum(ri.quantity * coalesce(si.unit_cost, pr.cost, 0)), 0), 2) into v_cost
      from sale_return_items ri
      join sale_items si on si.id = ri.sale_item_id
      left join products pr on pr.id = si.product_id
     where ri.return_id = r.id and ri.restock = 'stock';
    if v_cost > 0 then
      v_lines := v_lines
        || acc_line(acc_account_for(p_tenant, 'mercaderias', '*', s.store_id), v_cost, 'Reingreso de mercadería')
        || acc_line(acc_account_for(p_tenant, 'cmv', '*', s.store_id), -v_cost, 'Costo de lo devuelto');
    end if;
  end if;

  perform acc_post(p_tenant, acc_ar_date(r.created_at), 'sale_return', r.id, 'return',
                   'Devolución #' || r.number || ' de la venta #' || s.number, s.store_id, v_lines);
end;
$$;
revoke all on function acc_sync_sale_return(uuid, uuid) from public, anon, authenticated;
