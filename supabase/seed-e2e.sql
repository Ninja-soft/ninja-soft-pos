-- =============================================================================
-- seed-e2e.sql — tenant QA LOCAL para el suite E2E (OPS-17, F1.5, ADR-221)
--
-- SÓLO PARA SUPABASE LOCAL. Lo aplica `pnpm e2e:local` (scripts/e2e-local-setup.mjs),
-- que se niega a correr si la API o la base no son 127.0.0.1 / localhost. No es
-- parte de `supabase/seed.sql` ni del seed demo (OPS-16): es un negocio aparte
-- porque los specs crean, anulan y dan de baja datos, y el demo tiene que
-- quedar con sus conteos fijos.
--
-- Qué deja (UUIDs fijos, prefijo e2e00000-…), lo que pide tests/e2e/README.md:
--   * Negocio "NinjaSoft QA local" (slug ninjasoft-qa-local) con cuenta_corriente
--     otorgada (subscription_addons source 'granted') y, desde OPS-18, suscripción
--     activa a un plan propio "qa_e2e_full" con todas las features prendidas
--     (como el tenant QA de prod, que está en el plan más alto).
--   * Owner qa-owner@e2e.ninjasoft.local (password fija "E2e-ninja-1234!",
--     sólo local; el suite entra por magic link, ver scripts/e2e-session.mjs).
--   * 1 sucursal "Casa central" y la "Caja QA" (el suite abre el turno si
--     está cerrado y lo deja abierto).
--   * Desde OPS-28, un encargado (qa-manager@e2e.ninjasoft.local) y un solo
--     lectura (qa-viewer@e2e.ninjasoft.local) del mismo negocio, para
--     tests/e2e/permisos-roles.spec.ts (misma password local, entran por magic link).
--   * 1 categoría y 4 productos con stock (el 4º, "QA Venta de días anteriores",
--     sólo lo usa la venta de un día anterior de abajo).
--   * El cliente "E2E Cliente QA" con cuenta corriente (límite $100.000) y
--     saldo: una venta a cuenta corriente con create_sale en un turno que se
--     cierra contando lo esperado (todo por RPC, como el owner).
--   * OPS-28: una venta con débito a "E2E Cliente QA" de "QA Venta de días
--     anteriores", en ese mismo turno, con la fecha movida 2 días atrás: el
--     encargado la anula en permisos-roles.spec.ts (sales.void.past_days).
--   * Un catálogo de Tiendita de regalo ("Catálogo QA local", tienda E2EQA,
--     6 productos con EAN válido cargados con catalog_sync_upsert_products).
--
-- Idempotente: "insert … where not exists" y cada paso del turno mira el
-- estado antes de actuar. Correrlo dos veces deja los mismos conteos.
-- =============================================================================

\set ON_ERROR_STOP 1
set client_min_messages = warning;

-- -----------------------------------------------------------------------------
-- 0) Owner en auth (como postgres). handle_new_user crea public.users.
-- -----------------------------------------------------------------------------
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
)
select '00000000-0000-0000-0000-000000000000'::uuid,
       'e2e00000-0000-4000-8000-0000000000a1'::uuid, 'authenticated', 'authenticated',
       'qa-owner@e2e.ninjasoft.local',
       extensions.crypt('E2e-ninja-1234!', extensions.gen_salt('bf')), now(),
       jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'),
                          'current_tenant_id', 'e2e00000-0000-4000-8000-000000000001'),
       jsonb_build_object('full_name', 'Dueño QA (e2e)'), now(), now(),
       '', '', '', ''
 where not exists (select 1 from auth.users where id = 'e2e00000-0000-4000-8000-0000000000a1');

insert into auth.identities (id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
select u.id, u.id::text, u.id,
       jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true),
       'email', now(), now(), now()
  from auth.users u
 where u.id = 'e2e00000-0000-4000-8000-0000000000a1'
   and not exists (select 1 from auth.identities i where i.user_id = u.id and i.provider = 'email');

-- OPS-28: encargado y solo lectura del negocio QA (mismo patrón que el owner).
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
)
select '00000000-0000-0000-0000-000000000000'::uuid, m.id, 'authenticated', 'authenticated', m.email,
       extensions.crypt('E2e-ninja-1234!', extensions.gen_salt('bf')), now(),
       jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'),
                          'current_tenant_id', 'e2e00000-0000-4000-8000-000000000001'),
       jsonb_build_object('full_name', m.full_name), now(), now(),
       '', '', '', ''
  from (values
    ('e2e00000-0000-4000-8000-0000000000a2'::uuid, 'qa-manager@e2e.ninjasoft.local', 'Encargado QA (e2e)'),
    ('e2e00000-0000-4000-8000-0000000000a3'::uuid, 'qa-viewer@e2e.ninjasoft.local',  'Solo lectura QA (e2e)')
  ) as m(id, email, full_name)
 where not exists (select 1 from auth.users x where x.id = m.id);

