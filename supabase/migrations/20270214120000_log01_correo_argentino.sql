-- =============================================================================
-- LOG-01 · Correo Argentino (MiCorreo): cotizar e importar envío (ADR-310)
-- =============================================================================
-- El adaptador `_shared/shipping/correoArgentino.ts` deja de ser esqueleto y
-- sigue el manual público de la API MiCorreo
-- (https://www.correoargentino.com.ar/MiCorreo/public/img/pag/apiMiCorreo.pdf).
-- No se validó contra la API real (no hay credenciales): la logística SIGUE en
-- status 'skeleton' para todos y sólo opera para un negocio con el flag de
-- piloto prendido desde internal (Negocios → el negocio → Feature flags).
--
--   A) Flag `shipping_correo_argentino` en el catálogo feature_flags, default
--      false (estrategia per_tenant de docs/07). No es una feature de plan:
--      la key de plan `correo_argentino` (OPTIONAL, ADR-103) se sigue exigiendo.
--   B) shipping_pilot_flag_on(p_tenant, p_provider): override del negocio en
--      tenant_feature_flags → default del catálogo → false, para el flag
--      'shipping_' || p_provider (mismo orden que arca_fce_flag_on).
--      SECURITY DEFINER + search_path; sólo service_role / otras DEFINER.
--   C) _shipping_feature_check redefinida desde 20261110300200_envios_rpc con
--      SÓLO el cambio marcado "LOG-01": una logística 'skeleton' se acepta si
--      p_allow_skeleton o si el negocio tiene el flag de piloto. La Edge
--      `shipping` además no llama al carrier en test_connection sin el flag.
--   D) Capacidades de correo_argentino según el manual: sin etiqueta (se paga
--      e imprime en la web de MiCorreo), sin seguimiento ni cancelación por
--      API → track=false (el cron de seguimiento la saltea) y sin formatos de
--      etiqueta.
--
-- Rollback: recrear _shipping_feature_check desde 20261110300200, borrar
-- shipping_pilot_flag_on y la fila del catálogo (cascadea los overrides) y
-- volver las capacidades a las de 20261110300100.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Catálogo
-- -----------------------------------------------------------------------------
insert into feature_flags (key, description, default_enabled)
values ('shipping_correo_argentino', '[per_tenant] Piloto de Correo Argentino MiCorreo (LOG-01). Apagada hasta validar con una cuenta real (LOG-H01).', false)
on conflict (key) do nothing;

-- -----------------------------------------------------------------------------
-- B) Flag de piloto por logística
-- -----------------------------------------------------------------------------
create or replace function shipping_pilot_flag_on(p_tenant uuid, p_provider text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select tff.enabled from tenant_feature_flags tff
       join feature_flags ff on ff.id = tff.feature_flag_id
      where tff.tenant_id = p_tenant and ff.key = 'shipping_' || p_provider
      limit 1),
    (select ff.default_enabled from feature_flags ff where ff.key = 'shipping_' || p_provider),
    false);
$$;
revoke all on function shipping_pilot_flag_on(uuid, text) from public, anon, authenticated;
grant execute on function shipping_pilot_flag_on(uuid, text) to service_role;

-- -----------------------------------------------------------------------------
-- C) Gating (definición de 20261110300200_envios_rpc + LOG-01)
-- -----------------------------------------------------------------------------
create or replace function _shipping_feature_check(p_tenant uuid, p_provider text, p_allow_skeleton boolean default false)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_key    text;
begin
  if not tenant_has_feature_for(p_tenant, 'envios') then
    return 'feature_not_in_plan: envios';
  end if;
  if p_provider is null then return null; end if;
  select sp.status into v_status from shipping_providers sp where sp.key = p_provider and sp.is_active;
  if v_status is null or v_status = 'planned' then return 'invalid_provider'; end if;
  -- LOG-01 >>> un esqueleto opera sólo con el flag de piloto del negocio.
  if v_status = 'skeleton' and not p_allow_skeleton
     and not shipping_pilot_flag_on(p_tenant, p_provider) then
    return 'provider_not_available';
  end if;
  -- <<< LOG-01
  v_key := shipping_provider_plan_key(p_provider);
  if v_key is not null and not tenant_has_feature_for(p_tenant, v_key) then
    return 'feature_not_in_plan: ' || v_key;
  end if;
  return null;
end;
$$;
revoke all on function _shipping_feature_check(uuid, text, boolean) from public, anon, authenticated;
grant execute on function _shipping_feature_check(uuid, text, boolean) to service_role;

-- -----------------------------------------------------------------------------
-- D) Capacidades documentadas de MiCorreo
-- -----------------------------------------------------------------------------
update shipping_providers
   set capabilities = '{"quote":true,"label":false,"points":true,"track":false,"cancel":false,"webhooks":false,"pickup":false}'::jsonb,
       label_formats = '{}'
 where key = 'correo_argentino';
