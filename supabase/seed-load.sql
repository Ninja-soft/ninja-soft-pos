-- =============================================================================
-- seed-load.sql — negocio de la prueba de carga de 3 sucursales (OPS-43, F4)
--
-- SÓLO PARA SUPABASE LOCAL / CI. Lo aplica scripts/load-3-sucursales.mjs, que
-- se niega a correr si la API o la base no son 127.0.0.1 / localhost. No es
-- parte de supabase/seed.sql, del demo (OPS-16) ni del tenant QA (OPS-17).
--
-- Qué deja (UUIDs fijos, prefijo 10ad0000-…):
--   * Negocio "Carga 3 sucursales" con un plan propio con todas las features
--     prendidas (stock por sucursal incluido) salvo el asistente IA.
--   * 3 sucursales × 2 cajas, y 6 cajeros (cajero1..6@load.ninjasoft.local,
--     password fija "Load-ninja-1234!", sólo local), cada uno con su sucursal
--     de base (staff_branch_assignments 'home'): cajero 1-2 → sucursal 1,
--     3-4 → sucursal 2, 5-6 → sucursal 3. Cajero N usa la caja N.
--   * Un dueño (owner@load.ninjasoft.local) sin sesión: sólo para que el
--     negocio tenga titular.
--   * 30 productos con 100.000 unidades por sucursal (reparto con
--     movimientos 'adjustment' por sucursal, así product_stock queda igual
--     que en un negocio real con stock por sucursal).
--   * Venta sin stock negativo (allow_negative_stock = false): create_sale
--     hace los controles de saldo por sucursal en cada línea.
--
-- Los turnos los abre y cierra el script con la sesión de cada cajero.
-- Idempotente: "insert … where not exists"; el reparto se hace una sola vez.
-- =============================================================================

\set ON_ERROR_STOP 1
set client_min_messages = warning;

-- -----------------------------------------------------------------------------
-- 0) Usuarios en auth (como postgres). handle_new_user crea public.users.
-- -----------------------------------------------------------------------------
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
)
select '00000000-0000-0000-0000-000000000000'::uuid, m.id, 'authenticated', 'authenticated', m.email,
       extensions.crypt('Load-ninja-1234!', extensions.gen_salt('bf')), now(),
       jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'),
                          'current_tenant_id', '10ad0000-0000-4000-8000-000000000001'),
       jsonb_build_object('full_name', m.full_name), now(), now(),
       '', '', '', ''
  from (values
    ('10ad0000-0000-4000-8000-0000000000a0'::uuid, 'owner@load.ninjasoft.local',   'Dueño carga'),
    ('10ad0000-0000-4000-8000-0000000000a1'::uuid, 'cajero1@load.ninjasoft.local', 'Cajero 1 (carga)'),
    ('10ad0000-0000-4000-8000-0000000000a2'::uuid, 'cajero2@load.ninjasoft.local', 'Cajero 2 (carga)'),
    ('10ad0000-0000-4000-8000-0000000000a3'::uuid, 'cajero3@load.ninjasoft.local', 'Cajero 3 (carga)'),
    ('10ad0000-0000-4000-8000-0000000000a4'::uuid, 'cajero4@load.ninjasoft.local', 'Cajero 4 (carga)'),
    ('10ad0000-0000-4000-8000-0000000000a5'::uuid, 'cajero5@load.ninjasoft.local', 'Cajero 5 (carga)'),
    ('10ad0000-0000-4000-8000-0000000000a6'::uuid, 'cajero6@load.ninjasoft.local', 'Cajero 6 (carga)')
  ) as m(id, email, full_name)
 where not exists (select 1 from auth.users x where x.id = m.id);

insert into auth.identities (id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
select u.id, u.id::text, u.id,
       jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true),
       'email', now(), now(), now()
  from auth.users u
 where u.email like '%@load.ninjasoft.local'
   and not exists (select 1 from auth.identities i where i.user_id = u.id and i.provider = 'email');

-- -----------------------------------------------------------------------------
-- 1) Negocio, plan, sucursales, cajas, personal y catálogo (service_role).
-- -----------------------------------------------------------------------------
begin;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

insert into public.tenants (id, name, slug, status)
select '10ad0000-0000-4000-8000-000000000001', 'Carga 3 sucursales', 'carga-3-sucursales', 'active'
 where not exists (select 1 from public.tenants where id = '10ad0000-0000-4000-8000-000000000001');