insert into auth.identities (id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
select u.id, u.id::text, u.id,
       jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true),
       'email', now(), now(), now()
  from auth.users u
 where u.id in ('e2e00000-0000-4000-8000-0000000000a2', 'e2e00000-0000-4000-8000-0000000000a3')
   and not exists (select 1 from auth.identities i where i.user_id = u.id and i.provider = 'email');

-- -----------------------------------------------------------------------------
-- 1) Datos base del negocio y catálogo global de Tiendita, como service_role.
-- -----------------------------------------------------------------------------
begin;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

insert into public.tenants (id, name, slug, status)
select 'e2e00000-0000-4000-8000-000000000001', 'NinjaSoft QA local', 'ninjasoft-qa-local', 'active'
 where not exists (select 1 from public.tenants where id = 'e2e00000-0000-4000-8000-000000000001');

insert into public.subscription_addons (tenant_id, addon_key, status, source)
select 'e2e00000-0000-4000-8000-000000000001', 'cuenta_corriente', 'active', 'granted'
 where not exists (select 1 from public.subscription_addons
                    where tenant_id = 'e2e00000-0000-4000-8000-000000000001'
                      and addon_key = 'cuenta_corriente');

-- OPS-18: el tenant QA de prod está en el plan más alto y los specs recorren
-- funciones OPTIONAL (listas de precios, compras, conciliación, ficha 360,
-- auditoría, medios de pago…). Las matrices de los planes públicos se editan
-- en el panel interno de prod, así que en una base local los planes casi no
-- tienen módulos: sin esto el negocio ve el upsell. Plan propio del tenant
-- (plans.tenant_id, como los planes a medida) sobre el plan público más caro,
-- con TODAS las features de la tabla `features` prendidas salvo el add-on del
-- asistente IA (servicio externo; asistente.spec.ts es @external) y sin cupos.
insert into public.plans (key, name, description, monthly_price_ars, yearly_price_ars, limits, is_active, tenant_id, base_plan_key)
select 'qa_e2e_full', 'QA e2e (todo prendido)',
       'Plan propio del tenant QA local (OPS-18): todas las features prendidas. Sólo bases locales.',
       0, 0,
       -- Sin cupos (max_stores, max_products…): igual que sin plan, "sin límite".
       jsonb_build_object('modules',
                 coalesce(b.limits -> 'modules', '{}'::jsonb)
                 || coalesce((select jsonb_object_agg(f.key, true) from public.features f
                               where f.key not in ('asistente_ia', 'ai_assistant')), '{}'::jsonb)),
       true, 'e2e00000-0000-4000-8000-000000000001', b.key
  from (select 1) one
  left join lateral (select p.key, p.limits from public.plans p
                      where p.tenant_id is null and p.is_active
                      order by p.monthly_price_ars desc nulls last limit 1) b on true
 where not exists (select 1 from public.plans where key = 'qa_e2e_full');

insert into public.subscriptions (tenant_id, plan_id, status, billing_cycle, current_period_start, current_period_end)
select 'e2e00000-0000-4000-8000-000000000001', p.id, 'active', 'yearly', now() - interval '1 day', now() + interval '365 days'
  from public.plans p
 where p.key = 'qa_e2e_full'
   and not exists (select 1 from public.subscriptions where tenant_id = 'e2e00000-0000-4000-8000-000000000001');

insert into public.tenant_users (tenant_id, user_id, role, status)
select 'e2e00000-0000-4000-8000-000000000001', 'e2e00000-0000-4000-8000-0000000000a1', 'owner', 'active'
 where not exists (select 1 from public.tenant_users
                    where tenant_id = 'e2e00000-0000-4000-8000-000000000001'
                      and user_id = 'e2e00000-0000-4000-8000-0000000000a1');

-- OPS-28: encargado y solo lectura (rol de sistema de su nivel, sin sucursal
-- asignada: con una sola sucursal ven todo el negocio).
insert into public.tenant_users (tenant_id, user_id, role, status)
select 'e2e00000-0000-4000-8000-000000000001', m.user_id, m.role, 'active'
  from (values
    ('e2e00000-0000-4000-8000-0000000000a2'::uuid, 'manager'),
    ('e2e00000-0000-4000-8000-0000000000a3'::uuid, 'viewer')
  ) as m(user_id, role)
 where not exists (select 1 from public.tenant_users
                    where tenant_id = 'e2e00000-0000-4000-8000-000000000001'
                      and user_id = m.user_id);

