-- =============================================================================
-- seed-perf.sql — volumen sintético para los EXPLAIN de las RPC calientes
-- (OPS-44, F4)
--
-- SÓLO PARA SUPABASE LOCAL / CI. Lo aplica scripts/explain-hot.mjs después de
-- supabase/seed-load.sql (reusa su negocio "Carga 3 sucursales", sus 3
-- sucursales, 6 cajas y 6 cajeros). El script se niega a correr si la base no
-- es 127.0.0.1 / localhost. Nunca contra prod.
--
-- Qué agrega (prefijo de UUID 10ad0000-0000-4000-800[4-6]-…):
--   * Catálogo Tiendita "perf" con 5 tiendas, 200.000 catalog_items y 400.000
--     catalog_offers (cada producto en 2 tiendas), comprado por el negocio.
--   * 20.000 artículos del negocio (products) para product_search.
--   * 100 días × 6 cajas = 600 turnos (el de hoy abierto), 100.000 ventas
--     (5 % anuladas), 300.000 pagos (3 por venta) y 100.000 movimientos de
--     caja (el pago en efectivo de cada venta).
--   * 200.000 renglones de venta (sale_items, 2 por venta: uno de los 200
--     artículos "frecuentes" y otro repartido en los 20k) para top_products
--     (OPS-64).
--
-- Carga masiva como postgres con los triggers de usuario apagados en las
-- tablas tocadas (numeración, auditoría, contabilidad, tesorería y guards no
-- aportan nada a un plan de lectura y harían la carga 100 veces más lenta);
-- se vuelven a prender al final de la misma transacción. Las FKs se validan.
-- Idempotente: si la venta 1.000.001 del negocio ya existe, no hace nada.
-- =============================================================================

\set ON_ERROR_STOP 1
set client_min_messages = warning;

begin;

do $perf$
declare
  t constant uuid := '10ad0000-0000-4000-8000-000000000001';
  cat constant uuid := '10ad0000-0000-4000-8004-000000000001';
