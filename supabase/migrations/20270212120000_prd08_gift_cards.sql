-- =============================================================================
-- PRD-08 (ADR-296): gift cards — emisión al vender (schema). La UI del POS es
-- PRD-09; el tratamiento fiscal lo valida PRD-10.
--
-- Modelo (sin recrear create_sale):
--   · Una gift card es un producto con products.is_gift_card = true (precio fijo
--     o libre de ADR-151; sin stock, sin variantes ni kit).
--   · Al venderla, un trigger AFTER INSERT en sale_items emite UN
--     store_credit_vouchers por unidad: origin = 'gift_card', sin cliente,
--     sale_id + sale_item_id + unit_index (índice único → idempotente), código
--     al azar de 80 bits (gen_random_bytes) y vencimiento por
--     pos_settings.gift_card_validity_days (365 por defecto; null = sin
--     vencimiento).
--   · Canje: el flujo existente de vales (redeem_store_credit_voucher acredita
--     el monto como saldo a favor del cliente en store_credit_movements, el
--     ledger; la venta siguiente lo usa con el medio 'store_credit').
--   · Anulación de la venta: cada gift card sin usar pasa a 'void'; si alguna
--     ya se canjeó, la anulación se rechaza con gift_card_used. Devolución de
--     la línea: anula una gift card sin usar por unidad devuelta (si no quedan
--     suficientes sin usar, gift_card_used).
--   · El código nunca va en claro a audit_logs: se guarda code_hash (sha256) y
--     code_last4. La fila del vale sí lo guarda (hay que poder buscarlo al
--     canjear y reimprimirlo; RLS por negocio y capacidad customers.view).
--
-- redeem_store_credit_voucher: se recrea (copia de
-- 20270208220000_ops27b_guard_antes_lookup.sql) como SECURITY DEFINER. Era
-- SECURITY INVOKER y store_credit_vouchers no tiene policy de UPDATE: el
-- UPDATE a 'redeemed' no tocaba ninguna fila y el mismo vale se podía canjear
-- otra vez (acreditando saldo de nuevo). Ahora el UPDATE se verifica (0 filas
-- → voucher_already_redeemed), el cliente tiene que ser del negocio y, para
-- las gift cards, la auditoría y el motivo del ledger no llevan el código.
--
-- Feature: gift_cards (OPTIONAL, mismos planes que `promociones` = desde Pro).
-- Gating real: trigger de products (marcar is_gift_card) y trigger de emisión
-- (vender una gift card). El canje no se gatea: una gift card vendida se honra
-- aunque el negocio baje de plan.
--
-- Fiscal: sin cambios en este PR (la línea sigue el flujo fiscal de cualquier
-- producto según su alícuota y la intención fiscal de la venta). La decisión
-- por defecto de la tarjeta (anticipo no fiscal, se factura al canjear) queda
-- abierta en ADR-296, a confirmar por Lucas/contador (PRD-10).
-- =============================================================================

-- ── Feature de plan ──────────────────────────────────────────────────────────
insert into features (key, label, description, grupo, is_basic, sort) values
  ('gift_cards', 'Gift cards',
   'Vender gift cards (tarjetas de regalo) como un producto: cada unidad vendida emite un código único canjeable por su monto, sin cliente. Se canjea como un vale y queda como saldo a favor del cliente que la usa',
   'ventas', false, 62)
on conflict (key) do update
  set label = excluded.label,
      description = excluded.description,
      grupo = excluded.grupo,
      is_basic = false;

-- Mismos planes globales que `promociones` (sólo donde falta la clave).
update plans p
set limits = jsonb_set(
  coalesce(p.limits, '{}'::jsonb), '{modules}',
  coalesce(p.limits -> 'modules', '{}'::jsonb)
    || jsonb_build_object('gift_cards',
         coalesce((p.limits -> 'modules' ->> 'promociones')::boolean, false)), true)
where p.tenant_id is null
  and not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'gift_cards');