-- Venta sin bloqueo por stock: los specs venden productos que crean ellos.
insert into public.pos_settings (tenant_id, allow_negative_stock)
select 'e2e00000-0000-4000-8000-000000000001', true
 where not exists (select 1 from public.pos_settings where tenant_id = 'e2e00000-0000-4000-8000-000000000001');

insert into public.stores (id, tenant_id, name, address)
select 'e2e00000-0000-4000-8000-0000000000b1', 'e2e00000-0000-4000-8000-000000000001', 'Casa central', 'Córdoba 1000'
 where not exists (select 1 from public.stores where id = 'e2e00000-0000-4000-8000-0000000000b1');

insert into public.cash_registers (id, tenant_id, store_id, name)
select 'e2e00000-0000-4000-8000-0000000000c1', 'e2e00000-0000-4000-8000-000000000001',
       'e2e00000-0000-4000-8000-0000000000b1', 'Caja QA'
 where not exists (select 1 from public.cash_registers where id = 'e2e00000-0000-4000-8000-0000000000c1');

insert into public.categories (id, tenant_id, name, sort_order)
select 'e2e00000-0000-4000-8003-000000000001', 'e2e00000-0000-4000-8000-000000000001', 'QA General', 1
 where not exists (select 1 from public.categories where id = 'e2e00000-0000-4000-8003-000000000001');

insert into public.products (id, tenant_id, category_id, sku, name, price, cost, stock)
select ('e2e00000-0000-4000-8001-' || lpad(p.n::text, 12, '0'))::uuid,
       'e2e00000-0000-4000-8000-000000000001', 'e2e00000-0000-4000-8003-000000000001',
       'E2EQA-' || lpad(p.n::text, 3, '0'), p.name, p.price, round(p.price * 0.6), p.stock
  from (values
    (1, 'QA Agua 500 ml',      1000, 100),
    (2, 'QA Alfajor',           800, 100),
    (3, 'QA Yerba 1 kg',       4500,  50),
    (4, 'QA Venta de días anteriores', 700, 100)
  ) as p(n, name, price, stock)
 where not exists (select 1 from public.products x
                    where x.id = ('e2e00000-0000-4000-8001-' || lpad(p.n::text, 12, '0'))::uuid);

insert into public.customers (id, tenant_id, name, phone, email, credit_limit)
select 'e2e00000-0000-4000-8002-000000000001', 'e2e00000-0000-4000-8000-000000000001',
       'E2E Cliente QA', '341-555-0900', 'cliente-qa@e2e.ninjasoft.local', 100000
 where not exists (select 1 from public.customers where id = 'e2e00000-0000-4000-8002-000000000001');

-- Tiendita: tienda de origen, catálogo activo de regalo para el tenant QA.
insert into public.catalog_stores (key, name)
select 'E2EQA', 'Tienda QA local'
 where not exists (select 1 from public.catalog_stores where key = 'E2EQA');

insert into public.catalogs (id, key, name, description, price_ars, dedupe_by_ean, is_active, product_count)
select 'e2e00000-0000-4000-8004-000000000001', 'e2e-qa-local', 'Catálogo QA local',
       'Catálogo de prueba del suite E2E (sólo Supabase local).', 0, true, true, 6
 where not exists (select 1 from public.catalogs where id = 'e2e00000-0000-4000-8004-000000000001');

insert into public.catalog_store_map (catalog_id, store_key)
select 'e2e00000-0000-4000-8004-000000000001', 'E2EQA'
 where not exists (select 1 from public.catalog_store_map
                    where catalog_id = 'e2e00000-0000-4000-8004-000000000001' and store_key = 'E2EQA');

insert into public.tenant_catalog_purchases (tenant_id, catalog_id, source)
select 'e2e00000-0000-4000-8000-000000000001', 'e2e00000-0000-4000-8004-000000000001', 'granted'
 where not exists (select 1 from public.tenant_catalog_purchases
                    where tenant_id = 'e2e00000-0000-4000-8000-000000000001'
                      and catalog_id = 'e2e00000-0000-4000-8004-000000000001');

