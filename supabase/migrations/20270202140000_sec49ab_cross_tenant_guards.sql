-- =============================================================================
-- SEC-49a / SEC-49b · Guards cross-tenant que marcó el barrido (ADR-210)
-- =============================================================================
-- El barrido de superficie (ADR-209, fase 3: ownerA con IDs del negocio B)
-- marcó seis RPC que responden a un dueño de A con IDs de B:
--
--   SEC-49a  supervisor_unlock / supervisor_methods_reset /
--            supervisor_clear_pin / account_clear_supervisor_pin devolvían
--            { ok: true } con un usuario de otro negocio. Las escrituras ya
--            filtraban por el negocio del JWT (B queda intacto), pero unlock y
--            methods_reset dejaban un audit_logs sobre un user_id ajeno. Ahora,
--            si el usuario no es miembro del negocio (cualquier estado de
--            tenant_users), 'forbidden' (42501) antes de escribir nada.
--
--   SEC-49b  user_store_role(local de B) devolvía 'owner' y
--            owner_dashboard_stats(local de B) devolvía datos. No es fuga: los
--            dos sólo leen filas del negocio del JWT (el rol propio y ventas,
--            cajas y personal de A filtrados por las sucursales permitidas de
--            A), pero la respuesta engaña. Ahora:
--              * user_store_role(p) devuelve null si p no es un local del
--                negocio (p null sigue igual). Los llamadores usan
--                coalesce(user_store_role(..), v_role) o le pasan locales de
--                filas del propio negocio: no cambia nada para ellos.
--              * owner_dashboard_stats(p) devuelve null si p no es una
--                sucursal permitida del usuario (la UI sólo ofrece esas; con
--                null el panel muestra su aviso neutro).
--
-- Cada cuerpo es copia exacta de su última definición; sólo cambia el guard.
-- Mismos grants (create or replace los conserva; se repiten por claridad).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) SEC-49a · supervisor_unlock (copia de 20261023100000)
-- -----------------------------------------------------------------------------
create or replace function supervisor_unlock(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if not is_tenant_owner() then raise exception 'forbidden' using errcode = '42501'; end if;
  -- SEC-49a: sólo miembros del negocio (sin audit sobre un usuario ajeno).
  if not exists (select 1 from tenant_users where tenant_id = v_tenant and user_id = p_user_id) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  update supervisor_pin_guard
     set fail_count = 0, fail_window_start = null, locked_until = null, updated_at = now()
   where tenant_id = v_tenant and subject_id = p_user_id;
  update account_supervisor_pins
     set fail_count = 0, fail_window_start = null, locked_until = null
   where tenant_id = v_tenant and user_id = p_user_id;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'users', p_user_id, 'supervisor_pin_unlocked',
          jsonb_build_object('supervisor_id', p_user_id));
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function supervisor_unlock(uuid) from public, anon;
grant execute on function supervisor_unlock(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- B) SEC-49a · supervisor_methods_reset (copia de 20261023100000)
-- -----------------------------------------------------------------------------
create or replace function supervisor_methods_reset(p_user_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_target uuid := coalesce(p_user_id, auth.uid());
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if v_target <> auth.uid() and not is_tenant_owner() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  -- SEC-49a: sólo miembros del negocio (sin audit sobre un usuario ajeno).
  if not exists (select 1 from tenant_users where tenant_id = v_tenant and user_id = v_target) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  delete from supervisor_pin_methods where tenant_id = v_tenant and user_id = v_target;
  update supervisor_one_time_pins
     set revoked_at = now(), revoked_by = auth.uid()
   where tenant_id = v_tenant and supervisor_id = v_target and used_at is null and revoked_at is null;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'users', v_target, 'supervisor_methods_reset',
          jsonb_build_object('supervisor_id', v_target));
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function supervisor_methods_reset(uuid) from public, anon;
grant execute on function supervisor_methods_reset(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- C) SEC-49a · supervisor_clear_pin (copia de 20261023100000)
-- -----------------------------------------------------------------------------
create or replace function supervisor_clear_pin(p_user_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_target uuid := coalesce(p_user_id, auth.uid());
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if v_target <> auth.uid() and not is_tenant_owner() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  -- SEC-49a: sólo miembros del negocio (sin audit sobre un usuario ajeno).
  if not exists (select 1 from tenant_users where tenant_id = v_tenant and user_id = v_target) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  delete from account_supervisor_pins where tenant_id = v_tenant and user_id = v_target;
  if found then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), 'users', v_target, 'supervisor_pin_cleared',
            jsonb_build_object('supervisor_id', v_target));
  end if;
  if is_tenant_owner() then
    update supervisor_pin_guard
       set fail_count = 0, fail_window_start = null, locked_until = null, updated_at = now()
     where tenant_id = v_tenant and subject_kind = 'supervisor' and subject_id = v_target;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function supervisor_clear_pin(uuid) from public, anon;