-- ── Columnas ─────────────────────────────────────────────────────────────────
alter table products
  add column if not exists is_gift_card boolean not null default false;
comment on column products.is_gift_card is
  'ADR-296 (PRD-08): el producto es una gift card. Venderlo emite un store_credit_vouchers origin=gift_card por unidad. Sin stock, sin variantes ni kit. Exige la feature gift_cards.';

alter table pos_settings
  add column if not exists gift_card_validity_days integer default 365;
alter table pos_settings drop constraint if exists pos_settings_gift_card_validity_check;
alter table pos_settings add constraint pos_settings_gift_card_validity_check
  check (gift_card_validity_days is null or gift_card_validity_days between 1 and 3650);
comment on column pos_settings.gift_card_validity_days is
  'ADR-296 (PRD-08): días de validez de una gift card desde la venta (null = sin vencimiento).';

alter table store_credit_vouchers
  add column if not exists origin      text not null default 'return',
  add column if not exists sale_id     uuid references sales(id),
  add column if not exists sale_item_id uuid references sale_items(id),
  add column if not exists unit_index  integer,
  add column if not exists code_hash   text,
  add column if not exists code_last4  text,
  add column if not exists voided_at   timestamptz,
  add column if not exists void_reason text;

alter table store_credit_vouchers drop constraint if exists store_credit_vouchers_origin_check;
alter table store_credit_vouchers add constraint store_credit_vouchers_origin_check
  check (origin in ('return', 'gift_card', 'manual'));
alter table store_credit_vouchers drop constraint if exists store_credit_vouchers_gift_card_check;
alter table store_credit_vouchers add constraint store_credit_vouchers_gift_card_check
  check (origin <> 'gift_card'
         or (sale_id is not null and sale_item_id is not null and unit_index >= 1
             and code_hash is not null and code_last4 is not null));

-- Idempotencia de la emisión: una gift card por unidad de cada línea.
create unique index if not exists uq_store_credit_vouchers_sale_item_unit
  on store_credit_vouchers (sale_item_id, unit_index) where sale_item_id is not null;
create index if not exists store_credit_vouchers_sale_idx
  on store_credit_vouchers (sale_id) where sale_id is not null;

comment on column store_credit_vouchers.origin is
  'ADR-296: return = vale de devolución; gift_card = gift card vendida (PRD-08); manual = emitido a mano.';
comment on column store_credit_vouchers.code_hash is
  'ADR-296: sha256 hex del código. Lo que va a audit_logs (con code_last4), nunca el código en claro.';

-- ── Código de gift card: 16 caracteres al azar (80 bits) ─────────────────────
-- Alfabeto de 32 símbolos sin ambigüedad (sin I, O, 0 ni 1): cada byte & 31
-- elige uno sin sesgo. Formato GC-XXXX-XXXX-XXXX-XXXX.
create or replace function gen_gift_card_code()
returns text
language plpgsql
volatile
set search_path = public, extensions, pg_temp
as $$
declare
  v_alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code     text;
  b          bytea;
  i          int;
begin
  loop
    b := gen_random_bytes(16);
    v_code := 'GC-';
    for i in 0 .. 15 loop
      if i > 0 and i % 4 = 0 then
        v_code := v_code || '-';
      end if;
      v_code := v_code || substr(v_alphabet, (get_byte(b, i) & 31) + 1, 1);
    end loop;
    exit when not exists (select 1 from store_credit_vouchers where code = v_code);
  end loop;
  return v_code;
end;
$$;
revoke all on function gen_gift_card_code() from public, anon, authenticated;

-- ── Productos: gating y forma de una gift card ───────────────────────────────
create or replace function trg_products_gift_card()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.is_gift_card then
    if (tg_op = 'INSERT' or old.is_gift_card is distinct from true)
       and not coalesce(tenant_has_feature_for(new.tenant_id, 'gift_cards'), false) then
      raise exception 'feature_not_in_plan: gift_cards' using errcode = 'check_violation';
    end if;
    if coalesce(new.is_kit, false) or coalesce(new.has_variants, false) then
      raise exception 'gift_card_invalid_product' using errcode = 'check_violation';
    end if;
    -- Una gift card no es mercadería: no lleva stock.
    new.track_stock := false;
  end if;
  return new;