-- Productos del catálogo por el camino real del sync (catalog_items +
-- catalog_offers). Sólo la primera vez: la segunda corrida no toca nada.
do $e2e$
begin
  if exists (select 1 from public.catalog_offers where store_key = 'E2EQA') then
    return;
  end if;
  perform public.catalog_sync_upsert_products(null, 'E2EQA', false, jsonb_build_array(
    jsonb_build_object('ean', '7799990000017', 'titulo', 'QA Aceite de girasol 900 ml', 'precio', 2900, 'disponible', true, 'estado', 'ACTIVO', 'marca', 'QA', 'categoria_path', 'Almacén > Aceites'),
    jsonb_build_object('ean', '7799990000024', 'titulo', 'QA Arroz largo fino 1 kg',    'precio', 1900, 'disponible', true, 'estado', 'ACTIVO', 'marca', 'QA', 'categoria_path', 'Almacén > Arroz'),
    jsonb_build_object('ean', '7799990000031', 'titulo', 'QA Fideos tirabuzón 500 g',   'precio', 1200, 'disponible', true, 'estado', 'ACTIVO', 'marca', 'QA', 'categoria_path', 'Almacén > Pastas'),
    jsonb_build_object('ean', '7799990000048', 'titulo', 'QA Gaseosa cola 1,5 l',       'precio', 2600, 'disponible', true, 'estado', 'ACTIVO', 'marca', 'QA', 'categoria_path', 'Bebidas > Gaseosas'),
    jsonb_build_object('ean', '7799990000055', 'titulo', 'QA Galletitas de agua',       'precio', 1100, 'disponible', true, 'estado', 'ACTIVO', 'marca', 'QA', 'categoria_path', 'Almacén > Galletitas'),
    jsonb_build_object('ean', '7799990000062', 'titulo', 'QA Detergente 500 ml',        'precio', 1600, 'disponible', true, 'estado', 'ACTIVO', 'marca', 'QA', 'categoria_path', 'Limpieza > Lavado')
  ));
end
$e2e$;

commit;

-- -----------------------------------------------------------------------------
-- 2) Saldo del cliente QA: turno de la Caja QA abierto por el owner con $0,
--    una venta a cuenta corriente con create_sale y el cierre contando lo
--    esperado. Todo por RPC, como el owner (rol authenticated + claims).
-- -----------------------------------------------------------------------------

-- 2a) Apertura, sólo si la caja nunca tuvo turno.
do $e2e$
begin
  if exists (select 1 from public.cash_shifts
              where cash_register_id = 'e2e00000-0000-4000-8000-0000000000c1') then
    return;
  end if;
  perform set_config('request.jwt.claims', json_build_object(
    'sub', 'e2e00000-0000-4000-8000-0000000000a1', 'role', 'authenticated', 'aud', 'authenticated',
    'email', 'qa-owner@e2e.ninjasoft.local',
    'app_metadata', json_build_object('provider', 'email',
                                      'current_tenant_id', 'e2e00000-0000-4000-8000-000000000001'))::text, true);
  execute 'set local role authenticated';
  perform public.open_cash_shift('e2e00000-0000-4000-8000-0000000000c1', 0);
  execute 'reset role';
end
$e2e$;

-- 2b) Venta a cuenta corriente (2 × QA Yerba = $9.000), sólo si el turno
--     abierto todavía no tiene ventas.
do $e2e$
declare
  v_shift uuid;
begin
  select id into v_shift from public.cash_shifts
   where cash_register_id = 'e2e00000-0000-4000-8000-0000000000c1' and status = 'open'
   order by opened_at limit 1;
  if v_shift is null or exists (select 1 from public.sales where cash_shift_id = v_shift) then
    return;
  end if;
  perform set_config('request.jwt.claims', json_build_object(
    'sub', 'e2e00000-0000-4000-8000-0000000000a1', 'role', 'authenticated', 'aud', 'authenticated',
    'email', 'qa-owner@e2e.ninjasoft.local',
    'app_metadata', json_build_object('provider', 'email',
                                      'current_tenant_id', 'e2e00000-0000-4000-8000-000000000001'))::text, true);
  execute 'set local role authenticated';
  perform public.create_sale(
    p_items => jsonb_build_array(jsonb_build_object(
      'product_id', 'e2e00000-0000-4000-8001-000000000003', 'quantity', 2,
      'unit_price', 4500, 'discount', 0)),
    p_payments => jsonb_build_array(jsonb_build_object('method', 'account', 'amount', 9000)),
    p_customer_id => 'e2e00000-0000-4000-8002-000000000001',
    p_cash_shift_id => v_shift
  );
  execute 'reset role';
end
$e2e$;