-- Plan propio sobre el plan público más caro con todas las features (como
-- qa_e2e_full de seed-e2e.sql): stock_sucursales prendido y sin cupos.
insert into public.plans (key, name, description, monthly_price_ars, yearly_price_ars, limits, is_active, tenant_id, base_plan_key)
select 'load_3_sucursales', 'Carga 3 sucursales (todo prendido)',
       'Plan propio del negocio de la prueba de carga (OPS-43). Sólo bases locales.',
       0, 0,
       jsonb_build_object('modules',
                 coalesce(b.limits -> 'modules', '{}'::jsonb)
                 || coalesce((select jsonb_object_agg(f.key, true) from public.features f
                               where f.key not in ('asistente_ia', 'ai_assistant')), '{}'::jsonb)),
       true, '10ad0000-0000-4000-8000-000000000001', b.key
  from (select 1) one
  left join lateral (select p.key, p.limits from public.plans p
                      where p.tenant_id is null and p.is_active
                      order by p.monthly_price_ars desc nulls last limit 1) b on true
 where not exists (select 1 from public.plans where key = 'load_3_sucursales');

insert into public.subscriptions (tenant_id, plan_id, status, billing_cycle, current_period_start, current_period_end)
select '10ad0000-0000-4000-8000-000000000001', p.id, 'active', 'yearly', now() - interval '1 day', now() + interval '365 days'
  from public.plans p
 where p.key = 'load_3_sucursales'
   and not exists (select 1 from public.subscriptions where tenant_id = '10ad0000-0000-4000-8000-000000000001');

insert into public.tenant_users (tenant_id, user_id, role, status)
select '10ad0000-0000-4000-8000-000000000001', m.user_id, m.role, 'active'
  from (values
    ('10ad0000-0000-4000-8000-0000000000a0'::uuid, 'owner'),
    ('10ad0000-0000-4000-8000-0000000000a1'::uuid, 'cashier'),
    ('10ad0000-0000-4000-8000-0000000000a2'::uuid, 'cashier'),
    ('10ad0000-0000-4000-8000-0000000000a3'::uuid, 'cashier'),
    ('10ad0000-0000-4000-8000-0000000000a4'::uuid, 'cashier'),
    ('10ad0000-0000-4000-8000-0000000000a5'::uuid, 'cashier'),
    ('10ad0000-0000-4000-8000-0000000000a6'::uuid, 'cashier')
  ) as m(user_id, role)
 where not exists (select 1 from public.tenant_users
                    where tenant_id = '10ad0000-0000-4000-8000-000000000001'
                      and user_id = m.user_id);

-- Sin venta en negativo: create_sale controla el saldo total y el de la sucursal.
insert into public.pos_settings (tenant_id, allow_negative_stock)
select '10ad0000-0000-4000-8000-000000000001', false
 where not exists (select 1 from public.pos_settings where tenant_id = '10ad0000-0000-4000-8000-000000000001');

insert into public.stores (id, tenant_id, name, address)
select s.id, '10ad0000-0000-4000-8000-000000000001', s.name, s.address
  from (values
    ('10ad0000-0000-4000-8000-0000000000b1'::uuid, 'Sucursal 1 (carga)', 'Córdoba 100'),
    ('10ad0000-0000-4000-8000-0000000000b2'::uuid, 'Sucursal 2 (carga)', 'Córdoba 200'),
    ('10ad0000-0000-4000-8000-0000000000b3'::uuid, 'Sucursal 3 (carga)', 'Córdoba 300')
  ) as s(id, name, address)
 where not exists (select 1 from public.stores x where x.id = s.id);

insert into public.cash_registers (id, tenant_id, store_id, name)
select r.id, '10ad0000-0000-4000-8000-000000000001', r.store_id, r.name
  from (values
    ('10ad0000-0000-4000-8000-0000000000c1'::uuid, '10ad0000-0000-4000-8000-0000000000b1'::uuid, 'Caja 1'),
    ('10ad0000-0000-4000-8000-0000000000c2'::uuid, '10ad0000-0000-4000-8000-0000000000b1'::uuid, 'Caja 2'),
    ('10ad0000-0000-4000-8000-0000000000c3'::uuid, '10ad0000-0000-4000-8000-0000000000b2'::uuid, 'Caja 3'),
    ('10ad0000-0000-4000-8000-0000000000c4'::uuid, '10ad0000-0000-4000-8000-0000000000b2'::uuid, 'Caja 4'),
    ('10ad0000-0000-4000-8000-0000000000c5'::uuid, '10ad0000-0000-4000-8000-0000000000b3'::uuid, 'Caja 5'),
    ('10ad0000-0000-4000-8000-0000000000c6'::uuid, '10ad0000-0000-4000-8000-0000000000b3'::uuid, 'Caja 6')
  ) as r(id, store_id, name)
 where not exists (select 1 from public.cash_registers x where x.id = r.id);

