-- =============================================================================
-- LOG-03 · Envíopack (agregador): adaptador REST (ADR-320)
-- =============================================================================
-- El adaptador `_shared/shipping/enviopack.ts` deja de ser esqueleto y sigue
-- la documentación pública "API Docs" de Envíopack Argentina
-- (https://developers.enviopack.com.ar/, base https://api.enviopack.com; sin
-- número de versión publicado, consultada el 2027-01-01). No se validó
-- contra la API real (no hay credenciales): la logística SIGUE en status
-- 'skeleton' para todos y sólo opera para un negocio con el flag de piloto
-- prendido desde internal (Negocios → el negocio → Feature flags).
--
--   A) Flag `shipping_enviopack` en el catálogo feature_flags, default false
--      (estrategia per_tenant de docs/07). Lo lee shipping_pilot_flag_on
--      (LOG-01, genérica por 'shipping_' || provider): _shipping_feature_check
--      NO se redefine. No es feature de plan: la key de plan `enviopack`
--      (OPTIONAL, Business y Enterprise, ADR-103) se sigue exigiendo.
--   B) Capacidades de enviopack según la doc: etiqueta sólo PDF (no ZPL), el
--      tracking no admite consultas repetitivas (track=false: el cron de
--      seguimiento la saltea; se consulta a pedido), webhook pendiente de
--      LOG-04 (webhooks=false) y sin endpoint de retiro programado
--      (pickup=false).
--   C) shipping_effective_connections redefinida desde
--      20261110300200_envios_rpc con SÓLO el cambio marcado "LOG-03": una
--      logística 'skeleton' aparece (y cotiza en la pantalla Envíos) si el
--      negocio tiene su flag de piloto. Antes sólo listaba 'active', así que
--      el piloto de LOG-01 tampoco cotizaba desde la UI.
--
-- Rollback: recrear shipping_effective_connections desde 20261110300200,
-- borrar la fila `shipping_enviopack` del catálogo (cascadea los overrides)
-- y volver las capacidades de enviopack a las de 20261110300100.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Catálogo
-- -----------------------------------------------------------------------------
insert into feature_flags (key, description, default_enabled)
values ('shipping_enviopack', '[per_tenant] Piloto de Envíopack, agregador multi-correo (LOG-03). Apagada hasta validar con una cuenta real (LOG-H01).', false)
on conflict (key) do nothing;

-- -----------------------------------------------------------------------------
-- B) Capacidades documentadas de Envíopack
-- -----------------------------------------------------------------------------
update shipping_providers
   set capabilities = '{"quote":true,"label":true,"points":true,"track":false,"cancel":true,"webhooks":false,"pickup":false}'::jsonb,
       label_formats = array['pdf']
 where key = 'enviopack';

-- -----------------------------------------------------------------------------
-- C) Logísticas de la sucursal (definición de 20261110300200_envios_rpc + LOG-03)
-- -----------------------------------------------------------------------------
create or replace function shipping_effective_connections(p_store uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_out    jsonb;
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if member_role_in(v_tenant) is null then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_store is null or not user_can_access_store(p_store) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(x order by x ->> 'sort_key'), '[]'::jsonb) into v_out
    from (
      select jsonb_build_object(
               'provider_key', sp.key,
               'name', sp.name,
               'kind', sp.kind,
               'status', sp.status,
               'capabilities', sp.capabilities,
               'label_formats', to_jsonb(sp.label_formats),
               'connection_id', c.id,
               'scope', case when c.store_id is null then 'tenant' else 'store' end,
               'sandbox', c.sandbox,
               'connected', (sp.key = 'simulador' or cardinality(c.secret_keys) > 0),
               'in_plan', _shipping_feature_check(v_tenant, sp.key) is null,
               'sort_key', lpad(sp.sort::text, 5, '0')
             ) as x
        from shipping_providers sp
        join shipping_connections c on c.id = shipping_effective_connection(v_tenant, p_store, sp.key)
       -- LOG-03 >>> un esqueleto aparece sólo con el flag de piloto del negocio.
       where sp.is_active
         and (sp.status = 'active'
              or (sp.status = 'skeleton' and shipping_pilot_flag_on(v_tenant, sp.key)))
       -- <<< LOG-03
      union all
      -- El simulador siempre está disponible con `envios` (sin conexión).
      select jsonb_build_object(
               'provider_key', sp.key, 'name', sp.name, 'kind', sp.kind, 'status', sp.status,
               'capabilities', sp.capabilities, 'label_formats', to_jsonb(sp.label_formats),
               'connection_id', null, 'scope', 'tenant', 'sandbox', true, 'connected', true,
               'in_plan', _shipping_feature_check(v_tenant, sp.key) is null,
               'sort_key', lpad(sp.sort::text, 5, '0'))
        from shipping_providers sp
       where sp.key = 'simulador' and sp.is_active
         and shipping_effective_connection(v_tenant, p_store, 'simulador') is null
         and not exists (select 1 from shipping_connections c
                          where c.tenant_id = v_tenant and c.provider_key = 'simulador'
                            and c.deleted_at is null and not c.enabled
                            and (c.store_id is null or c.store_id = p_store))
    ) t;
  return v_out;
end;
$$;
revoke all on function shipping_effective_connections(uuid) from public, anon;
grant execute on function shipping_effective_connections(uuid) to authenticated;