-- 2b2) OPS-28: venta con débito a "E2E Cliente QA" de "QA Venta de días
--      anteriores" en el mismo turno, sólo si el turno abierto ya tiene la
--      venta de 2b y esta venta no existe. Después se le mueve la fecha 2 días
--      atrás (como service_role): void_sale mira el día de created_at. Con
--      débito y no en efectivo: el cierre de 2c tiene que dejar $0 en el
--      cajón (si no, el POS pide confirmar la apertura en $0 y los specs que
--      abren caja quedan trabados).
do $e2e$
declare
  v_shift uuid;
begin
  select id into v_shift from public.cash_shifts
   where cash_register_id = 'e2e00000-0000-4000-8000-0000000000c1' and status = 'open'
   order by opened_at limit 1;
  if v_shift is null
     or not exists (select 1 from public.sales where cash_shift_id = v_shift)
     or exists (select 1 from public.sale_items
                 where tenant_id = 'e2e00000-0000-4000-8000-000000000001'
                   and product_id = 'e2e00000-0000-4000-8001-000000000004') then
    return;
  end if;
  perform set_config('request.jwt.claims', json_build_object(
    'sub', 'e2e00000-0000-4000-8000-0000000000a1', 'role', 'authenticated', 'aud', 'authenticated',
    'email', 'qa-owner@e2e.ninjasoft.local',
    'app_metadata', json_build_object('provider', 'email',
                                      'current_tenant_id', 'e2e00000-0000-4000-8000-000000000001'))::text, true);
  execute 'set local role authenticated';
  perform public.create_sale(
    p_items => jsonb_build_array(jsonb_build_object(
      'product_id', 'e2e00000-0000-4000-8001-000000000004', 'quantity', 1,
      'unit_price', 700, 'discount', 0)),
    p_payments => jsonb_build_array(jsonb_build_object('method', 'debit', 'amount', 700)),
    p_customer_id => 'e2e00000-0000-4000-8002-000000000001',
    p_cash_shift_id => v_shift
  );
  execute 'reset role';
end
$e2e$;

begin;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
update public.sales s
   set created_at = now() - interval '2 days'
 where s.tenant_id = 'e2e00000-0000-4000-8000-000000000001'
   and s.status = 'completed'
   and s.created_at > now() - interval '1 day'
   and exists (select 1 from public.sale_items i
                where i.sale_id = s.id
                  and i.product_id = 'e2e00000-0000-4000-8001-000000000004');
commit;

-- 2c) Cierre contando el efectivo esperado (apertura + movimientos en efectivo).
do $e2e$
declare
  v_shift    uuid;
  v_opening  numeric;
  v_expected numeric;
begin
  select id, opening_amount into v_shift, v_opening from public.cash_shifts
   where cash_register_id = 'e2e00000-0000-4000-8000-0000000000c1' and status = 'open'
   order by opened_at limit 1;
  if v_shift is null or not exists (select 1 from public.sales where cash_shift_id = v_shift) then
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
    'sub', 'e2e00000-0000-4000-8000-0000000000a1', 'role', 'authenticated', 'aud', 'authenticated',
    'email', 'qa-owner@e2e.ninjasoft.local',
    'app_metadata', json_build_object('provider', 'email',
                                      'current_tenant_id', 'e2e00000-0000-4000-8000-000000000001'))::text, true);
  execute 'set local role authenticated';
  perform public.close_cash_shift(v_shift, v_expected, 'Cierre del turno QA (seed e2e)');
  execute 'reset role';
end
$e2e$;

-- Resumen (lo imprime el script).
select 'seed_e2e ' || json_build_object(
  'tenant_id',  'e2e00000-0000-4000-8000-000000000001',
  'owner',      'qa-owner@e2e.ninjasoft.local',
  'members',    (select count(*) from public.tenant_users where tenant_id = 'e2e00000-0000-4000-8000-000000000001'),
  'registers',  (select count(*) from public.cash_registers where tenant_id = 'e2e00000-0000-4000-8000-000000000001'),
  'products',   (select count(*) from public.products where tenant_id = 'e2e00000-0000-4000-8000-000000000001'),
  'customers',  (select count(*) from public.customers where tenant_id = 'e2e00000-0000-4000-8000-000000000001'),
  'sales',      (select count(*) from public.sales where tenant_id = 'e2e00000-0000-4000-8000-000000000001'),
  'shifts',     (select count(*) from public.cash_shifts where tenant_id = 'e2e00000-0000-4000-8000-000000000001'),
  'catalogs',   (select count(*) from public.tenant_catalog_purchases where tenant_id = 'e2e00000-0000-4000-8000-000000000001'),
  'catalog_offers', (select count(*) from public.catalog_offers where store_key = 'E2EQA')
)::text;
