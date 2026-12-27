-- =============================================================================
-- seed-demo.sql — negocio de demostración reproducible (OPS-16, F1.5, ADR-218)
--
-- SÓLO PARA SUPABASE LOCAL. Lo aplica `pnpm db:seed:demo`
-- (scripts/seed-demo.mjs), que se niega a correr contra una base que no sea
-- 127.0.0.1 / localhost. No es parte de `supabase/seed.sql`: `db reset` no lo
-- carga solo.
--
-- Qué deja (UUIDs fijos, prefijo d0000000-…):
--   * Negocio "Demo Kiosco" (slug demo-kiosco) con multi_sucursal y
--     cuenta_corriente otorgadas (subscription_addons source 'granted', sin
--     suscripción: sin límites de plan, como los tests de integración).
--   * 4 usuarios en auth.users, password fija "Demo-ninja-1234!" (sólo local):
--     owner@ / manager@ / cashier@ / viewer@demo.ninjasoft.local.
--   * 2 sucursales (Centro es la principal), 1 caja en cada una.
--   * 6 categorías y 30 productos con stock (entra en la sucursal principal
--     como ajuste: ver 20261013200100_stock_sucursales).
--   * 10 clientes; "Cliente Cuenta Corriente" con límite de $50.000.
--   * Un turno de la Caja Centro abierto por el cajero con $20.000, 20 ventas
--     con create_sale (efectivo, débito y una a cuenta corriente), la venta 5
--     anulada con void_sale, una devolución parcial de la venta 10 con
--     return_sale_v2 y el cierre con close_cash_shift contando lo esperado
--     (diferencia 0, Z generado por el trigger de cierre).
--
-- Decisión de la tarjeta: las ventas, la anulación, la devolución y la caja
-- se hacen SIEMPRE con las RPC reales, como el cajero (rol authenticated y
-- request.jwt.claims), nunca con inserts directos en sales / cash_movements.
--
-- Idempotente: los datos base usan "insert … where not exists" (no disparan los
-- triggers BEFORE en una segunda corrida) y cada paso del turno mira el estado
-- antes de actuar; si una corrida se corta a mitad de las ventas, la siguiente
-- sigue desde la venta que falta. Correrlo dos veces deja los mismos conteos.
-- =============================================================================

\set ON_ERROR_STOP 1
set client_min_messages = warning;

-- -----------------------------------------------------------------------------
-- 0) Usuarios de auth (como postgres). handle_new_user crea public.users.
-- -----------------------------------------------------------------------------
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
)
select '00000000-0000-0000-0000-000000000000'::uuid, u.id, 'authenticated', 'authenticated', u.email,
       extensions.crypt('Demo-ninja-1234!', extensions.gen_salt('bf')), now(),
       jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'),
                          'current_tenant_id', 'd0000000-0000-4000-8000-000000000001'),
       jsonb_build_object('full_name', u.full_name), now(), now(),
       '', '', '', ''
  from (values
    ('d0000000-0000-4000-8000-0000000000a1'::uuid, 'owner@demo.ninjasoft.local',   'Olga Dueña (demo)'),
    ('d0000000-0000-4000-8000-0000000000a2'::uuid, 'manager@demo.ninjasoft.local', 'Mario Encargado (demo)'),
    ('d0000000-0000-4000-8000-0000000000a3'::uuid, 'cashier@demo.ninjasoft.local', 'Carla Cajera (demo)'),
    ('d0000000-0000-4000-8000-0000000000a4'::uuid, 'viewer@demo.ninjasoft.local',  'Víctor Lectura (demo)')
  ) as u(id, email, full_name)
 where not exists (select 1 from auth.users x where x.id = u.id);

insert into auth.identities (id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
select u.id, u.id::text, u.id,
       jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true),
       'email', now(), now(), now()
  from auth.users u
 where u.id in ('d0000000-0000-4000-8000-0000000000a1', 'd0000000-0000-4000-8000-0000000000a2',
                'd0000000-0000-4000-8000-0000000000a3', 'd0000000-0000-4000-8000-0000000000a4')
   and not exists (select 1 from auth.identities i where i.user_id = u.id and i.provider = 'email');

-- -----------------------------------------------------------------------------
-- 1) Datos base del negocio, como service_role (igual que los tests de
--    integración con la clave de servicio).
-- -----------------------------------------------------------------------------
begin;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

