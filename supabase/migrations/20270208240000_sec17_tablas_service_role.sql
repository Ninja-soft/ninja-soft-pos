-- =============================================================================
-- SEC-17 · Tablas con RLS activa y sin policies, a propósito: sólo service_role.
--
-- El advisor de Supabase (rls_enabled_no_policy) marca estas 54 tablas. Es la
-- decisión correcta: guardan secretos, tokens, rate limits, caches, auditoría u
-- operación interna, y sólo las tocan Edge Functions, crons y RPC SECURITY
-- DEFINER. No se agregan policies "deny all" para callar el advisor.
--
-- Esta migración sólo deja la marca en el comentario de cada tabla. Si ya tenía
-- un comentario, se le agrega la marca al final (no se pisa). Idempotente.
--
-- Grants: ninguna tiene grants para anon ni authenticated en una base nueva
-- (SEC-07, 20270120100000_explicit_data_api_grants y las revokes de cada
-- migración de alta; grants.expected.json, paridad estricta en el job rls) ni
-- en producción (verificado 2026-12-30). No hace falta revoke.
--
-- Lista: supabase/security/service-role-tables.json. Controles:
-- tests/unit/sec17ServiceRoleTables.test.ts (quality) y
-- tests/integration/sec17-service-role-tables.test.ts (rls, catálogo local).
-- =============================================================================

do $$
declare
  marker constant text := 'service_role only (RLS sin policy a propósito, SEC-17)';
  t text;
  rel regclass;
  cur text;
begin
  foreach t in array array[
    'account_override_tokens', 'account_supervisor_pins', 'api_access_tokens', 'api_idempotency_keys',
    'api_rate_windows', 'arca_certificates', 'arca_padron_cache', 'arca_padron_config',
    'arca_platform', 'arca_platform_tickets', 'arca_tickets', 'audit_anchors',
    'audit_chain_heads', 'audit_log_tombstones', 'card_payment_attempts', 'catalog_order_attempts',
    'channel_tokens', 'delivery_channel_secrets', 'delivery_channel_sim_orders', 'email_addon_settings',
    'email_addon_tiers', 'email_addon_usage', 'email_providers', 'geo_providers',
    'geo_usage', 'geocode_cache', 'ml_oauth_states', 'ml_rate_buckets',
    'ml_tokens', 'mp_oauth_states', 'mp_token_broker_keys', 'mp_webhook_events',
    'nubceo_credentials', 'ops_alert_settings', 'ops_collector_state', 'ops_incident_alerts',
    'ops_job_runs', 'payment_secrets', 'platform_mrr_daily', 'platform_mrr_snapshots',
    'platform_secrets', 'public_rate_windows', 'quote_public_links', 'school_courses',
    'shipping_secrets', 'supervisor_auth_tokens', 'supervisor_notify_prefs', 'supervisor_one_time_pins',
    'supervisor_pin_guard', 'supervisor_pin_methods', 'supervisor_pin_notices', 'system_email_smtp',
    'tenant_backups', 'tenant_email_smtp'
  ] loop
    rel := to_regclass(format('public.%I', t));
    if rel is null then
      raise exception 'SEC-17: no existe la tabla public.%', t;
    end if;
    cur := obj_description(rel, 'pg_class');
    if cur is null or btrim(cur) = '' then
      execute format('comment on table public.%I is %L', t, marker);
    elsif position('SEC-17' in cur) = 0 then
      execute format('comment on table public.%I is %L', t, cur || E'\n\n' || marker);
    end if;
  end loop;
end
$$;
