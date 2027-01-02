-- =============================================================================
-- 20270220100000_prd27_recordatorios_ui  (PRD-27 · H40 / F12, ADR-338)
--
-- Pantalla de los recordatorios automáticos (motor: PRD-26, ADR-337,
-- 20270219120000_prd26_recordatorios). La UI reusa reminder_settings_save,
-- reminder_settings (SELECT por RLS) y reminder_log (SELECT por RLS, exige
-- customers.view). Este archivo suma sólo dos RPC:
--
--   A) reminder_settings_status() (STABLE, authenticated): lo que la pantalla
--      necesita y el negocio no puede leer por RLS, en una sola llamada:
--        · feature  = tenant_has_feature_for(negocio, 'recordatorios_auto')
--        · flag     = _reminders_flag_on(negocio) (flag reminders_engine; la
--                     función está revocada para authenticated)
--        · email_configured = la MISMA condición que reminders_tick
--                     (tenant_email_smtp con provider 'ninjasoft' o from_email);
--                     tenant_email_smtp no se lee por el Data API. Sólo un
--                     booleano: ningún dato del SMTP sale de acá.
--        · can_edit = is_tenant_manager() (lo mismo que exige el guardado)
--        · settings = la fila de reminder_settings o null
--        · defaults = _reminder_default_templates()
--        · brand    = nombre, color y logo con los que reminders_tick arma el
--                     email (misma consulta), para la vista previa
--      No escribe nada ni decide nada: el gating real sigue en
--      reminder_settings_save, reminders_tick y reminders_claim.
--   B) customer_set_reminders_opt_out(p_customer_id, p_opt_out) (authenticated,
--      customers.edit): el negocio marca o saca la baja de un cliente desde
--      la ficha. Auditada con action reminders_opt_out / reminders_opt_in y
--      source 'staff' (el link del email audita con source 'email_link').
--      No exige la feature de plan: respetar el pedido de baja de un cliente
--      no se cobra. Sin cambio (ya estaba igual) no audita.
--
-- No se redefine ninguna función existente. No hay tablas, columnas ni grants
-- de tabla nuevos. Sin locks de tabla (sólo CREATE FUNCTION).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Estado de la pantalla
-- -----------------------------------------------------------------------------
create or replace function reminder_settings_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_row    reminder_settings%rowtype;
  v_brand  jsonb;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;

  select * into v_row from reminder_settings where tenant_id = v_tenant;

  -- Misma marca que reminders_tick.
  select jsonb_build_object(
           'name', coalesce(nullif(btrim(b.trade_name), ''), nullif(btrim(b.legal_name), ''), t.name),
           'accent', b.accent,
           'logo_url', b.logo_url)
    into v_brand
    from tenants t left join tenant_branding b on b.tenant_id = t.id
   where t.id = v_tenant;

  return jsonb_build_object(
    'feature', coalesce(tenant_has_feature_for(v_tenant, 'recordatorios_auto'), false),
    'flag', coalesce(_reminders_flag_on(v_tenant), false),
    -- Misma condición que reminders_tick (20270219120000_prd26_recordatorios).
    'email_configured', exists (
      select 1 from tenant_email_smtp m
       where m.tenant_id = v_tenant
         and (m.provider = 'ninjasoft' or coalesce(m.from_email, '') <> '')),
    'can_edit', coalesce(is_tenant_manager(), false),
    'settings', case when v_row.tenant_id is null then null else to_jsonb(v_row) - 'tenant_id' end,
    'defaults', _reminder_default_templates(),
    'brand', coalesce(v_brand, '{}'::jsonb)
  );
end;
$$;
revoke all on function reminder_settings_status() from public, anon;
grant execute on function reminder_settings_status() to authenticated;

-- -----------------------------------------------------------------------------
-- B) Baja del cliente desde la ficha (auditada)
-- -----------------------------------------------------------------------------
create or replace function customer_set_reminders_opt_out(p_customer_id uuid, p_opt_out boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_prev   boolean;
  v_at     timestamptz;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  -- El permiso va antes que cualquier lectura (la matriz de roles lo prueba con IDs ficticios).
  if not coalesce(has_capability('customers.edit'), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_customer_id is null or p_opt_out is null then raise exception 'invalid_args'; end if;

  select c.reminders_opt_out into v_prev
    from customers c
   where c.id = p_customer_id and c.tenant_id = v_tenant and c.deleted_at is null
   for update;
  if not found then raise exception 'not_found'; end if;

  if v_prev is distinct from p_opt_out then
    update customers
       set reminders_opt_out = p_opt_out,
           reminders_opt_out_at = case when p_opt_out then now() else null end
     where id = p_customer_id and tenant_id = v_tenant
    returning reminders_opt_out_at into v_at;

    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
    values (v_tenant, auth.uid(), 'customers', p_customer_id,
            case when p_opt_out then 'reminders_opt_out' else 'reminders_opt_in' end,
            jsonb_build_object('reminders_opt_out', v_prev),
            jsonb_build_object('reminders_opt_out', p_opt_out, 'source', 'staff'));
  else
    select c.reminders_opt_out_at into v_at from customers c where c.id = p_customer_id;
  end if;

  return jsonb_build_object('customer_id', p_customer_id, 'reminders_opt_out', p_opt_out,
                            'reminders_opt_out_at', v_at, 'changed', v_prev is distinct from p_opt_out);
end;
$$;
revoke all on function customer_set_reminders_opt_out(uuid, boolean) from public, anon;
grant execute on function customer_set_reminders_opt_out(uuid, boolean) to authenticated;