insert into public.tenants (id, name, slug, status)
select 'd0000000-0000-4000-8000-000000000001', 'Demo Kiosco', 'demo-kiosco', 'active'
 where not exists (select 1 from public.tenants where id = 'd0000000-0000-4000-8000-000000000001');

insert into public.subscription_addons (tenant_id, addon_key, status, source)
select 'd0000000-0000-4000-8000-000000000001', k, 'active', 'granted'
  from unnest(array['multi_sucursal', 'cuenta_corriente']) as k
 where not exists (select 1 from public.subscription_addons sa
                    where sa.tenant_id = 'd0000000-0000-4000-8000-000000000001' and sa.addon_key = k);

insert into public.tenant_users (tenant_id, user_id, role, status)
select 'd0000000-0000-4000-8000-000000000001', m.user_id, m.role, 'active'
  from (values
    ('d0000000-0000-4000-8000-0000000000a1'::uuid, 'owner'),
    ('d0000000-0000-4000-8000-0000000000a2'::uuid, 'manager'),
    ('d0000000-0000-4000-8000-0000000000a3'::uuid, 'cashier'),
    ('d0000000-0000-4000-8000-0000000000a4'::uuid, 'viewer')
  ) as m(user_id, role)
 where not exists (select 1 from public.tenant_users tu
                    where tu.tenant_id = 'd0000000-0000-4000-8000-000000000001' and tu.user_id = m.user_id);

-- Venta sin bloqueo por stock (como los tests de caja): el demo no se frena si
-- alguien juega con el stock.
insert into public.pos_settings (tenant_id, allow_negative_stock)
select 'd0000000-0000-4000-8000-000000000001', true
 where not exists (select 1 from public.pos_settings where tenant_id = 'd0000000-0000-4000-8000-000000000001');

-- Sucursales: de a una (el trigger marca principal a la primera).
insert into public.stores (id, tenant_id, name, address)
select 'd0000000-0000-4000-8000-0000000000b1', 'd0000000-0000-4000-8000-000000000001', 'Centro', 'San Martín 1234'
 where not exists (select 1 from public.stores where id = 'd0000000-0000-4000-8000-0000000000b1');
insert into public.stores (id, tenant_id, name, address)
select 'd0000000-0000-4000-8000-0000000000b2', 'd0000000-0000-4000-8000-000000000001', 'Barrio Norte', 'Belgrano 567'
 where not exists (select 1 from public.stores where id = 'd0000000-0000-4000-8000-0000000000b2');

insert into public.cash_registers (id, tenant_id, store_id, name)
select r.id, 'd0000000-0000-4000-8000-000000000001', r.store_id, r.name
  from (values
    ('d0000000-0000-4000-8000-0000000000c1'::uuid, 'd0000000-0000-4000-8000-0000000000b1'::uuid, 'Caja Centro'),
    ('d0000000-0000-4000-8000-0000000000c2'::uuid, 'd0000000-0000-4000-8000-0000000000b2'::uuid, 'Caja Norte')
  ) as r(id, store_id, name)
 where not exists (select 1 from public.cash_registers x where x.id = r.id);

insert into public.categories (id, tenant_id, name, sort_order)
select ('d0000000-0000-4000-8003-' || lpad(c.n::text, 12, '0'))::uuid,
       'd0000000-0000-4000-8000-000000000001', c.name, c.n
  from (values (1, 'Bebidas'), (2, 'Golosinas'), (3, 'Almacén'),
               (4, 'Limpieza'), (5, 'Cigarrillos'), (6, 'Lácteos')) as c(n, name)
 where not exists (select 1 from public.categories x
                    where x.id = ('d0000000-0000-4000-8003-' || lpad(c.n::text, 12, '0'))::uuid);

