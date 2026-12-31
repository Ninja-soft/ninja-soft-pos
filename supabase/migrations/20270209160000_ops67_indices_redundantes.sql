-- =============================================================================
-- 20270209160000_ops67_indices_redundantes  (OPS-67 · ADR-281)
--
-- OPS-44 (docs/perf/explain-rpc-calientes-2026-12-30.md §2 y §3.6) encontró
-- índices btree redundantes en prod. Recalculado en OPS-67 con una consulta
-- de catálogo de sólo lectura (pg_index): un índice A es redundante si otro
-- índice B válido de la misma tabla tiene las columnas de A como prefijo
-- inicial, con la misma opclass, collation, orden y el mismo predicado.
-- Nunca se borra un índice único, PK o que respalde un constraint; A no tiene
-- expresiones ni INCLUDE. Ningún B de la lista es a su vez redundante.
--
-- Son 25, todos de 16 kB o menos (≈ 350 kB en total) y todos creados por
-- migraciones (se borran por nombre). Cada FK que cubría A la sigue cubriendo
-- B (mismas columnas iniciales): el control SEC-19 (sec19-fk-indexes.test.ts)
-- y perf_fk_without_index siguen en 0. Ninguno es único, así que ningún
-- ON CONFLICT lo infiere. Lista y cobertura: tests/unit/ops67IndicesRedundantes.test.ts.
--
-- Tablas chicas: DROP INDEX toma ACCESS EXCLUSIVE un instante. lock_timeout
-- corto para fallar en vez de quedar en cola detrás de una lectura larga
-- (tenants, tenant_users y subscriptions se leen en cada request): si falla,
-- reintentar.
-- =============================================================================

set lock_timeout = '5s';

-- (tabla) índice redundante                      → lo cubre
-- brands (tenant_id) where deleted_at is null    → brands_tenant_name_idx (unique, mismo predicado)
drop index if exists public.brands_tenant_idx;
-- channel_product_links (account_id) parcial     → channel_product_links_external_uq
drop index if exists public.channel_product_links_account_idx;
-- coupon_redemptions (coupon_id)                 → coupon_redemptions_customer_idx (coupon_id, customer_id)
drop index if exists public.coupon_redemptions_coupon_idx;
-- customer_account_movements (tenant_id, customer_id) → cam_customer_created_idx (+ created_at)
drop index if exists public.cust_account_idx;
-- delivery_orders (tenant_id) parcial            → delivery_orders_status_idx (tenant_id, status)
drop index if exists public.delivery_orders_tenant_idx;
-- dining_reservations (tenant_id) parcial        → dining_reservations_status_idx / _when_idx
drop index if exists public.dining_reservations_tenant_idx;
-- dunning_events (tenant_id)                     → unique (tenant_id, kind, period_key)
drop index if exists public.idx_dunning_events_tenant;
-- nubceo_sync (tenant_id, venta_id)              → unique (tenant_id, venta_id): duplicado
drop index if exists public.nubceo_sync_venta_idx;
-- payment_plans (tenant_id, provider_key)        → payment_plans_scope_code_uk
drop index if exists public.payment_plans_provider_idx;
-- price_list_items (price_list_id)               → uq_price_list_items_combo
drop index if exists public.idx_price_list_items_list;
-- product_kit_components (kit_product_id)        → unique (kit_product_id, component_product_id)
drop index if exists public.pkc_kit_idx;
-- product_serials (tenant_id)                    → product_serials_lookup_idx (tenant_id, upper(btrim(serial)))
drop index if exists public.psl_tenant_idx;
-- product_stock (store_id)                       → unique (store_id, product_id, variant_id)
drop index if exists public.product_stock_store_idx;
-- stock_reservation_items (reservation_id)       → stock_reservation_items_line_key
drop index if exists public.stock_reservation_items_reservation_idx;
-- stock_transfer_items (transfer_id)             → stock_transfer_items_line_key
drop index if exists public.stock_transfer_items_transfer_idx;
-- store_credit_movements (tenant_id, customer_id) → store_credit_movements_customer_created_idx
drop index if exists public.store_credit_customer_idx;
-- subscription_addons (tenant_id)                → unique (tenant_id, addon_key)
drop index if exists public.idx_subscription_addons_tenant;
-- subscriptions (tenant_id)                      → unique (tenant_id): duplicado
drop index if exists public.subscriptions_tenant_idx;
-- suppliers (tenant_id) parcial                  → suppliers_tenant_lower_name_idx
drop index if exists public.suppliers_tenant_idx;
-- tenant_catalog_purchases (tenant_id)           → unique (tenant_id, catalog_id)
drop index if exists public.tenant_catalog_purchases_tenant_idx;
-- tenant_feature_flags (tenant_id)               → unique (tenant_id, feature_flag_id)
drop index if exists public.tenant_feature_flags_tenant_idx;
-- tenant_payment_methods (tenant_id)             → unique (tenant_id, provider_key)
drop index if exists public.tenant_payment_methods_tenant_idx;
-- tenant_users (tenant_id)                       → unique (tenant_id, user_id)
drop index if exists public.tenant_users_tenant_idx;
-- tenants (slug)                                 → unique (slug): duplicado
drop index if exists public.tenants_slug_idx;
-- warehouse_move_items (move_id)                 → warehouse_move_items_line_key
drop index if exists public.warehouse_move_items_move_idx;

reset lock_timeout;