end;
$$;
revoke all on function trg_products_gift_card() from public, anon, authenticated;

drop trigger if exists products_gift_card on products;
create trigger products_gift_card
  before insert or update of is_gift_card, is_kit, has_variants, track_stock on products
  for each row execute function trg_products_gift_card();

-- ── Vales: una gift card sólo la crea la emisión ─────────────────────────────
-- Por el Data API (rol authenticated/anon) no se puede insertar ni tocar una
-- gift card: la emiten los triggers SECURITY DEFINER. SECURITY INVOKER a
-- propósito: current_user es el rol que escribe.
create or replace function trg_store_credit_vouchers_gift_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user in ('authenticated', 'anon')
     and (new.origin = 'gift_card' or new.sale_item_id is not null or new.sale_id is not null
          or new.code_hash is not null
          or (tg_op = 'UPDATE' and old.origin = 'gift_card')) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function trg_store_credit_vouchers_gift_guard() from public, anon, authenticated;

drop trigger if exists store_credit_vouchers_gift_guard on store_credit_vouchers;
create trigger store_credit_vouchers_gift_guard
  before insert or update on store_credit_vouchers
  for each row execute function trg_store_credit_vouchers_gift_guard();

-- ── Emisión al vender ────────────────────────────────────────────────────────
-- AFTER INSERT en sale_items (create_sale, venta offline sincronizada y
-- cualquier otro alta de línea). Corre dentro de la transacción de la venta:
-- si falla, no hay venta.
create or replace function trg_sale_items_gift_card_issue()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_gift   boolean;
  v_qty    int;
  v_days   int;
  v_sold   timestamptz;
  v_store  uuid;
  v_code   text;
  v_hash   text;
  v_last4  text;
  v_id     uuid;
  i        int;
begin
  select p.is_gift_card into v_gift
    from products p
   where p.id = new.product_id and p.tenant_id = new.tenant_id;
  if not coalesce(v_gift, false) then
    return null;
  end if;

  if not coalesce(tenant_has_feature_for(new.tenant_id, 'gift_cards'), false) then
    raise exception 'feature_not_in_plan: gift_cards';
  end if;
  if new.quantity is null or new.quantity <> trunc(new.quantity) or new.quantity < 1 or new.quantity > 100 then
    raise exception 'gift_card_invalid_quantity';
  end if;
  if coalesce(new.unit_price, 0) <= 0 then
    raise exception 'gift_card_invalid_amount';
  end if;
  v_qty := new.quantity::int;

  select s.created_at, s.store_id into v_sold, v_store
    from sales s where s.id = new.sale_id and s.tenant_id = new.tenant_id;
  v_sold := coalesce(v_sold, now());

  -- Sin fila de pos_settings: 365 días. Con la columna en null: sin vencimiento.
  select ps.gift_card_validity_days into v_days
    from pos_settings ps where ps.tenant_id = new.tenant_id;
  if not found then
    v_days := 365;
  end if;

  for i in 1 .. v_qty loop
    v_code  := gen_gift_card_code();
    v_hash  := encode(extensions.digest(v_code, 'sha256'), 'hex');
    v_last4 := right(v_code, 4);
    v_id := null;
    insert into store_credit_vouchers (tenant_id, code, amount, customer_id, status, expires_at,
                                       origin, sale_id, sale_item_id, unit_index,
                                       code_hash, code_last4, created_by)
    values (new.tenant_id, v_code, round(new.unit_price, 2), null, 'active',
            case when v_days is null then null else v_sold + make_interval(days => v_days) end,
            'gift_card', new.sale_id, new.id, i,
            v_hash, v_last4, auth.uid())
    on conflict (sale_item_id, unit_index) where sale_item_id is not null do nothing
    returning id into v_id;

    if v_id is not null then
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
      values (new.tenant_id, auth.uid(), 'store_credit_vouchers', v_id, 'gift_card_issued',
              jsonb_build_object('sale_id', new.sale_id, 'sale_item_id', new.id, 'unit_index', i,
                                 'amount', round(new.unit_price, 2),
                                 'code_hash', v_hash, 'code_last4', v_last4),
              v_store);
    end if;
  end loop;
  return null;