-- 30 productos (precios redondos en pesos; costo ~60%).
insert into public.products (id, tenant_id, category_id, sku, name, price, cost, stock)
select ('d0000000-0000-4000-8001-' || lpad(p.n::text, 12, '0'))::uuid,
       'd0000000-0000-4000-8000-000000000001',
       ('d0000000-0000-4000-8003-' || lpad(p.cat::text, 12, '0'))::uuid,
       'DEMO-' || lpad(p.n::text, 3, '0'), p.name, p.price, round(p.price * 0.6), p.stock
  from (values
    ( 1, 1, 'Agua mineral 500 ml',          900, 120),
    ( 2, 1, 'Gaseosa cola 500 ml',         1500, 100),
    ( 3, 1, 'Gaseosa lima 1,5 l',          2600,  60),
    ( 4, 1, 'Jugo de naranja 1 l',         1800,  40),
    ( 5, 1, 'Bebida isotónica 500 ml',     1700,  50),
    ( 6, 1, 'Cerveza lata 473 ml',         2200,  80),
    ( 7, 2, 'Alfajor triple',              1200, 150),
    ( 8, 2, 'Alfajor simple',               700, 200),
    ( 9, 2, 'Chocolate con leche 100 g',   2500,  60),
    (10, 2, 'Caramelos masticables',        300, 300),
    (11, 2, 'Chicle menta',                 500, 250),
    (12, 2, 'Turrón de maní',               400, 180),
    (13, 3, 'Galletitas de agua',          1100,  90),
    (14, 3, 'Galletitas dulces rellenas',  1300,  90),
    (15, 3, 'Yerba mate 1 kg',             4500,  40),
    (16, 3, 'Azúcar 1 kg',                 1400,  50),
    (17, 3, 'Fideos secos 500 g',          1200,  70),
    (18, 3, 'Arroz largo fino 1 kg',       1900,  45),
    (19, 3, 'Papas fritas 150 g',          2300,  70),
    (20, 4, 'Lavandina 1 l',               1000,  40),
    (21, 4, 'Detergente 500 ml',           1600,  35),
    (22, 4, 'Esponja multiuso',             800,  60),
    (23, 4, 'Papel higiénico x4',          2800,  30),
    (24, 5, 'Encendedor',                   900, 100),
    (25, 5, 'Papel para armar',             600, 120),
    (26, 5, 'Pilas AA x2',                 2400,  40),
    (27, 6, 'Leche entera 1 l',            1500,  48),
    (28, 6, 'Yogur bebible 1 l',           2100,  30),
    (29, 6, 'Queso cremoso 250 g',         3900,  20),
    (30, 6, 'Manteca 200 g',               2700,  25)
  ) as p(n, cat, name, price, stock)
 where not exists (select 1 from public.products x
                    where x.id = ('d0000000-0000-4000-8001-' || lpad(p.n::text, 12, '0'))::uuid);

insert into public.customers (id, tenant_id, name, phone, email, credit_limit)
select ('d0000000-0000-4000-8002-' || lpad(c.n::text, 12, '0'))::uuid,
       'd0000000-0000-4000-8000-000000000001', c.name, c.phone,
       'cliente' || c.n || '@demo.ninjasoft.local', c.credit_limit
  from (values
    ( 1, 'Cliente Cuenta Corriente', '341-555-0101', 50000),
    ( 2, 'Ana Gómez',                '341-555-0102', 0),
    ( 3, 'Bruno Díaz',               '341-555-0103', 0),
    ( 4, 'Carla Ruiz',               '341-555-0104', 0),
    ( 5, 'Diego Fernández',          '341-555-0105', 0),
    ( 6, 'Elena Martínez',           '341-555-0106', 0),
    ( 7, 'Facundo López',            '341-555-0107', 0),
    ( 8, 'Gabriela Sosa',            '341-555-0108', 0),
    ( 9, 'Hernán Castro',            '341-555-0109', 0),
    (10, 'Inés Romero',              '341-555-0110', 0)
  ) as c(n, name, phone, credit_limit)
 where not exists (select 1 from public.customers x
                    where x.id = ('d0000000-0000-4000-8002-' || lpad(c.n::text, 12, '0'))::uuid);

commit;

-- -----------------------------------------------------------------------------
-- 2) Turno del cajero en la Caja Centro: todo por RPC, como el cajero.
--    Cada DO corre como postgres para mirar el estado y cambia de rol (SET
--    LOCAL ROLE authenticated + request.jwt.claims del cajero) sólo para
--    llamar a la RPC. Las ventas confirman de a una (COMMIT dentro del DO).
-- -----------------------------------------------------------------------------

