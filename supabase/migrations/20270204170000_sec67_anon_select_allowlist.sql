-- =============================================================================
-- SEC-67 · anon sólo lee por el Data API las tablas de la allowlist (ADR-238)
-- =============================================================================
-- SEC-07 (20270120100000_explicit_data_api_grants.sql) le dejó a anon el
-- SELECT que tenía en 245 tablas/vistas de public ("RLS decide las filas").
-- RLS le devuelve 0 filas en todas salvo plans y features, pero el grant es
-- superficie: un error en una policy (o un helper que deje pasar a anon) =
-- fuga por /rest/v1. Desde acá anon sólo tiene SELECT en las tablas de
-- supabase/security/anon-public-tables.json (plans, features: alta sin sesión).
--
-- Verificado antes de revocar (prod, sólo lectura, 2026-12-27):
--   - Ninguna policy SELECT/ALL de public que aplique a anon devuelve filas
--     sin sesión salvo plans/features y los 4 catálogos que ya cierra SEC-49c.
--   - Las policies de plans y features no consultan otras tablas
--     (plans_select usa internal_scope() -> is_internal() y current_tenant_id(); is_internal()
--     sale en false sin claim antes de leer system_settings).
--   - Las páginas públicas (/c, /p, /pagar, /presupuesto, /developers, alta y
--     login) leen sólo por RPC SECURITY DEFINER (public_catalog,
--     public_product_sheet, public_catalog_order_status, quote_public_get,
--     ai_public_config) o plans/features; las Edges con anon key reenvían el
--     JWT del usuario (authenticated). Sin policies de storage para anon ni
--     Realtime anónimo.
--   - Default privileges de postgres no dan nada a anon: las tablas nuevas
--     nacen cerradas.
--
-- authenticated y service_role no cambian. Reversible con un grant select.
-- tests/unit/anonAllowlist.test.ts y la paridad estricta del job rls
-- (grants.expected.json) fallan si anon vuelve a tener SELECT fuera de la
-- allowlist.
-- =============================================================================

