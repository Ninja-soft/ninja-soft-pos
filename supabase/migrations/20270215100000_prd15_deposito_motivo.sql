-- =============================================================================
-- 20270215100000_prd15_deposito_motivo  (PRD-15 · F11 · H33, ADR-312)
--
-- Depósito por defecto según el motivo de devolución (deuda (b) de ADR-085).
--
--   • return_reasons.warehouse_id (FK nullable a warehouses). null = como hoy:
--     el destino de stock del motivo decide (resale reingresa, el resto no).
--   • Trigger trg_return_reasons_warehouse (BEFORE INSERT/UPDATE): el depósito
--     tiene que ser del mismo negocio y no estar archivado; elegir uno exige la
--     feature `depositos` (gating server-side, la UI no es la única barrera).
--     Cada cambio del depósito del motivo deja audit_logs.
--   • sale_return_items.warehouse_id: dónde quedó cada línea devuelta.
--   • return_sale_v2 (copia de 20270207210000_pay21_devolucion_payway, bloques
--     marcados PRD-15): depósito efectivo de la línea =
--       coalesce(p_items[].warehouse_id, motivo.warehouse_id, comportamiento actual).
--     Con depósito la unidad reingresa a la sucursal (total + stock_movements
--     'return', variante incluida) y se suma a ese depósito con warehouse_apply
--     (en el salón no suma aparte: se calcula). Así el invariante de ADR-046
--     (Σ sucursales = total) y el desglose de ADR-085 quedan intactos.
--     Motivo con depósito de otra sucursal: en ésta se usa el del mismo tipo si
--     hay uno solo (el salón de ésta si era el salón); si no, como hoy.
--     Sin la feature `depositos` el depósito del motivo se ignora; el de la
--     línea se rechaza. Kits y productos sin control de stock: como hoy.
--     exchange_sale llama a return_sale_v2, así que el cambio hereda el depósito.
--   • _import_return_reasons_run (copia de 20270214100000_prd18_reversion_
--     importaciones, bloques PRD-15): columnas `warehouse` (código o nombre) y
--     `warehouse_store` (sucursal del depósito; vacía = la principal).
--     "Ninguno" lo quita; vacío no lo toca. import_return_reasons no cambia.
--
-- No toca create_sale, return_sale (H29, motivo de texto) ni exchange_sale.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Columnas + índices de FK
-- -----------------------------------------------------------------------------
alter table return_reasons
  add column if not exists warehouse_id uuid references warehouses(id);
create index if not exists return_reasons_warehouse_idx
  on return_reasons(warehouse_id) where warehouse_id is not null;
comment on column return_reasons.warehouse_id is
  'PRD-15: depósito donde entra lo devuelto con este motivo. null = el destino de stock decide (como siempre).';

alter table sale_return_items
  add column if not exists warehouse_id uuid references warehouses(id);
create index if not exists sale_return_items_warehouse_idx
  on sale_return_items(warehouse_id) where warehouse_id is not null;
comment on column sale_return_items.warehouse_id is
  'PRD-15: depósito donde quedó la línea devuelta (null = sin depósito).';

-- -----------------------------------------------------------------------------
-- B) Validación del depósito del motivo (mismo negocio, activo, feature) + audit
-- -----------------------------------------------------------------------------
create or replace function trg_return_reasons_warehouse()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_wh warehouses;
begin
  if tg_op = 'UPDATE'
     and new.warehouse_id is not distinct from old.warehouse_id
     and new.tenant_id = old.tenant_id then
    return new;
  end if;
  if tg_op = 'INSERT' and new.warehouse_id is null then
    return new;
  end if;

  if new.warehouse_id is not null then
    select * into v_wh from warehouses where id = new.warehouse_id;
    if v_wh.id is null or v_wh.tenant_id is distinct from new.tenant_id then
      raise exception 'return_reason_warehouse_invalid' using errcode = '23514';
    end if;
    if v_wh.deleted_at is not null then
      raise exception 'return_reason_warehouse_archived' using errcode = '23514';
    end if;
    if not tenant_has_feature_for(new.tenant_id, 'depositos') then
      raise exception 'feature_not_in_plan: depositos' using errcode = '42501';
    end if;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (new.tenant_id, auth.uid(), 'return_reasons', new.id, 'return_reason_warehouse_set',
    case when tg_op = 'UPDATE' then jsonb_build_object('warehouse_id', old.warehouse_id) end,
    jsonb_build_object('warehouse_id', new.warehouse_id, 'label', new.label,
      'store_id', v_wh.store_id, 'kind', v_wh.kind));
  return new;