grant execute on function supervisor_clear_pin(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- D) SEC-49a · account_clear_supervisor_pin (copia de 20261011200300)
-- -----------------------------------------------------------------------------
create or replace function account_clear_supervisor_pin(p_user_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := account_assert('cuenta_corriente');
  v_target uuid := coalesce(p_user_id, auth.uid());
begin
  if v_target = auth.uid() then
    if not is_tenant_manager() then
      raise exception 'forbidden' using errcode = '42501';
    end if;
  elsif not is_tenant_owner() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  -- SEC-49a: sólo miembros del negocio (sin audit sobre un usuario ajeno).
  if not exists (select 1 from tenant_users where tenant_id = v_tenant and user_id = v_target) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  delete from account_supervisor_pins where tenant_id = v_tenant and user_id = v_target;
  if found then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), 'users', v_target, 'supervisor_pin_cleared',
            jsonb_build_object('supervisor_id', v_target));
  end if;
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function account_clear_supervisor_pin(uuid) from public, anon;
grant execute on function account_clear_supervisor_pin(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- E) SEC-49b · user_store_role (copia de 20261013110000)
-- -----------------------------------------------------------------------------
-- Rol efectivo del usuario del JWT en una sucursal: el del negocio salvo que
-- una asignación vigente con rol lo pise (cobertura > base > adicional). El
-- dueño siempre es dueño.
create or replace function user_store_role(p_store_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_role   text;
  v_over   text;
begin
  -- SEC-49b: un local que no es del negocio no tiene rol (null; antes, el del negocio).
  if p_store_id is not null
     and not exists (select 1 from stores where id = p_store_id and tenant_id = v_tenant) then
    return null;
  end if;
  select role into v_role from tenant_users
   where tenant_id = v_tenant and user_id = auth.uid() and status = 'active'
   limit 1;
  if v_role is null or v_role = 'owner' then return v_role; end if;
  select a.role into v_over
    from staff_branch_assignments a
   where a.tenant_id = v_tenant and a.user_id = auth.uid() and a.store_id = p_store_id
     and a.deleted_at is null and a.role is not null
     and a.valid_from <= branch_today()
     and (a.valid_until is null or a.valid_until >= branch_today())
   order by case a.kind when 'cover' then 0 when 'home' then 1 else 2 end, a.valid_from desc
   limit 1;
  return coalesce(v_over, v_role);
end;
$$;
revoke all on function user_store_role(uuid) from public, anon;
grant execute on function user_store_role(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- F) SEC-49b · owner_dashboard_stats (copia de 20261017130000)
-- -----------------------------------------------------------------------------
create or replace function owner_dashboard_stats(p_store_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v_allowed uuid[];
  v_today   date := branch_today();
  v_from    timestamptz;
  v_mid     timestamptz;
  v_to      timestamptz;
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if not is_tenant_manager() then raise exception 'forbidden' using errcode = '42501'; end if;
  v_allowed := user_allowed_store_ids();
  -- SEC-49b: una sucursal ajena o no permitida no devuelve nada (antes, ceros y el personal de todo el negocio).
  if p_store_id is not null and not (p_store_id = any (v_allowed)) then return null; end if;
  v_from := ((v_today - 1)::timestamp at time zone 'America/Argentina/Buenos_Aires');
  v_mid  := (v_today::timestamp at time zone 'America/Argentina/Buenos_Aires');
  v_to   := ((v_today + 1)::timestamp at time zone 'America/Argentina/Buenos_Aires');

  return jsonb_build_object(
    'today', v_today,
    'by_store', coalesce((
      select jsonb_agg(jsonb_build_object(
               'store_id', st.id, 'name', st.name, 'short_name', st.short_name, 'color', st.color,
               'today_total', coalesce(x.today_total, 0), 'today_count', coalesce(x.today_count, 0),
               'yesterday_total', coalesce(x.yesterday_total, 0), 'yesterday_count', coalesce(x.yesterday_count, 0))
               order by st.is_default desc, st.sort, st.created_at)
        from stores st
        left join lateral (
          select sum(sl.total) filter (where sl.created_at >= v_mid) as today_total,
                 count(*) filter (where sl.created_at >= v_mid) as today_count,
                 sum(sl.total) filter (where sl.created_at < v_mid) as yesterday_total,
                 count(*) filter (where sl.created_at < v_mid) as yesterday_count
            from sales sl
           where sl.tenant_id = v_tenant and sl.store_id = st.id and sl.status = 'completed'
             and sl.created_at >= v_from and sl.created_at < v_to
        ) x on true
       where st.tenant_id = v_tenant and st.deleted_at is null
         and st.id = any (v_allowed)
         and (p_store_id is null or st.id = p_store_id)), '[]'::jsonb),
    'by_hour', coalesce((
      select jsonb_agg(jsonb_build_object('hour', h.hour, 'today', coalesce(t.today, 0), 'yesterday', coalesce(t.yesterday, 0))
               order by h.hour)
        from generate_series(0, 23) as h(hour)
        left join (
          select extract(hour from (sl.created_at at time zone 'America/Argentina/Buenos_Aires'))::int as hour,
                 sum(sl.total) filter (where sl.created_at >= v_mid) as today,
                 sum(sl.total) filter (where sl.created_at < v_mid) as yesterday
            from sales sl
           where sl.tenant_id = v_tenant and sl.status = 'completed'
             and sl.created_at >= v_from and sl.created_at < v_to
             and sl.store_id = any (v_allowed)
             and (p_store_id is null or sl.store_id = p_store_id)
           group by 1
        ) t on t.hour = h.hour), '[]'::jsonb),
    'open_shifts', (
      select count(*) from cash_shifts cs
       where cs.tenant_id = v_tenant and cs.status = 'open'
         and cs.store_id = any (v_allowed)
         and (p_store_id is null or cs.store_id = p_store_id)),
    'staff', (
      select jsonb_build_object(
               'active', count(*) filter (where st = 'active'),
               'suspended', count(*) filter (where st = 'suspended'),
               'on_leave', count(*) filter (where st = 'on_leave'),
               'terminated', count(*) filter (where st = 'terminated'))
        from (
          select case when tu.status = 'inactive' then 'terminated'
                      when tu.role = 'owner' then 'active'
                      else staff_effective_status(v_tenant, tu.user_id, null, null) end as st
            from tenant_users tu
           where tu.tenant_id = v_tenant and tu.status in ('active', 'inactive')
        ) z));
end;
$$;
revoke all on function owner_dashboard_stats(uuid) from public, anon;
grant execute on function owner_dashboard_stats(uuid) to authenticated;