revoke select on table public.acc_accounts from anon;
revoke select on table public.acc_cost_centers from anon;
revoke select on table public.acc_entries from anon;
revoke select on table public.acc_entry_lines from anon;
revoke select on table public.acc_issues from anon;
revoke select on table public.acc_journal_lines from anon;
revoke select on table public.acc_mappings from anon;
revoke select on table public.acc_periods from anon;
revoke select on table public.acc_settings from anon;
revoke select on table public.account_collection_items from anon;
revoke select on table public.agenda_demo_rows from anon;
revoke select on table public.agenda_resources from anon;
revoke select on table public.agenda_waitlist from anon;
revoke select on table public.ai_usage from anon;
revoke select on table public.appointment_deposits from anon;
revoke select on table public.appointments from anon;
revoke select on table public.arca_caea from anon;
revoke select on table public.arca_caea_series from anon;
revoke select on table public.arca_settings from anon;
revoke select on table public.audit_logs from anon;
revoke select on table public.bank_statement_imports from anon;
revoke select on table public.bank_statement_lines from anon;
revoke select on table public.brands from anon;
revoke select on table public.business_profiles from anon;
revoke select on table public.cash_drawer_events from anon;
revoke select on table public.cash_movements from anon;
revoke select on table public.cash_registers from anon;
revoke select on table public.cash_shifts from anon;
revoke select on table public.cash_z_closures from anon;
revoke select on table public.cashier_profiles from anon;
revoke select on table public.catalog_payment_intents from anon;
revoke select on table public.catalog_products from anon;
revoke select on table public.catalog_store_map from anon;
revoke select on table public.catalog_stores from anon;
revoke select on table public.catalogs from anon;
revoke select on table public.categories from anon;
revoke select on table public.cheques from anon;
revoke select on table public.commercial_change_requests from anon;
revoke select on table public.commercial_governance from anon;
revoke select on table public.config_overrides from anon;
revoke select on table public.coupon_redemptions from anon;
revoke select on table public.coupons from anon;
revoke select on table public.customer_account_allocations from anon;
revoke select on table public.customer_account_movements from anon;
revoke select on table public.customer_groups from anon;
revoke select on table public.customer_notes from anon;
revoke select on table public.customer_pack_credits from anon;
revoke select on table public.customers from anon;
revoke select on table public.cycle_count_lines from anon;
revoke select on table public.cycle_count_policy from anon;
revoke select on table public.cycle_counts from anon;
revoke select on table public.delivery_channel_connections from anon;
revoke select on table public.delivery_channel_events from anon;
revoke select on table public.delivery_channel_external_items from anon;
revoke select on table public.delivery_channel_orders from anon;
revoke select on table public.delivery_channel_outbox from anon;
revoke select on table public.delivery_channel_product_map from anon;
revoke select on table public.delivery_channel_settlements from anon;
revoke select on table public.delivery_order_items from anon;
revoke select on table public.delivery_order_voids from anon;
revoke select on table public.delivery_orders from anon;
revoke select on table public.delivery_zones from anon;
revoke select on table public.dining_areas from anon;
revoke select on table public.dining_reservations from anon;
revoke select on table public.dining_tables from anon;
revoke select on table public.dining_waitlist from anon;
revoke select on table public.dining_waitlist_notices from anon;
revoke select on table public.dunning_events from anon;
revoke select on table public.email_templates from anon;
revoke select on table public.fiscal_document_events from anon;
revoke select on table public.fiscal_documents from anon;
revoke select on table public.fx_rates from anon;
revoke select on table public.goods_receipt_items from anon;
revoke select on table public.goods_receipts from anon;
revoke select on table public.help_article_feedback from anon;
revoke select on table public.iibb_activity_templates from anon;
revoke select on table public.impersonation_sessions from anon;
revoke select on table public.label_templates from anon;
revoke select on table public.lot_allocations from anon;
revoke select on table public.margin_alert_settings from anon;
revoke select on table public.menu_windows from anon;
revoke select on table public.menus from anon;
revoke select on table public.mp_payment_intents from anon;
revoke select on table public.mp_refunds from anon;
revoke select on table public.notification_reads from anon;
revoke select on table public.notifications from anon;
revoke select on table public.nubceo_account_map from anon;
revoke select on table public.nubceo_ledger_entries from anon;
revoke select on table public.nubceo_ledger_headers from anon;
revoke select on table public.nubceo_runs from anon;
revoke select on table public.nubceo_settings from anon;
revoke select on table public.nubceo_sync from anon;
revoke select on table public.offline_sales from anon;
revoke select on table public.onboarding_assignments from anon;
revoke select on table public.onboarding_nudge_events from anon;
revoke select on table public.onboarding_nudge_settings from anon;
revoke select on table public.onboarding_nudges from anon;
revoke select on table public.onboarding_tour_events from anon;
revoke select on table public.onboarding_tour_versions from anon;
revoke select on table public.onboarding_tours from anon;
revoke select on table public.payment_disputes from anon;
revoke select on table public.payment_fee_rules from anon;
revoke select on table public.payment_plans from anon;
revoke select on table public.payment_provider_snapshots from anon;
revoke select on table public.payment_terminals from anon;
revoke select on table public.payment_terms from anon;
revoke select on table public.payment_voucher_edits from anon;
revoke select on table public.payments from anon;
revoke select on table public.pending_charge_events from anon;
revoke select on table public.pending_charges from anon;
revoke select on table public.permission_capabilities from anon;
revoke select on table public.permission_role_capabilities from anon;
revoke select on table public.permission_roles from anon;
revoke select on table public.permission_user_overrides from anon;
revoke select on table public.platform_settings from anon;
revoke select on table public.pos_settings from anon;
revoke select on table public.price_bulk_batches from anon;
revoke select on table public.price_bulk_lines from anon;
revoke select on table public.price_index_values from anon;
revoke select on table public.price_label_queue from anon;
revoke select on table public.price_list_assignments from anon;
revoke select on table public.price_list_breaks from anon;
revoke select on table public.price_list_items from anon;
revoke select on table public.price_lists from anon;
revoke select on table public.price_schedules from anon;
revoke select on table public.price_settings from anon;
revoke select on table public.printers from anon;
revoke select on table public.product_barcodes from anon;
revoke select on table public.product_cost_history from anon;
revoke select on table public.product_images from anon;
revoke select on table public.product_kit_components from anon;
revoke select on table public.product_lots from anon;
revoke select on table public.product_menus from anon;
revoke select on table public.product_modifier_groups from anon;
revoke select on table public.product_modifier_options from anon;
revoke select on table public.product_packages from anon;
revoke select on table public.product_price_history from anon;
revoke select on table public.product_recipes from anon;
revoke select on table public.product_sale_units from anon;
revoke select on table public.product_serials from anon;
revoke select on table public.product_stock from anon;
revoke select on table public.product_variants from anon;
revoke select on table public.products from anon;
revoke select on table public.professionals from anon;
revoke select on table public.promotions from anon;
revoke select on table public.purchase_events from anon;
revoke select on table public.purchase_order_items from anon;
revoke select on table public.purchase_orders from anon;
revoke select on table public.purchase_return_items from anon;
revoke select on table public.purchase_returns from anon;
revoke select on table public.purchase_settings from anon;
revoke select on table public.register_hardware from anon;
revoke select on table public.register_heartbeats from anon;
revoke select on table public.return_reasons from anon;
revoke select on table public.risk_flags from anon;
revoke select on table public.risk_settings from anon;
revoke select on table public.sale_items from anon;
revoke select on table public.sale_promotions from anon;
revoke select on table public.sale_return_items from anon;
revoke select on table public.sale_returns from anon;
revoke select on table public.sale_tax_lines from anon;
revoke select on table public.sales from anon;
revoke select on table public.school_progress from anon;
revoke select on table public.security_settings from anon;
revoke select on table public.serial_warranty_claims from anon;
revoke select on table public.service_clarifications from anon;
revoke select on table public.service_packs from anon;
revoke select on table public.settlement_imports from anon;
revoke select on table public.settlement_lines from anon;
revoke select on table public.settlement_sync_state from anon;
revoke select on table public.shipment_events from anon;
revoke select on table public.shipments from anon;
revoke select on table public.shipping_connections from anon;
revoke select on table public.shipping_jobs from anon;
revoke select on table public.staff_branch_assignments from anon;
revoke select on table public.staff_status_events from anon;
revoke select on table public.stock_adjustment_policy from anon;
revoke select on table public.stock_adjustments from anon;
revoke select on table public.stock_movements from anon;
revoke select on table public.stock_reservation_items from anon;
revoke select on table public.stock_reservations from anon;
revoke select on table public.stock_transfer_events from anon;
revoke select on table public.stock_transfer_items from anon;
revoke select on table public.stock_transfer_settings from anon;
revoke select on table public.stock_transfers from anon;
revoke select on table public.store_credit_movements from anon;
revoke select on table public.store_credit_vouchers from anon;
revoke select on table public.store_groups from anon;
revoke select on table public.store_templates from anon;
revoke select on table public.stores from anon;
revoke select on table public.subscription_addons from anon;
revoke select on table public.subscriptions from anon;
revoke select on table public.supplier_invoices from anon;
revoke select on table public.supplier_payment_allocations from anon;
revoke select on table public.supplier_payment_lines from anon;
revoke select on table public.supplier_payments from anon;
revoke select on table public.supplier_price_list_imports from anon;
revoke select on table public.supplier_products from anon;
revoke select on table public.suppliers from anon;
revoke select on table public.system_email_config from anon;
revoke select on table public.system_email_templates from anon;
revoke select on table public.system_emails from anon;
revoke select on table public.system_settings from anon;
revoke select on table public.table_order_items from anon;
revoke select on table public.table_order_voids from anon;
revoke select on table public.table_orders from anon;
revoke select on table public.tax_exemptions from anon;
revoke select on table public.tax_iva_rates from anon;
revoke select on table public.tax_jurisdictions from anon;
revoke select on table public.tax_padron_entries from anon;
revoke select on table public.tax_padron_imports from anon;
revoke select on table public.tax_parameters from anon;
revoke select on table public.tax_regimes from anon;
revoke select on table public.tax_ret_concepts from anon;
revoke select on table public.tax_ret_scales from anon;
revoke select on table public.tax_settings from anon;
revoke select on table public.tenant_branding from anon;
revoke select on table public.tenant_business_profiles from anon;
revoke select on table public.tenant_catalog_purchases from anon;
revoke select on table public.tenant_discounts from anon;
revoke select on table public.tenant_feature_flags from anon;
revoke select on table public.tenant_notes from anon;
revoke select on table public.tenant_payment_methods from anon;
revoke select on table public.tenant_users from anon;
revoke select on table public.tenants from anon;
revoke select on table public.terminal_transactions from anon;
revoke select on table public.ticket_templates from anon;
revoke select on table public.transfer_accounts from anon;
revoke select on table public.transfer_watches from anon;
revoke select on table public.treasury_account_transfer_accounts from anon;
revoke select on table public.treasury_accounts from anon;
revoke select on table public.treasury_movements from anon;
revoke select on table public.users from anon;
revoke select on table public.warehouse_move_items from anon;
revoke select on table public.warehouse_moves from anon;
revoke select on table public.warehouse_stock from anon;
revoke select on table public.warehouses from anon;
revoke select on table public.warranty_plans from anon;
revoke select on table public.webhook_events from anon;
