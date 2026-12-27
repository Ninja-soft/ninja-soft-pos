-- =============================================================================
-- SEC-49c · Catálogos que anon leía sin necesitarlos y gen_voucher_code (ADR-211)
-- =============================================================================
-- El barrido de superficie (SEC-49 · ADR-209) marcó como medium seis catálogos
-- que anon lee por el Data API y gen_voucher_code() ejecutable por anon.
--
-- Públicos por diseño (quedan, ver supabase/security/anon-public-tables.json):
--   plans     → alta y panel de login/alta sin sesión (modules/saas/signupPlans.ts).
--   features  → comparación de planes del paso Plan del alta (PlanCards).
--
-- Sin lector anon (sólo staff interno, panel del dueño autenticado o funciones
-- SECURITY DEFINER, que leen como owner): se revoca el SELECT de anon. Ninguna
-- policy de otra tabla los consulta, así que anon no pasa a recibir errores en
-- otras lecturas. authenticated no cambia.
--   feature_flags      → rollout interno (panel interno; tenant_has_feature* y
--                         ai_available son DEFINER).
--   payment_providers  → medios de pago del panel y del POS (autenticados).
--   plan_addons        → precios de addons (panel interno; el alta usa
--                         ai_public_config()).
--   shipping_providers → envíos del panel (autenticado).
--
-- gen_voucher_code(): INVOKER VOLATILE. Sólo la llaman return_sale_v2 y
-- mp_refund_fallback, SECURITY DEFINER (corren como owner): ni anon ni
-- authenticated necesitan EXECUTE. service_role conserva su grant.
-- =============================================================================

revoke select on table public.feature_flags from anon;
revoke select on table public.payment_providers from anon;
revoke select on table public.plan_addons from anon;
revoke select on table public.shipping_providers from anon;

revoke execute on function public.gen_voucher_code() from public, anon, authenticated;