end;
$$;
revoke all on function trg_sale_items_gift_card_issue() from public, anon, authenticated;

drop trigger if exists sale_items_gift_card_issue on sale_items;
create trigger sale_items_gift_card_issue
  after insert on sale_items
  for each row when (new.product_id is not null)
  execute function trg_sale_items_gift_card_issue();

-- ── Anulación de la venta ────────────────────────────────────────────────────
create or replace function trg_sales_gift_card_void()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v record;
begin
  -- Bloquea las gift cards de la venta (el canje también toma la fila FOR
  -- UPDATE): o se canjea antes y la anulación se rechaza, o se anula y el
  -- canje ve 'void'.
  perform 1 from store_credit_vouchers
   where sale_id = new.id and tenant_id = new.tenant_id and origin = 'gift_card'
   for update;
  if not found then
    return null;
  end if;

  if exists (select 1 from store_credit_vouchers
              where sale_id = new.id and tenant_id = new.tenant_id
                and origin = 'gift_card' and status = 'redeemed') then
    raise exception 'gift_card_used';
  end if;

  for v in
    update store_credit_vouchers
       set status = 'void', voided_at = now(), void_reason = 'sale_voided'
     where sale_id = new.id and tenant_id = new.tenant_id
       and origin = 'gift_card' and status = 'active'
    returning id, amount, sale_item_id, unit_index, code_hash, code_last4
  loop
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
    values (new.tenant_id, auth.uid(), 'store_credit_vouchers', v.id, 'gift_card_voided',
            jsonb_build_object('reason', 'sale_voided', 'sale_id', new.id, 'sale_item_id', v.sale_item_id,
                               'unit_index', v.unit_index, 'amount', v.amount,
                               'code_hash', v.code_hash, 'code_last4', v.code_last4),
            new.store_id);
  end loop;
  return null;
end;
$$;
revoke all on function trg_sales_gift_card_void() from public, anon, authenticated;

drop trigger if exists sales_gift_card_void on sales;
create trigger sales_gift_card_void
  after update of status on sales
  for each row when (new.status = 'voided' and old.status is distinct from 'voided')
  execute function trg_sales_gift_card_void();

-- ── Devolución de la línea ───────────────────────────────────────────────────
-- Una gift card sin usar por unidad devuelta (las de número más alto primero).
create or replace function trg_sale_return_items_gift_card()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_n      int;
  v_tenant uuid;
  v_sale   uuid;
  v_ids    uuid[];
  v        record;
begin
  select si.tenant_id, si.sale_id into v_tenant, v_sale
    from sale_items si where si.id = new.sale_item_id;
  perform 1 from store_credit_vouchers
   where sale_item_id = new.sale_item_id and tenant_id = v_tenant and origin = 'gift_card'
   for update;
  if not found then
    return null;
  end if;

  v_n := ceil(coalesce(new.quantity, 0))::int;
  if v_n <= 0 then
    return null;
  end if;

  select array_agg(id order by unit_index desc) into v_ids
    from (select id, unit_index from store_credit_vouchers
           where sale_item_id = new.sale_item_id and tenant_id = v_tenant
             and origin = 'gift_card' and status = 'active'
           order by unit_index desc
           limit v_n) x;
  if coalesce(cardinality(v_ids), 0) < v_n then
    raise exception 'gift_card_used';
  end if;

  for v in
    update store_credit_vouchers
       set status = 'void', voided_at = now(), void_reason = 'sale_returned'
     where id = any (v_ids) and status = 'active'
    returning id, amount, unit_index, code_hash, code_last4
  loop
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), 'store_credit_vouchers', v.id, 'gift_card_voided',
            jsonb_build_object('reason', 'sale_returned', 'sale_id', v_sale, 'sale_item_id', new.sale_item_id,
                               'return_id', new.return_id, 'unit_index', v.unit_index, 'amount', v.amount,
                               'code_hash', v.code_hash, 'code_last4', v.code_last4));
  end loop;
  return null;