end;
$$;
revoke all on function trg_return_reasons_warehouse() from public, anon, authenticated;

drop trigger if exists return_reasons_warehouse on return_reasons;
create trigger return_reasons_warehouse
  before insert or update of warehouse_id, tenant_id on return_reasons
  for each row execute function trg_return_reasons_warehouse();

-- -----------------------------------------------------------------------------
-- C) return_sale_v2: copia de 20270207210000_pay21_devolucion_payway + PRD-15.
-- -----------------------------------------------------------------------------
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
  -- PRD-15: depósito por defecto del motivo y depósito elegido en la línea.
  v_depositos boolean := false; -- PRD-15
  v_reason_wh uuid; -- PRD-15: return_reasons.warehouse_id
  v_rwh       uuid; -- PRD-15: depósito del motivo resuelto en la sucursal de la devolución
  v_rwh_row   warehouses; -- PRD-15
  v_lwh       uuid; -- PRD-15: depósito efectivo de la línea
  v_lwh_row   warehouses; -- PRD-15
  v_track     boolean; -- PRD-15
  v_kit       boolean; -- PRD-15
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
    if v_prov not in ('talo', 'ualabis', 'dlocalgo', 'payway') then raise exception 'invalid_refund_provider'; end if; -- PAY-21 era: if v_prov not in ('talo', 'ualabis', 'dlocalgo') then raise exception 'invalid_refund_provider'; end if;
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
      v_reason_wh := v_reason.warehouse_id; -- PRD-15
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

  -- PRD-15 >>> depósito por defecto del motivo (null = como siempre). Sólo con
  -- la feature depositos; sin ella (p. ej. bajó de plan) se ignora.
  v_depositos := tenant_has_feature_for(v_tenant, 'depositos');
  if v_depositos and v_reason_wh is not null then
    select * into v_rwh_row from warehouses
     where id = v_reason_wh and tenant_id = v_tenant and deleted_at is null;
    if v_rwh_row.id is not null then
      if v_rwh_row.store_id = v_store then
        v_rwh := v_rwh_row.id;
      elsif v_rwh_row.kind = 'principal' then
        -- El salón de otra sucursal: el salón de ésta.
        v_rwh := warehouse_ensure_principal(v_tenant, v_store);
      else
        -- Depósito de otra sucursal: el del mismo tipo en ésta, si hay uno solo.
        select (array_agg(w.id))[1] into v_rwh
          from warehouses w
         where w.tenant_id = v_tenant and w.store_id = v_store
           and w.kind = v_rwh_row.kind and w.deleted_at is null
        having count(*) = 1;
      end if;
    end if;
  end if;
  -- <<< PRD-15

  -- Correlativo de devolución con advisory lock por tenant.
  perform pg_advisory_xact_lock(hashtext('sale_return_number:' || v_tenant::text));

  select coalesce(max(number), 0) + 1 into v_number from sale_returns where tenant_id = v_tenant;
  -- ADR-093: tenant_id explícito.
  insert into sale_returns (tenant_id, sale_id, customer_id, number, reason, refund_method, total)
  values (v_tenant, p_sale_id, v_customer, v_number, v_reason_label, v_refund, 0)
  returning id into v_ret;

  for v_it in
    select * from jsonb_to_recordset(p_items) as x(sale_item_id uuid, quantity numeric, warehouse_id uuid) -- PRD-15 era: select * from jsonb_to_recordset(p_items) as x(sale_item_id uuid, quantity numeric)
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

    -- PRD-15 >>> depósito de la línea: el elegido en la línea o el del motivo.
    v_lwh := null;
    if v_it.warehouse_id is not null then
      if not v_depositos then
        raise exception 'feature_not_in_plan: depositos' using errcode = '42501';
      end if;
      select * into v_lwh_row from warehouses
       where id = v_it.warehouse_id and tenant_id = v_tenant and deleted_at is null;
      if v_lwh_row.id is null then raise exception 'warehouse_not_found'; end if;
      if v_lwh_row.store_id <> v_store then raise exception 'warehouse_store_mismatch'; end if;
      v_lwh := v_lwh_row.id;
    else
      v_lwh := v_rwh;
    end if;
    if v_lwh is not null then
      -- Sin producto, sin control de stock o kit: como siempre.
      v_track := null;
      v_kit := null;
      select p.track_stock, p.is_kit into v_track, v_kit
        from products p where p.id = v_si.product_id and p.tenant_id = v_tenant;
      if v_si.product_id is null or not coalesce(v_track, false) or coalesce(v_kit, false) then
        v_lwh := null;
      end if;
    end if;
    -- <<< PRD-15

    insert into sale_return_items (return_id, sale_item_id, product_id, quantity, unit_price, subtotal, restock, warehouse_id) -- PRD-15 era: insert into sale_return_items (return_id, sale_item_id, product_id, quantity, unit_price, subtotal, restock)
    values (v_ret, v_si.id, v_si.product_id, v_qty, v_unit, v_line, case when v_lwh is not null then 'stock' else v_restock end, v_lwh); -- PRD-15 era: values (v_ret, v_si.id, v_si.product_id, v_qty, v_unit, v_line, v_restock);

    update sale_items set returned_qty = coalesce(returned_qty, 0) + v_qty where id = v_si.id;

    -- PRD-15 >>> con depósito: reingresa a la sucursal y queda en ese depósito
    -- (desglose de ADR-085; en el salón no suma aparte porque se calcula).
    if v_lwh is not null then
      if v_si.variant_id is not null then
        update product_variants pv set stock = pv.stock + v_qty, updated_at = now()
         where pv.id = v_si.variant_id and pv.tenant_id = v_tenant;
      else
        update products set stock = stock + v_qty, updated_at = now()
         where id = v_si.product_id and tenant_id = v_tenant;
      end if;
      insert into stock_movements (tenant_id, product_id, variant_id, store_id, delta, reason, reference_id)
      values (v_tenant, v_si.product_id, v_si.variant_id, v_store, v_qty, 'return', v_ret);
      perform warehouse_apply(v_tenant, v_lwh, v_si.product_id, v_si.variant_id, v_qty);
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
      values (v_tenant, auth.uid(), 'stock_movements', v_si.product_id, 'return_restock',
        jsonb_build_object('return_id', v_ret, 'product_id', v_si.product_id,
          'variant_id', v_si.variant_id, 'qty', v_qty, 'destination', v_dest,
          'warehouse_id', v_lwh,
          'warehouse_source', case when v_it.warehouse_id is not null then 'line' else 'reason' end));
    -- <<< PRD-15
    elsif v_dest = 'resale' and v_si.product_id is not null then -- PRD-15 era: if v_dest = 'resale' and v_si.product_id is not null then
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
      'refund_provider', case when v_mp_req then v_prov end, -- PAY-20 -- PRD-15 era: 'refund_provider', case when v_mp_req then v_prov end)); -- PAY-20
      'warehouse_id', v_rwh)); -- PRD-15

  return jsonb_build_object(
    'return_id', v_ret, 'number', v_number, 'total', v_total,
    'refund', v_refund, 'stock_destination', v_dest,
    'voucher_code', v_voucher_code, 'voucher_expires_at', v_expires,
    'account_credited', v_acc,
    'cash_refund', case when v_refund = 'cash' and v_rest > 0 then v_rest - v_acc else 0 end,
    'mp_amount', v_mp,
    'mp_refund_id', v_mp_id,
    'rest_amount', v_rest, -- PAY-20 era: 'rest_amount', v_rest
    'refund_provider', case when v_mp_req then v_prov end, -- PAY-20 -- PRD-15 era: 'refund_provider', case when v_mp_req then v_prov end -- PAY-20
    'warehouse_id', v_rwh -- PRD-15
  );