-- 2a) Apertura con $20.000, sólo si la caja nunca tuvo turno.
do $demo$
begin
  if exists (select 1 from public.cash_shifts
              where cash_register_id = 'd0000000-0000-4000-8000-0000000000c1') then
    return;
  end if;
  perform set_config('request.jwt.claims', json_build_object(
    'sub', 'd0000000-0000-4000-8000-0000000000a3', 'role', 'authenticated', 'aud', 'authenticated',
    'email', 'cashier@demo.ninjasoft.local',
    'app_metadata', json_build_object('provider', 'email',
                                      'current_tenant_id', 'd0000000-0000-4000-8000-000000000001'))::text, true);
  execute 'set local role authenticated';
  perform public.open_cash_shift('d0000000-0000-4000-8000-0000000000c1', 20000);
  execute 'reset role';
end
$demo$;

-- 2b) 20 ventas con create_sale. Venta i: producto ((7i) mod 30)+1 × (i mod 3)+1
--     y, si i es par, producto ((11i) mod 30)+1 × 1. Débito cada 4 ventas; la
--     7 va a cuenta corriente del cliente 1; el resto, efectivo.
do $demo$
declare
  v_shift uuid;
  v_done  int;
  v_items jsonb;
  v_total numeric;
  v_pay   jsonb;
  v_cust  uuid;
  v_p1    uuid;
  v_p2    uuid;
  v_res   jsonb;
begin
  select id into v_shift from public.cash_shifts
   where cash_register_id = 'd0000000-0000-4000-8000-0000000000c1' and status = 'open'
   order by opened_at limit 1;
  if v_shift is null then
    return;
  end if;
  select count(*) into v_done from public.sales where cash_shift_id = v_shift;

  for i in (v_done + 1)..20 loop
    v_p1 := ('d0000000-0000-4000-8001-' || lpad(((7 * i) % 30 + 1)::text, 12, '0'))::uuid;
    v_p2 := ('d0000000-0000-4000-8001-' || lpad(((11 * i) % 30 + 1)::text, 12, '0'))::uuid;

    select jsonb_agg(jsonb_build_object('product_id', p.id, 'quantity', l.qty,
                                        'unit_price', p.price, 'discount', 0) order by l.ord),
           sum(p.price * l.qty)
      into v_items, v_total
      from (select v_p1 as id, (i % 3) + 1 as qty, 1 as ord
            union all
            select v_p2, 1, 2 where i % 2 = 0 and v_p2 <> v_p1) l
      join public.products p on p.id = l.id;

    v_cust := null;
    if i = 7 then
      v_cust := 'd0000000-0000-4000-8002-000000000001';
      v_pay := jsonb_build_array(jsonb_build_object('method', 'account', 'amount', v_total));
    elsif i % 4 = 0 then
      v_pay := jsonb_build_array(jsonb_build_object('method', 'debit', 'amount', v_total));
    else
      v_pay := jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', v_total));
    end if;

    perform set_config('request.jwt.claims', json_build_object(
      'sub', 'd0000000-0000-4000-8000-0000000000a3', 'role', 'authenticated', 'aud', 'authenticated',
      'email', 'cashier@demo.ninjasoft.local',
      'app_metadata', json_build_object('provider', 'email',
                                        'current_tenant_id', 'd0000000-0000-4000-8000-000000000001'))::text, true);
    execute 'set local role authenticated';
    v_res := public.create_sale(
      p_items => v_items,
      p_payments => v_pay,
      p_customer_id => v_cust,
      p_cash_shift_id => v_shift
    );
    execute 'reset role';
    commit;
  end loop;
end
$demo$;

-- 2c) Anulación de la venta 5 y devolución de 1 unidad de la primera línea de
--     la venta 10 (reintegro en efectivo, en el mismo turno). Cada una sólo si
--     no se hizo.
do $demo$
declare
  v_shift  uuid;
  v_sale5  uuid;
  v_sale10 uuid;
  v_item   uuid;
  v_claims text := json_build_object(
    'sub', 'd0000000-0000-4000-8000-0000000000a3', 'role', 'authenticated', 'aud', 'authenticated',
    'email', 'cashier@demo.ninjasoft.local',
    'app_metadata', json_build_object('provider', 'email',
                                      'current_tenant_id', 'd0000000-0000-4000-8000-000000000001'))::text;