end;
$$;
revoke all on function trg_sale_return_items_gift_card() from public, anon, authenticated;

drop trigger if exists sale_return_items_gift_card on sale_return_items;
create trigger sale_return_items_gift_card
  after insert on sale_return_items
  for each row execute function trg_sale_return_items_gift_card();

-- ── Canje: redeem_store_credit_voucher ───────────────────────────────────────
-- Copia de 20270208220000_ops27b_guard_antes_lookup.sql con bloques PRD-08.
-- SECURITY DEFINER (antes INVOKER: el UPDATE no tenía policy y no marcaba el
-- vale como canjeado). Misma firma y grants.
create or replace function redeem_store_credit_voucher(
  p_code        text,
  p_customer_id uuid default null,
  p_store_id    uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v_v       record;
  v_target  uuid;
  v_n       int;  -- PRD-08
begin
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) = 'viewer' then -- OPS-27b
    raise exception 'forbidden_read_only' using errcode = '42501'; -- OPS-27b
  end if; -- OPS-27b
  if v_tenant is null then raise exception 'no_tenant'; end if;
  -- PRD-08: SECURITY DEFINER → miembro activo del negocio y no repartidor
  -- (la policy de lectura de los vales deja afuera a los repartidores).
  if auth.uid() is null or member_role_in(v_tenant) is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if coalesce(is_driver_member(), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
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
  -- PRD-08: el cliente tiene que ser de este negocio (sin RLS por DEFINER).
  if not exists (select 1 from customers c
                  where c.id = v_target and c.tenant_id = v_tenant and c.deleted_at is null) then
    raise exception 'customer_not_found';
  end if;

  update store_credit_vouchers
     set status = 'redeemed', redeemed_at = now(), redeemed_by = auth.uid(),
         redeemed_customer_id = v_target
   where id = v_v.id and status = 'active';  -- PRD-08: sólo una vez
  get diagnostics v_n = row_count;  -- PRD-08
  if v_n = 0 then raise exception 'voucher_already_redeemed'; end if;  -- PRD-08

  -- Acredita el saldo a favor al cliente que canjea (ledger).
  -- PRD-08: la gift card no deja el código en el motivo (sólo los últimos 4).
  insert into store_credit_movements (tenant_id, customer_id, delta, reason, voucher_id)
  values (v_tenant, v_target, v_v.amount,
          case when v_v.origin = 'gift_card' then 'Canje gift card ···' || v_v.code_last4
               else 'Canje vale ' || v_v.code end,
          v_v.id);

  -- Auditoría: vale canjeado. PRD-08: de una gift card, hash + últimos 4.
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'store_credit_vouchers', v_v.id,
    case when v_v.origin = 'gift_card' then 'gift_card_redeemed' else 'voucher_redeemed' end,
    case when v_v.origin = 'gift_card'
      then jsonb_build_object('code_hash', v_v.code_hash, 'code_last4', v_v.code_last4,
             'amount', v_v.amount, 'customer_id', v_target, 'store_id', p_store_id,
             'sale_id', v_v.sale_id)
      else jsonb_build_object('code', v_v.code, 'amount', v_v.amount, 'customer_id', v_target,
             'store_id', p_store_id) end);

  return jsonb_build_object('voucher_id', v_v.id, 'amount', v_v.amount, 'customer_id', v_target);
end;
$$;
revoke all on function redeem_store_credit_voucher(text, uuid, uuid) from public, anon;
grant execute on function redeem_store_credit_voucher(text, uuid, uuid) to authenticated;