begin
  if exists (select 1 from public.sales where tenant_id = t and number = 1000001) then
    raise notice 'seed-perf: ya aplicado';
    return;
  end if;

  alter table public.catalog_items disable trigger user;
  alter table public.catalog_offers disable trigger user;
  alter table public.catalog_stores disable trigger user;
  alter table public.catalogs disable trigger user;
  alter table public.catalog_store_map disable trigger user;
  alter table public.tenant_catalog_purchases disable trigger user;
  alter table public.products disable trigger user;
  alter table public.cash_shifts disable trigger user;
  alter table public.sales disable trigger user;
  alter table public.payments disable trigger user;
  alter table public.cash_movements disable trigger user;
  alter table public.sale_items disable trigger user;

  -- ---------------------------------------------------------------------------
  -- 1) Catálogo Tiendita: 5 tiendas, 200k productos maestros, 400k ofertas.
  -- ---------------------------------------------------------------------------
  insert into public.catalog_stores (key, name)
  select k, 'Tienda perf ' || k
    from unnest(array['PERF_A', 'PERF_B', 'PERF_C', 'PERF_D', 'PERF_E']) k
  on conflict (key) do nothing;

  insert into public.catalogs (id, key, name, dedupe_by_ean, is_active)
  values (cat, 'perf_ops44', 'Catálogo perf (OPS-44)', true, true)
  on conflict do nothing;

  insert into public.catalog_store_map (catalog_id, store_key)
  select cat, k from unnest(array['PERF_A', 'PERF_B', 'PERF_C', 'PERF_D', 'PERF_E']) k
  on conflict do nothing;

  insert into public.tenant_catalog_purchases (tenant_id, catalog_id, source)
  values (t, cat, 'granted')
  on conflict do nothing;

  -- Títulos tipo supermercado: producto + marca + presentación. "co" aparece
  -- en muchas palabras (coca, cola, chocolate, cacao, coco, …) a propósito.
  insert into public.catalog_items (ean, titulo, marca, categoria_path)
  select lpad((7790000000000 + n)::text, 13, '0'),
         (array['Gaseosa Coca Cola', 'Galletitas Chocolate', 'Yerba Mate', 'Fideos Tirabuzon',
                'Arroz Largo Fino', 'Aceite Girasol', 'Cafe Molido', 'Azucar Blanca',
                'Leche Entera', 'Agua Mineral', 'Alfajor Triple', 'Dulce de Leche',
                'Cacao en Polvo', 'Coco Rallado', 'Jabon en Polvo', 'Shampoo Suave',
                'Papel Higienico', 'Detergente Limon', 'Mermelada Durazno', 'Atun en Aceite'])[1 + n % 20]
         || ' ' ||
         (array['Marca Uno', 'La Serenisima', 'Arcor', 'Molinos', 'Ledesma', 'Taragui',
                'Natura', 'Bagley', 'Matarazzo', 'Gallo', 'Cabrales', 'Villavicencio',
                'Havanna', 'Nestle', 'Unilever', 'Sancor', 'Knorr', 'Cocinero',
                'Hellmanns', 'Terrabusi'])[1 + (n / 20) % 20]
         || ' ' || (array['250g', '500g', '1kg', '1,5L', '2,25L', '500ml', 'x6', 'x12'])[1 + (n / 400) % 8]
         || ' #' || n,
         'Marca ' || (n % 97),
         'Almacen > Perf ' || (n % 37)
    from generate_series(1, 200000) n;

  insert into public.catalog_offers (item_id, store_key, vendedor_key, ean_origen, precio, precio_lista, disponible, updated_at)
  select i.id, s.k, '', i.ean, 100 + (i.id % 5000), 120 + (i.id % 5000), (i.id % 10) <> 0,
         now() - ((i.id % 1000) || ' minutes')::interval
    from public.catalog_items i
   cross join lateral (values
     ((array['PERF_A', 'PERF_B', 'PERF_C', 'PERF_D', 'PERF_E'])[1 + i.id % 5]),
     ((array['PERF_A', 'PERF_B', 'PERF_C', 'PERF_D', 'PERF_E'])[1 + (i.id + 2) % 5])
   ) s(k)
   where i.ean like '779%' and i.titulo like '%#%';

  -- ---------------------------------------------------------------------------
  -- 2) 20k artículos del negocio para product_search.
  -- ---------------------------------------------------------------------------
  insert into public.products (id, tenant_id, category_id, sku, barcode, name, price, cost, stock)
  select ('10ad0000-0000-4000-8007-' || lpad(n::text, 12, '0'))::uuid, t,
         '10ad0000-0000-4000-8003-000000000001',
         'PERF-' || lpad(n::text, 5, '0'),
         lpad((7791000000000 + n)::text, 13, '0'),
         (array['Gaseosa Coca Cola', 'Galletitas Chocolate', 'Yerba Mate', 'Fideos Tirabuzon',
                'Arroz Largo Fino', 'Aceite Girasol', 'Cafe Molido', 'Azucar Blanca',
                'Leche Entera', 'Agua Mineral'])[1 + n % 10]
         || ' ' || (array['Arcor', 'Molinos', 'Ledesma', 'Taragui', 'Bagley'])[1 + (n / 10) % 5]
         || ' ' || n,
         100 + n % 5000, 60 + n % 3000, 0
    from generate_series(1, 20000) n;

  -- ---------------------------------------------------------------------------
  -- 3) 600 turnos (100 días × 6 cajas; el de hoy abierto).
  -- ---------------------------------------------------------------------------
  insert into public.cash_shifts (id, tenant_id, store_id, cash_register_id, opening_amount, status,
                                  opened_at, closed_at, opened_by, closed_by)
  select ('10ad0000-0000-4000-8005-' || lpad((d * 10 + r)::text, 12, '0'))::uuid, t,
         ('10ad0000-0000-4000-8000-0000000000b' || ((r + 1) / 2))::uuid,
         ('10ad0000-0000-4000-8000-0000000000c' || r)::uuid,
         10000,
         case when d = 0 then 'open' else 'closed' end,
         (current_date - d) + time '08:00',
         case when d = 0 then null else (current_date - d) + time '20:00' end,
         ('10ad0000-0000-4000-8000-0000000000a' || r)::uuid,
         case when d = 0 then null else ('10ad0000-0000-4000-8000-0000000000a' || r)::uuid end
    from generate_series(0, 99) d
   cross join generate_series(1, 6) r;

  -- ---------------------------------------------------------------------------
  -- 4) 100k ventas, 300k pagos y 100k movimientos de caja.
  --    Venta n → turno (n-1) % 600: día d = idx / 6, caja r = idx % 6 + 1.
  -- ---------------------------------------------------------------------------
  insert into public.sales (id, tenant_id, store_id, number, subtotal, total, status,
                            cash_shift_id, created_by, created_at)
  select ('10ad0000-0000-4000-8006-' || lpad(n::text, 12, '0'))::uuid, t,
         ('10ad0000-0000-4000-8000-0000000000b' || ((x.r + 1) / 2))::uuid,
         1000000 + n,
         300 + n % 9000, 300 + n % 9000,
         case when n % 20 = 0 then 'voided' else 'completed' end,
         ('10ad0000-0000-4000-8005-' || lpad((x.d * 10 + x.r)::text, 12, '0'))::uuid,
         ('10ad0000-0000-4000-8000-0000000000a' || x.r)::uuid,
         (current_date - x.d) + time '08:00' + ((n * 7919) % 43200) * interval '1 second'
    from generate_series(1, 100000) n
   cross join lateral (select ((n - 1) % 600) / 6 as d, ((n - 1) % 600) % 6 + 1 as r) x;

  -- OPS-63: los triggers están apagados; store_id va explícito (lo que pone
  -- payments_store_id_sync desde la venta).
  insert into public.payments (tenant_id, sale_id, store_id, method, amount, created_at)
  select t, s.id, s.store_id, m.method, round(s.total / 3, 2), s.created_at
    from public.sales s
   cross join lateral (values
     ('cash'),
     ((array['debit', 'credit', 'qr', 'transfer'])[1 + (s.number % 4)::int]),
     ((array['credit', 'debit', 'transfer', 'qr'])[1 + ((s.number / 4) % 4)::int])
   ) m(method)
   where s.tenant_id = t and s.number > 1000000;

  insert into public.cash_movements (tenant_id, cash_shift_id, type, amount, payment_method, created_by, created_at)
  select t, s.cash_shift_id, 'sale', round(s.total / 3, 2), 'cash', s.created_by, s.created_at
    from public.sales s
   where s.tenant_id = t and s.number > 1000000;

  -- OPS-64: 2 renglones por venta para top_products (venta rápida). El
  -- primero cae en los 200 artículos "frecuentes", el segundo en los 20k.
  insert into public.sale_items (tenant_id, sale_id, product_id, product_name, quantity,
                                 unit_price, subtotal, created_at)
  select t, s.id, ('10ad0000-0000-4000-8007-' || lpad(k.n::text, 12, '0'))::uuid,
         'Perf ' || k.n, 1 + (s.number % 3), 100, 100 * (1 + (s.number % 3)), s.created_at
    from public.sales s
   cross join lateral (values
     (1 + (s.number % 200)::int),
     (1 + ((s.number * 7919) % 20000)::int)
   ) k(n)
   where s.tenant_id = t and s.number > 1000000;

  alter table public.catalog_items enable trigger user;
  alter table public.catalog_offers enable trigger user;
  alter table public.catalog_stores enable trigger user;
  alter table public.catalogs enable trigger user;
  alter table public.catalog_store_map enable trigger user;
  alter table public.tenant_catalog_purchases enable trigger user;
  alter table public.products enable trigger user;
  alter table public.cash_shifts enable trigger user;
  alter table public.sales enable trigger user;
  alter table public.payments enable trigger user;
  alter table public.cash_movements enable trigger user;
  alter table public.sale_items enable trigger user;
end
$perf$;

commit;

analyze public.catalog_items;
analyze public.catalog_offers;
analyze public.catalog_stores;
analyze public.catalog_store_map;
analyze public.products;
analyze public.cash_shifts;
analyze public.sales;
analyze public.payments;
analyze public.cash_movements;
analyze public.sale_items;

select 'seed_perf ' || json_build_object(
  'catalog_items',  (select count(*) from public.catalog_items),
  'catalog_offers', (select count(*) from public.catalog_offers),
  'products',       (select count(*) from public.products where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'cash_shifts',    (select count(*) from public.cash_shifts where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'sales',          (select count(*) from public.sales where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'payments',       (select count(*) from public.payments where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'cash_movements', (select count(*) from public.cash_movements where tenant_id = '10ad0000-0000-4000-8000-000000000001'),
  'sale_items',     (select count(*) from public.sale_items where tenant_id = '10ad0000-0000-4000-8000-000000000001')
)::text;