begin
  select id into v_shift from public.cash_shifts
   where cash_register_id = 'd0000000-0000-4000-8000-0000000000c1' and status = 'open'
   order by opened_at limit 1;
  if v_shift is null or (select count(*) from public.sales where cash_shift_id = v_shift) < 20 then
    return;
  end if;

  select id into v_sale5 from public.sales where cash_shift_id = v_shift
   order by number offset 4 limit 1;
  select id into v_sale10 from public.sales where cash_shift_id = v_shift
   order by number offset 9 limit 1;

  if not exists (select 1 from public.sales where cash_shift_id = v_shift and status = 'voided') then
    perform set_config('request.jwt.claims', v_claims, true);
    execute 'set local role authenticated';
    perform public.void_sale(v_sale5, 'Demo: el cliente se arrepintió');
    execute 'reset role';
    commit;
  end if;

  if not exists (select 1 from public.sale_returns where sale_id = v_sale10) then
    select si.id into v_item from public.sale_items si
     where si.sale_id = v_sale10 order by si.created_at, si.id limit 1;
    perform set_config('request.jwt.claims', v_claims, true);
    execute 'set local role authenticated';
    perform public.return_sale_v2(
      p_sale_id => v_sale10,
      p_items => jsonb_build_array(jsonb_build_object('sale_item_id', v_item, 'quantity', 1)),
      p_refund => 'cash',
      p_cash_shift_id => v_shift
    );
    execute 'reset role';
    commit;
  end if;
end
$demo$;

-- 2d) Cierre contando exactamente el efectivo esperado: apertura + ventas en
--     efectivo − anulaciones en efectivo + ingresos − egresos (la devolución
--     es un egreso en efectivo).
do $demo$
declare
  v_shift    uuid;
  v_opening  numeric;
  v_expected numeric;
begin
  select id, opening_amount into v_shift, v_opening from public.cash_shifts
   where cash_register_id = 'd0000000-0000-4000-8000-0000000000c1' and status = 'open'
   order by opened_at limit 1;
  if v_shift is null
     or not exists (select 1 from public.sales where cash_shift_id = v_shift and status = 'voided')
     or not exists (select 1 from public.sale_returns r join public.sales s on s.id = r.sale_id
                     where s.cash_shift_id = v_shift) then
    return;
  end if;

  select v_opening + coalesce(sum(case
           when m.type = 'sale'      and m.payment_method = 'cash' then m.amount
           when m.type = 'sale_void' and m.payment_method = 'cash' then -m.amount
           when m.type = 'income'  then m.amount
           when m.type = 'expense' then -m.amount
           else 0 end), 0)
    into v_expected
    from public.cash_movements m
   where m.cash_shift_id = v_shift;

  perform set_config('request.jwt.claims', json_build_object(
    'sub', 'd0000000-0000-4000-8000-0000000000a3', 'role', 'authenticated', 'aud', 'authenticated',
    'email', 'cashier@demo.ninjasoft.local',
    'app_metadata', json_build_object('provider', 'email',
                                      'current_tenant_id', 'd0000000-0000-4000-8000-000000000001'))::text, true);
  execute 'set local role authenticated';
  perform public.close_cash_shift(v_shift, v_expected, 'Cierre del turno demo');
  execute 'reset role';
end
$demo$;

-- Resumen (lo imprime el script).
select 'seed_demo ' || json_build_object(
  'stores',     (select count(*) from public.stores where tenant_id = 'd0000000-0000-4000-8000-000000000001'),
  'registers',  (select count(*) from public.cash_registers where tenant_id = 'd0000000-0000-4000-8000-000000000001'),
  'products',   (select count(*) from public.products where tenant_id = 'd0000000-0000-4000-8000-000000000001'),
  'customers',  (select count(*) from public.customers where tenant_id = 'd0000000-0000-4000-8000-000000000001'),
  'sales',      (select count(*) from public.sales where tenant_id = 'd0000000-0000-4000-8000-000000000001'),
  'returns',    (select count(*) from public.sale_returns where tenant_id = 'd0000000-0000-4000-8000-000000000001'),
  'shifts',     (select count(*) from public.cash_shifts where tenant_id = 'd0000000-0000-4000-8000-000000000001'),
  'z_closures', (select count(*) from public.cash_z_closures where tenant_id = 'd0000000-0000-4000-8000-000000000001')
)::text;