end;
$$;

revoke all on function public.return_sale_v2(uuid, jsonb, uuid, text, uuid, uuid[], uuid, uuid, numeric, text) from public, anon;
grant execute on function public.return_sale_v2(uuid, jsonb, uuid, text, uuid, uuid[], uuid, uuid, numeric, text) to authenticated;

-- -----------------------------------------------------------------------------
-- D) Motivos de devolución por XLSX: copia de 20270214100000_prd18_reversion_importaciones + PRD-15.
-- -----------------------------------------------------------------------------
create or replace function _import_return_reasons_run(p_tenant uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        jsonb;
  v_out    jsonb := '[]'::jsonb;
  v_row    int;
  v_label  text;
  v_code   text;
  v_dest   text;
  v_sort   int;
  v_active boolean;
  v_id     uuid;
  v_old    return_reasons;
  v_before jsonb; -- PRD-18
  v_wh_txt   text; -- PRD-15
  v_wh_store text; -- PRD-15
  v_wh_clear boolean; -- PRD-15
  v_wh       uuid; -- PRD-15
  v_wh_sid   uuid; -- PRD-15
begin
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_label  := _import_txt(r, 'label');
      v_code   := lower(_import_txt(r, 'code'));
      v_dest   := _import_txt(r, 'stock_destination');
      v_sort   := _import_num(r, 'sort')::int;
      v_active := _import_bool(r, 'is_active');
      -- PRD-15 >>> depósito por defecto: código, o nombre en la sucursal
      -- indicada (o la principal). "Ninguno" lo quita; vacío no lo toca.
      v_wh_txt   := _import_txt(r, 'warehouse');
      v_wh_store := _import_txt(r, 'warehouse_store');
      v_wh_clear := lower(coalesce(v_wh_txt, '')) in ('ninguno', 'sin deposito', 'sin depósito', '-');
      v_wh := null;
      if v_wh_txt is not null and not v_wh_clear then
        v_wh_sid := _import_store(p_tenant, v_wh_store);
        if v_wh_store is not null and v_wh_sid is null then raise exception 'import_store_not_found'; end if;
        v_wh := _import_warehouse(p_tenant, v_wh_txt, v_wh_sid, v_wh_txt);
        if v_wh is null then raise exception 'import_warehouse_not_found'; end if;
      end if;
      -- <<< PRD-15

      if v_dest is not null and v_dest not in ('resale', 'warehouse', 'loss', 'review') then
        raise exception 'import_destination_invalid';
      end if;

      v_id := null;
      if v_code is not null then
        select id into v_id from return_reasons
         where tenant_id = p_tenant and deleted_at is null and lower(code) = v_code limit 1;
      end if;
      if v_id is null and v_label is not null then
        select id into v_id from return_reasons
         where tenant_id = p_tenant and deleted_at is null and lower(label) = lower(v_label)
         order by created_at limit 1;
      end if;

      if v_id is null then
        if v_label is null then raise exception 'import_name_required'; end if;
        insert into return_reasons (tenant_id, label, code, stock_destination, sort, is_active, warehouse_id) -- PRD-15 era: insert into return_reasons (tenant_id, label, code, stock_destination, sort, is_active)
        values (p_tenant, v_label, v_code, coalesce(v_dest, 'resale'), coalesce(v_sort, 0),
                coalesce(v_active, true), v_wh) -- PRD-15 era: coalesce(v_active, true))
        returning id into v_id; -- PRD-18
        perform _import_track_row(p_tenant, v_id, 'create', null, null); -- PRD-18
        v_out := _import_out(v_out, v_row, 'create');
      else
        select * into v_old from return_reasons where id = v_id for update;
        if (v_old.label, v_old.code, v_old.stock_destination, v_old.sort, v_old.is_active, v_old.warehouse_id) -- PRD-15 era: if (v_old.label, v_old.code, v_old.stock_destination, v_old.sort, v_old.is_active)
           is not distinct from
           (coalesce(v_label, v_old.label), coalesce(v_code, v_old.code), coalesce(v_dest, v_old.stock_destination),
            coalesce(v_sort, v_old.sort), coalesce(v_active, v_old.is_active), case when v_wh_clear then null else coalesce(v_wh, v_old.warehouse_id) end) then -- PRD-15 era: coalesce(v_sort, v_old.sort), coalesce(v_active, v_old.is_active)) then
          v_out := _import_out(v_out, v_row, 'skip', 'unchanged');
        else
          v_before := _import_row_image('return_reasons', p_tenant, v_id, null); -- PRD-18
          update return_reasons
             set label             = coalesce(v_label, label),
                 code              = coalesce(v_code, code),
                 stock_destination = coalesce(v_dest, stock_destination),
                 sort              = coalesce(v_sort, sort),
                 is_active         = coalesce(v_active, is_active), -- PRD-15 era: is_active         = coalesce(v_active, is_active)
                 warehouse_id      = case when v_wh_clear then null else coalesce(v_wh, warehouse_id) end -- PRD-15
           where id = v_id and tenant_id = p_tenant;
          perform _import_track_row(p_tenant, v_id, 'update', v_before, null); -- PRD-18
          v_out := _import_out(v_out, v_row, 'update');
        end if;
      end if;
    exception when others then
      v_out := _import_out(v_out, v_row, 'error', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_return_reasons_run(uuid, jsonb) from public, anon, authenticated;