-- Sucursal de base de cada cajero (con 2+ sucursales, un cajero sin
-- asignación sólo ve la sucursal por defecto).
insert into public.staff_branch_assignments (tenant_id, store_id, user_id, kind, role, valid_from, reason)
select '10ad0000-0000-4000-8000-000000000001', a.store_id, a.user_id, 'home', 'cashier',
       current_date - 30, 'Prueba de carga OPS-43'
  from (values
    ('10ad0000-0000-4000-8000-0000000000a1'::uuid, '10ad0000-0000-4000-8000-0000000000b1'::uuid),
    ('10ad0000-0000-4000-8000-0000000000a2'::uuid, '10ad0000-0000-4000-8000-0000000000b1'::uuid),
    ('10ad0000-0000-4000-8000-0000000000a3'::uuid, '10ad0000-0000-4000-8000-0000000000b2'::uuid),
    ('10ad0000-0000-4000-8000-0000000000a4'::uuid, '10ad0000-0000-4000-8000-0000000000b2'::uuid),
    ('10ad0000-0000-4000-8000-0000000000a5'::uuid, '10ad0000-0000-4000-8000-0000000000b3'::uuid),
    ('10ad0000-0000-4000-8000-0000000000a6'::uuid, '10ad0000-0000-4000-8000-0000000000b3'::uuid)
  ) as a(user_id, store_id)
 where not exists (select 1 from public.staff_branch_assignments x
                    where x.tenant_id = '10ad0000-0000-4000-8000-000000000001'
                      and x.user_id = a.user_id and x.deleted_at is null);

insert into public.categories (id, tenant_id, name, sort_order)
select '10ad0000-0000-4000-8003-000000000001', '10ad0000-0000-4000-8000-000000000001', 'Carga general', 1
 where not exists (select 1 from public.categories where id = '10ad0000-0000-4000-8003-000000000001');

-- 30 productos con stock 0: el stock entra por sucursal en el paso 2.
insert into public.products (id, tenant_id, category_id, sku, name, price, cost, stock)
select ('10ad0000-0000-4000-8001-' || lpad(p.n::text, 12, '0'))::uuid,
       '10ad0000-0000-4000-8000-000000000001', '10ad0000-0000-4000-8003-000000000001',
       'LOAD-' || lpad(p.n::text, 3, '0'),
       'Carga ' || p.word || ' ' || lpad(p.n::text, 2, '0'),
       500 + p.n * 100, round((500 + p.n * 100) * 0.6), 0
  from (select n, (array['agua', 'alfajor', 'yerba', 'galletitas', 'gaseosa', 'fideos',
                         'arroz', 'aceite', 'cafe', 'azucar'])[1 + (n - 1) % 10] as word
          from generate_series(1, 30) as n) p
 where not exists (select 1 from public.products x
                    where x.id = ('10ad0000-0000-4000-8001-' || lpad(p.n::text, 12, '0'))::uuid);

commit;

-- -----------------------------------------------------------------------------
-- 2) Reparto de stock: 100.000 por producto y sucursal, una sola vez. Mismo
--    camino que un ajuste real (movimiento con sucursal → product_stock) y el
--    total consolidado en products.stock (la conciliación al commit cierra).
-- -----------------------------------------------------------------------------
begin;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

do $load$
begin
  if exists (select 1 from public.stock_movements
              where tenant_id = '10ad0000-0000-4000-8000-000000000001'
                and notes = 'seed-load: reparto inicial por sucursal') then
    return;
  end if;
  insert into public.stock_movements (tenant_id, product_id, store_id, delta, reason, notes)
  select '10ad0000-0000-4000-8000-000000000001', p.id, s.id, 100000, 'adjustment',
         'seed-load: reparto inicial por sucursal'
    from public.products p
   cross join public.stores s
   where p.tenant_id = '10ad0000-0000-4000-8000-000000000001'
     and s.tenant_id = '10ad0000-0000-4000-8000-000000000001';
  update public.products
     set stock = stock + 300000, updated_at = now()
   where tenant_id = '10ad0000-0000-4000-8000-000000000001';
end
$load$;

commit;

-- Resumen (lo imprime el script).
select 'seed_load ' || json_build_object(
  'tenant_id', '10ad0000-0000-4000-8000-000000000001',
  'members',   (select count(*) from public.tenant_users where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'stores',    (select count(*) from public.stores where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'registers', (select count(*) from public.cash_registers where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'products',  (select count(*) from public.products where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'stock_rows', (select count(*) from public.product_stock where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'sales',     (select count(*) from public.sales where tenant_id = '10ad0000-0000-4000-8000-000000000001')
)::text;
