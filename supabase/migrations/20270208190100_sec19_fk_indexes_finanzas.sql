-- =============================================================================
-- SEC-19 · Índices para FKs sin índice — finanzas (contabilidad, tesorería, cheques, liquidaciones, plataforma, cobros, impuestos, ARCA, nubceo, MP…)
-- =============================================================================
-- Generada por scripts/security/fk-index-migration.mjs desde el advisor de
-- performance `unindexed_foreign_keys` de producción. NO EDITAR A MANO: regenerar.
-- Cambio puramente aditivo: un índice por FK cuyas columnas no son el prefijo
-- de ningún índice. Sin CONCURRENTLY (las tablas son chicas y la migración
-- corre en una transacción). No se borra ningún índice sin uso.
-- 84 índices.
-- =============================================================================

create index if not exists acc_cost_centers_store_id_fk_idx on public.acc_cost_centers (store_id);
create index if not exists acc_entries_reversal_of_fk_idx on public.acc_entries (reversal_of);
create index if not exists acc_entries_reversed_by_fk_idx on public.acc_entries (reversed_by);
create index if not exists acc_entries_store_id_fk_idx on public.acc_entries (store_id);
create index if not exists acc_entry_lines_account_id_fk_idx on public.acc_entry_lines (account_id);
create index if not exists acc_entry_lines_cost_center_id_fk_idx on public.acc_entry_lines (cost_center_id);
create index if not exists acc_mappings_account_id_fk_idx on public.acc_mappings (account_id);
create index if not exists acc_mappings_store_id_fk_idx on public.acc_mappings (store_id);
create index if not exists account_collection_items_assignee_fk_idx on public.account_collection_items (assignee);
create index if not exists account_collection_items_created_by_fk_idx on public.account_collection_items (created_by);
create index if not exists account_collection_items_customer_id_fk_idx on public.account_collection_items (customer_id);
create index if not exists arca_certificates_created_by_fk_idx on public.arca_certificates (created_by);
create index if not exists arca_settings_updated_by_fk_idx on public.arca_settings (updated_by);
create index if not exists arca_tickets_certificate_id_fk_idx on public.arca_tickets (certificate_id);
create index if not exists cheques_account_id_fk_idx on public.cheques (account_id);
create index if not exists cheques_delivered_to_supplier_id_fk_idx on public.cheques (delivered_to_supplier_id);
create index if not exists cheques_deposit_movement_id_fk_idx on public.cheques (deposit_movement_id);
create index if not exists cheques_received_from_customer_id_fk_idx on public.cheques (received_from_customer_id);
create index if not exists customer_account_allocations_created_by_fk_idx on public.customer_account_allocations (created_by);
create index if not exists customer_account_movements_transfer_account_id_fk_idx on public.customer_account_movements (transfer_account_id);
create index if not exists customer_account_movements_voided_by_fk_idx on public.customer_account_movements (voided_by);
create index if not exists email_addon_settings_updated_by_fk_idx on public.email_addon_settings (updated_by);
create index if not exists email_addon_tiers_created_by_fk_idx on public.email_addon_tiers (created_by);
create index if not exists mp_payment_intents_secret_store_id_fk_idx on public.mp_payment_intents (secret_store_id);
create index if not exists mp_webhook_events_tenant_id_fk_idx on public.mp_webhook_events (tenant_id);
create index if not exists nubceo_credentials_updated_by_fk_idx on public.nubceo_credentials (updated_by);
create index if not exists nubceo_ledger_entries_tenant_id_fk_idx on public.nubceo_ledger_entries (tenant_id);
create index if not exists nubceo_settings_updated_by_fk_idx on public.nubceo_settings (updated_by);
create index if not exists nubceo_sync_return_id_fk_idx on public.nubceo_sync (return_id);
create index if not exists nubceo_sync_sale_id_fk_idx on public.nubceo_sync (sale_id);
create index if not exists nubceo_sync_store_id_fk_idx on public.nubceo_sync (store_id);
create index if not exists payment_provider_snapshots_fetched_by_fk_idx on public.payment_provider_snapshots (fetched_by);
create index if not exists payment_terminals_provider_key_fk_idx on public.payment_terminals (provider_key);
create index if not exists payment_terminals_store_id_fk_idx on public.payment_terminals (store_id);
create index if not exists payment_voucher_edits_edited_by_fk_idx on public.payment_voucher_edits (edited_by);
create index if not exists payment_voucher_edits_payment_id_fk_idx on public.payment_voucher_edits (payment_id);
create index if not exists pending_charge_events_actor_user_id_fk_idx on public.pending_charge_events (actor_user_id);
create index if not exists pending_charges_acknowledged_by_fk_idx on public.pending_charges (acknowledged_by);
create index if not exists pending_charges_cancelled_by_fk_idx on public.pending_charges (cancelled_by);
create index if not exists pending_charges_created_by_fk_idx on public.pending_charges (created_by);
create index if not exists pending_charges_store_id_fk_idx on public.pending_charges (store_id);
create index if not exists platform_allocations_created_by_fk_idx on public.platform_allocations (created_by);
create index if not exists platform_allocations_released_by_fk_idx on public.platform_allocations (released_by);
create index if not exists platform_billing_caps_updated_by_fk_idx on public.platform_billing_caps (updated_by);
create index if not exists platform_billing_settings_default_dunning_ladder_id_fk_idx on public.platform_billing_settings (default_dunning_ladder_id);
create index if not exists platform_billing_settings_default_interest_policy_id_fk_idx on public.platform_billing_settings (default_interest_policy_id);
create index if not exists platform_billing_settings_updated_by_fk_idx on public.platform_billing_settings (updated_by);
create index if not exists platform_charges_created_by_fk_idx on public.platform_charges (created_by);
create index if not exists platform_charges_voided_by_fk_idx on public.platform_charges (voided_by);
create index if not exists platform_ledger_created_by_fk_idx on public.platform_ledger (created_by);
create index if not exists platform_payments_recorded_by_fk_idx on public.platform_payments (recorded_by);
create index if not exists platform_staff_permissions_revoked_by_fk_idx on public.platform_staff_permissions (revoked_by);
create index if not exists sale_tax_lines_jurisdiction_fk_idx on public.sale_tax_lines (jurisdiction);
create index if not exists sale_tax_lines_rate_code_fk_idx on public.sale_tax_lines (rate_code);
create index if not exists sale_tax_lines_regime_id_fk_idx on public.sale_tax_lines (regime_id);
create index if not exists settlement_imports_created_by_fk_idx on public.settlement_imports (created_by);
create index if not exists settlement_imports_scope_store_id_fk_idx on public.settlement_imports (scope_store_id);
create index if not exists settlement_lines_import_id_fk_idx on public.settlement_lines (import_id);
create index if not exists settlement_lines_intent_id_fk_idx on public.settlement_lines (intent_id);
create index if not exists settlement_lines_reviewed_by_fk_idx on public.settlement_lines (reviewed_by);
create index if not exists settlement_lines_sale_id_fk_idx on public.settlement_lines (sale_id);
create index if not exists settlement_lines_scope_store_id_fk_idx on public.settlement_lines (scope_store_id);
create index if not exists settlement_sync_state_scope_store_id_fk_idx on public.settlement_sync_state (scope_store_id);
create index if not exists supplier_credit_applications_supplier_id_fk_idx on public.supplier_credit_applications (supplier_id);
create index if not exists supplier_invoice_lines_account_id_fk_idx on public.supplier_invoice_lines (account_id);
create index if not exists supplier_invoice_lines_product_id_fk_idx on public.supplier_invoice_lines (product_id);
create index if not exists supplier_invoice_lines_receipt_item_id_fk_idx on public.supplier_invoice_lines (receipt_item_id);
create index if not exists supplier_invoice_lines_variant_id_fk_idx on public.supplier_invoice_lines (variant_id);
create index if not exists supplier_invoices_order_id_fk_idx on public.supplier_invoices (order_id);
create index if not exists supplier_payment_lines_cash_shift_id_fk_idx on public.supplier_payment_lines (cash_shift_id);
create index if not exists supplier_payment_lines_cheque_id_fk_idx on public.supplier_payment_lines (cheque_id);
create index if not exists supplier_payment_lines_treasury_account_id_fk_idx on public.supplier_payment_lines (treasury_account_id);
create index if not exists supplier_payment_lines_treasury_movement_id_fk_idx on public.supplier_payment_lines (treasury_movement_id);
create index if not exists tax_exemptions_jurisdiction_fk_idx on public.tax_exemptions (jurisdiction);
create index if not exists tax_regimes_jurisdiction_fk_idx on public.tax_regimes (jurisdiction);
create index if not exists tax_settings_default_rate_code_fk_idx on public.tax_settings (default_rate_code);
create index if not exists tax_settings_iibb_jurisdiction_fk_idx on public.tax_settings (iibb_jurisdiction);
create index if not exists tax_withholdings_jurisdiction_fk_idx on public.tax_withholdings (jurisdiction);
create index if not exists tax_withholdings_regime_id_fk_idx on public.tax_withholdings (regime_id);
create index if not exists tax_withholdings_supplier_id_fk_idx on public.tax_withholdings (supplier_id);
create index if not exists terminal_transactions_cash_register_id_fk_idx on public.terminal_transactions (cash_register_id);
create index if not exists terminal_transactions_store_id_fk_idx on public.terminal_transactions (store_id);
create index if not exists treasury_accounts_store_id_fk_idx on public.treasury_accounts (store_id);
create index if not exists treasury_movements_cheque_id_fk_idx on public.treasury_movements (cheque_id);
