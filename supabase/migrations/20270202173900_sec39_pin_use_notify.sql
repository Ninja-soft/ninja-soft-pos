-- =============================================================================
-- 20270202173900_sec39_pin_use_notify  (SEC-39 · H116b, ADR-213)
--
-- Aviso al supervisor cuando se usa su PIN (cierra el pendiente de H116b,
-- sin WhatsApp).
--
--   A) supervisor_notify_prefs: preferencia por supervisor y negocio (campana
--      prendida y mail apagado por defecto; sin fila = valores por defecto).
--      No va en security_settings (es la política del dueño, una fila por
--      negocio) ni en supervisor_pin_methods (supervisor_methods_reset borra
--      la fila: el aviso se perdería justo al blanquear los métodos).
--   B) supervisor_pin_notices: cada aviso (uso o bloqueo) con su texto y el
--      estado del mail. Es la cola de mail: la consume la Edge alerts_email
--      (H162) por alert_email_pending / alert_email_mark, sin cambio de Edge.
--   C) _pin_notify (interna): arma el texto, respeta la preferencia, inserta
--      la campana (notifications, target_user_id = supervisor, tipo security)
--      y deja el mail pendiente. Nada si el supervisor es quien pide. Un error
--      acá nunca corta la autorización (bloque con exception).
--   D) RPC supervisor_notify_prefs_get / supervisor_notify_prefs_save.
--   E) supervisor_authorize: copia exacta de 20261023100000 + aviso tras
--      autorizar y aviso cuando el supervisor queda bloqueado por intentos.
--   F) alert_email_pending / alert_email_mark: copia exacta de 20270114100000
--      + los avisos de PIN con el mail pendiente (destinatario: el email del
--      supervisor si sigue activo en el negocio).
--
-- Sin key de plan nueva: es parte de `pin_supervisor` (BASE), que
-- supervisor_authorize ya gatea con tenant_has_feature_for.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Preferencia por supervisor.
-- -----------------------------------------------------------------------------
create table if not exists supervisor_notify_prefs (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id) on delete cascade,
  user_id    uuid not null references public.users(id) on delete cascade,
  bell       boolean not null default true,
  email      boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, user_id)
);
comment on table supervisor_notify_prefs is
  'ADR-213 (SEC-39): cómo quiere enterarse cada supervisor de que se usó su PIN (campana / mail). Escritura por RPC.';
alter table supervisor_notify_prefs enable row level security;
revoke all on table public.supervisor_notify_prefs from anon, authenticated;

-- -----------------------------------------------------------------------------
-- B) Avisos (y cola del mail).
-- -----------------------------------------------------------------------------
create table if not exists supervisor_pin_notices (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id) on delete cascade,
  supervisor_id   uuid not null references public.users(id) on delete cascade,
  requested_by    uuid references public.users(id) on delete set null,
  kind            text not null check (kind in ('used', 'locked')),
  pin_action      text,
  amount          numeric(14,2),
  title           text not null check (char_length(title) <= 200),
  body            text not null check (char_length(body) <= 600),
  notification_id uuid references notifications(id) on delete set null,
  email_status    text not null default 'none'
                    check (email_status in ('none', 'pending', 'sent', 'failed', 'skipped')),
  email_error     text check (email_error is null or char_length(email_error) <= 500),
  created_at      timestamptz not null default now()
);
comment on table supervisor_pin_notices is
  'ADR-213 (SEC-39): avisos al supervisor por uso o bloqueo de su PIN. Cola del mail para la Edge alerts_email. Sólo SECURITY DEFINER.';
create index if not exists supervisor_pin_notices_sup_idx
  on supervisor_pin_notices(tenant_id, supervisor_id, created_at desc);
create index if not exists supervisor_pin_notices_email_pending_idx
  on supervisor_pin_notices(created_at) where email_status = 'pending';
alter table supervisor_pin_notices enable row level security;
revoke all on table public.supervisor_pin_notices from anon, authenticated;

-- -----------------------------------------------------------------------------
-- C) Aviso (interna).
-- -----------------------------------------------------------------------------
create or replace function _pin_notify(
  p_tenant       uuid,
  p_kind         text,
  p_supervisor   uuid,
  p_requester    uuid,
  p_action       text,
  p_amount       numeric,
  p_ref          uuid,
  p_locked_until timestamptz default null
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_bell   boolean;
  v_email  boolean;
  v_name   text;
  v_store  text;
  v_label  text;
  v_unit   text;
  v_amount text := '';
  v_title  text;
  v_body   text;
  v_notif  uuid;
begin
  if p_tenant is null or p_supervisor is null or p_kind not in ('used', 'locked') then return; end if;
  -- El supervisor que se autoriza a sí mismo ya sabe que usó su PIN.
  if p_supervisor = p_requester then return; end if;

  begin
    select p.bell, p.email into v_bell, v_email
      from supervisor_notify_prefs p
     where p.tenant_id = p_tenant and p.user_id = p_supervisor;
    v_bell := coalesce(v_bell, true);
    v_email := coalesce(v_email, false);

    select coalesce(nullif(btrim(u.full_name), ''), nullif(split_part(u.email, '@', 1), ''))
      into v_name from users u where u.id = p_requester;

    -- Sucursal: la del turno o la venta de la referencia; si no, el turno
    -- abierto de quien pide.
    if p_ref is not null then
      select st.name into v_store from cash_shifts cs join stores st on st.id = cs.store_id
       where cs.id = p_ref and cs.tenant_id = p_tenant;
      if v_store is null then
        select st.name into v_store from sales s join stores st on st.id = s.store_id
         where s.id = p_ref and s.tenant_id = p_tenant;
      end if;
    end if;
    if v_store is null then
      select st.name into v_store from cash_shifts cs join stores st on st.id = cs.store_id
       where cs.tenant_id = p_tenant and cs.opened_by = p_requester and cs.status = 'open'
       order by cs.opened_at desc
       limit 1;
    end if;

    -- Espejo en minúscula de ACTION_INFO (lib/security/pinPolicy.ts).
    v_label := case p_action
      when 'discount_over'     then 'un descuento sobre el tope'
      when 'cambio_precio'     then 'un cambio de precio en el POS'
      when 'sale_void'         then 'anular una venta'
      when 'sale_return'       then 'una devolución o cambio'
      when 'cash_out'          then 'un retiro de caja'
      when 'cash_in'           then 'un ingreso de caja'
      when 'shift_force_close' then 'el cierre forzado de una caja ajena'
      when 'abrir_cajon'       then 'abrir el cajón sin venta'
      when 'reintegro_mp'      then 'reintegrar por Mercado Pago'
      when 'cart_remove'       then 'sacar productos del carrito'
      else coalesce(p_action, 'una acción') end;
    v_unit := case
      when p_action in ('discount_over', 'cambio_precio') then 'pct'
      when p_action in ('shift_force_close', 'abrir_cajon') then 'none'
      else 'money' end;
    if p_amount is not null and p_amount > 0 then
      if v_unit = 'money' then
        v_amount := ' por ' || _alert_money(p_amount);
      elsif v_unit = 'pct' then
        v_amount := ' del ' || trim_scale(round(p_amount, 1))::text || ' %';
      end if;
    end if;

    if p_kind = 'used' then
      v_title := 'Se usó tu PIN de supervisor';
      v_body := 'Se usó tu PIN para ' || v_label || v_amount
                || ', cajero ' || coalesce(v_name, 'sin nombre')
                || coalesce(', sucursal ' || v_store, '') || '.';
    else
      v_title := 'Tu PIN de supervisor quedó bloqueado';
      v_body := 'Se bloqueó tu PIN por intentos fallidos'
                || coalesce(' hasta las '
                            || to_char(p_locked_until at time zone 'America/Argentina/Buenos_Aires', 'HH24:MI'), '')
                || '. Intentaron ' || v_label || v_amount
                || ', cajero ' || coalesce(v_name, 'sin nombre')
                || coalesce(', sucursal ' || v_store, '') || '.';
    end if;
    v_body := left(v_body, 600);

    if v_bell then
      insert into notifications (target_tenant_id, target_role, target_user_id, type, severity,
                                 title, body, action_label, action_url, expires_at)
      values (p_tenant, null, p_supervisor, 'security',
              case when p_kind = 'locked' then 'warning' else 'info' end,
              v_title, v_body, 'Ver Mis PINes', '/configuracion?seccion=seguridad',
              now() + interval '14 days')
      returning id into v_notif;
    end if;

    insert into supervisor_pin_notices (tenant_id, supervisor_id, requested_by, kind, pin_action, amount,
                                        title, body, notification_id, email_status)
    values (p_tenant, p_supervisor, p_requester, p_kind, p_action, round(p_amount, 2),
            v_title, v_body, v_notif, case when v_email then 'pending' else 'none' end);
  exception when others then
    raise warning '_pin_notify %: %', p_supervisor, sqlerrm;
  end;
end;
$$;
revoke all on function _pin_notify(uuid, text, uuid, uuid, text, numeric, uuid, timestamptz) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) RPC de la preferencia (el propio supervisor, en Mis PINes).
-- -----------------------------------------------------------------------------
create or replace function supervisor_notify_prefs_get()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_p      supervisor_notify_prefs%rowtype;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  select * into v_p from supervisor_notify_prefs where tenant_id = v_tenant and user_id = auth.uid();
  return jsonb_build_object(
    'bell', coalesce(v_p.bell, true),
    'email', coalesce(v_p.email, false),
    'has_email', exists (select 1 from users u where u.id = auth.uid() and coalesce(u.email, '') <> ''));
end;
$$;
revoke all on function supervisor_notify_prefs_get() from public, anon;
grant execute on function supervisor_notify_prefs_get() to authenticated;

create or replace function supervisor_notify_prefs_save(p_bell boolean, p_email boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if not tenant_has_feature_for(v_tenant, 'pin_supervisor') then
    raise exception 'feature_not_in_plan: pin_supervisor' using errcode = 'check_violation';
  end if;
  if not is_supervisor(v_tenant, auth.uid()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  insert into supervisor_notify_prefs (tenant_id, user_id, bell, email)
  values (v_tenant, auth.uid(), coalesce(p_bell, true), coalesce(p_email, false))
  on conflict (tenant_id, user_id) do update
    set bell = excluded.bell, email = excluded.email, updated_at = now();
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'users', auth.uid(), 'supervisor_notify_prefs_saved',
          jsonb_build_object('bell', coalesce(p_bell, true), 'email', coalesce(p_email, false)));
  return supervisor_notify_prefs_get();
end;
$$;
revoke all on function supervisor_notify_prefs_save(boolean, boolean) from public, anon;
grant execute on function supervisor_notify_prefs_save(boolean, boolean) to authenticated;

-- -----------------------------------------------------------------------------
-- E) supervisor_authorize: copia exacta de 20261023100000 + avisos (SEC-39).
-- -----------------------------------------------------------------------------
create or replace function supervisor_authorize(
  p_action        text,
  p_supervisor_id uuid,
  p_pin           text,
  p_amount        numeric default null,
  p_reason        text default null,
  p_ref           uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v         security_settings%rowtype;
  v_modes   text[];
  v_feat    boolean;
  v_pin     account_supervisor_pins%rowtype;
  v_m       supervisor_pin_methods%rowtype;
  v_ot      supervisor_one_time_pins%rowtype;
  v_reason  text := nullif(btrim(coalesce(p_reason, '')), '');
  v_token   uuid;
  v_expires timestamptz := now() + interval '5 minutes';
  v_lock    timestamptz;
  v_mode    text;
  v_scope   boolean := false;
  v_expired boolean := false;
  v_ready   boolean := false;
  v_ctr     bigint;
  v_start   timestamptz;
  v_g1      jsonb;
  v_g2      jsonb;
  d         int;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if not tenant_has_feature_for(v_tenant, 'pin_supervisor') then
    raise exception 'feature_not_in_plan: pin_supervisor' using errcode = 'check_violation';
  end if;
  if not (security_default_policy() ? p_action) then raise exception 'invalid_action'; end if;
  if p_action in ('sale_void', 'sale_return', 'cash_out', 'shift_force_close')
     and (v_reason is null or length(v_reason) < 3) then
    raise exception 'override_reason_required';
  end if;
  if not is_supervisor(v_tenant, p_supervisor_id) then raise exception 'supervisor_not_found'; end if;
  v := security_effective(v_tenant);
  v_feat := tenant_has_feature_for(v_tenant, 'pin_autenticador');
  v_modes := pin_action_modes(v_tenant, p_action);

  -- Ritmo y bloqueos (quien pide y supervisor).
  if not _pin_guard_rate(v_tenant, auth.uid(), 30) then
    return jsonb_build_object('ok', false, 'error', 'rate_limited', 'modes', to_jsonb(v_modes));
  end if;
  v_lock := _pin_guard_locked(v_tenant, 'requester', auth.uid());
  if v_lock is not null then
    return jsonb_build_object('ok', false, 'error', 'requester_locked', 'locked_until', v_lock, 'modes', to_jsonb(v_modes));
  end if;
  v_lock := supervisor_locked_until(v_tenant, p_supervisor_id);
  if v_lock is not null then
    return jsonb_build_object('ok', false, 'error', 'pin_locked', 'locked_until', v_lock, 'modes', to_jsonb(v_modes));
  end if;

  select * into v_pin from account_supervisor_pins
   where tenant_id = v_tenant and user_id = p_supervisor_id;
  select * into v_m from supervisor_pin_methods
   where tenant_id = v_tenant and user_id = p_supervisor_id
   for update;

  v_ready := ('fixed' = any (v_modes) and v_pin.id is not null)
          or (v_feat and 'rotating' = any (v_modes) and v_m.rotating_secret is not null)
          or (v_feat and 'totp' = any (v_modes) and v_m.totp_secret is not null and v_m.totp_confirmed_at is not null)
          or (v_feat and 'one_time' = any (v_modes) and exists (
                select 1 from supervisor_one_time_pins o
                 where o.tenant_id = v_tenant and o.supervisor_id = p_supervisor_id
                   and o.used_at is null and o.revoked_at is null and o.expires_at > now()));
  if not v_ready then
    return jsonb_build_object('ok', false, 'error', 'pin_not_set', 'modes', to_jsonb(v_modes));
  end if;

  if p_pin is not null and p_pin ~ '^[0-9]{4,6}$' then
    -- 1) PIN de un uso.
    if v_feat and 'one_time' = any (v_modes) and length(p_pin) = 6 then
      select * into v_ot from supervisor_one_time_pins o
       where o.tenant_id = v_tenant and o.supervisor_id = p_supervisor_id
         and o.used_at is null and o.revoked_at is null and o.expires_at > now()
         and o.code_hash = otp_one_time_hash(o.code_salt, p_pin)
       order by o.created_at
       limit 1
       for update;
      if v_ot.id is not null then
        if (v_ot.action is null or v_ot.action = p_action)
           and (v_ot.max_amount is null or coalesce(p_amount, 0) <= v_ot.max_amount + 0.001) then
          v_mode := 'one_time';
        else
          v_scope := true;
        end if;
      end if;
    end if;
    -- 2) App autenticadora: ±1 paso y nunca un paso ya usado.
    if v_mode is null and not v_scope and v_feat and 'totp' = any (v_modes) and length(p_pin) = 6
       and v_m.totp_secret is not null and v_m.totp_confirmed_at is not null then
      v_ctr := floor(extract(epoch from now()) / v_m.totp_step)::bigint;
      for d in -1 .. 1 loop
        if (v_m.totp_last_counter is null or v_ctr + d > v_m.totp_last_counter)
           and otp_hotp(v_m.totp_secret, v_ctr + d, 'sha1', 6) = p_pin then
          v_mode := 'totp';
          update supervisor_pin_methods set totp_last_counter = v_ctr + d, updated_at = now() where id = v_m.id;
          exit;
        end if;
      end loop;
    end if;
    -- 3) Rotativo: el actual y, los primeros 5 minutos, el anterior.
    if v_mode is null and not v_scope and v_feat and 'rotating' = any (v_modes) and length(p_pin) = 6
       and v_m.rotating_secret is not null then
      v_ctr := otp_rotating_counter(now(), v.pin_rotation_hours);
      v_start := otp_rotating_start(v_ctr, v.pin_rotation_hours);
      if otp_hotp(v_m.rotating_secret, v_ctr, 'sha256', 6) = p_pin
         or (now() - v_start < interval '5 minutes' and v_ctr > 0
             and otp_hotp(v_m.rotating_secret, v_ctr - 1, 'sha256', 6) = p_pin) then
        v_mode := 'rotating';
      end if;
    end if;
    -- 4) Fijo (con su vencimiento por rotación en días).
    if v_mode is null and not v_scope and 'fixed' = any (v_modes) and v_pin.id is not null
       and crypt(p_pin, v_pin.pin_hash) = v_pin.pin_hash then
      if v.pin_rotation_days is not null
         and coalesce(v_pin.pin_set_at, v_pin.updated_at) + make_interval(days => v.pin_rotation_days) < now() then
        v_expired := true;
      else
        v_mode := 'fixed';
      end if;
    end if;
  end if;

  if v_expired then
    return jsonb_build_object('ok', false, 'error', 'pin_expired', 'modes', to_jsonb(v_modes));
  end if;

  if v_mode is null then
    v_g1 := _pin_guard_fail(v_tenant, 'supervisor', p_supervisor_id, v.pin_max_attempts, v.pin_lock_minutes);
    v_g2 := _pin_guard_fail(v_tenant, 'requester', auth.uid(), v.pin_max_attempts, v.pin_lock_minutes);
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), 'users', p_supervisor_id, 'supervisor_pin_failed',
            jsonb_build_object('supervisor_id', p_supervisor_id, 'requested_by', auth.uid(),
                               'pin_action', p_action, 'amount', p_amount, 'attempt', (v_g1 ->> 'attempt')::int,
                               'modes', v_modes, 'one_time_scope', v_scope));
    if v_g1 ->> 'locked_until' is not null then
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
      values (v_tenant, auth.uid(), 'users', p_supervisor_id, 'supervisor_pin_locked',
              jsonb_build_object('supervisor_id', p_supervisor_id, 'requested_by', auth.uid(),
                                 'locked_until', v_g1 ->> 'locked_until'));
      -- SEC-39: aviso al supervisor de que su PIN quedó bloqueado.
      perform _pin_notify(v_tenant, 'locked', p_supervisor_id, auth.uid(), p_action, p_amount, p_ref,
                          (v_g1 ->> 'locked_until')::timestamptz);
    end if;
    if v_g2 ->> 'locked_until' is not null then
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
      values (v_tenant, auth.uid(), 'users', auth.uid(), 'supervisor_requester_locked',
              jsonb_build_object('requested_by', auth.uid(), 'supervisor_id', p_supervisor_id,
                                 'locked_until', v_g2 ->> 'locked_until'));
    end if;
    if v_g1 ->> 'locked_until' is not null then
      return jsonb_build_object('ok', false, 'error', 'pin_locked', 'locked_until', v_g1 ->> 'locked_until',
                                'modes', to_jsonb(v_modes));
    end if;
    if v_g2 ->> 'locked_until' is not null then
      return jsonb_build_object('ok', false, 'error', 'requester_locked', 'locked_until', v_g2 ->> 'locked_until',
                                'modes', to_jsonb(v_modes));
    end if;
    return jsonb_build_object('ok', false, 'error', case when v_scope then 'one_time_scope' else 'pin_invalid' end,
                              'attempts_left', least((v_g1 ->> 'left')::int, (v_g2 ->> 'left')::int),
                              'modes', to_jsonb(v_modes));
  end if;

  perform _pin_guard_ok(v_tenant, 'supervisor', p_supervisor_id);
  perform _pin_guard_ok(v_tenant, 'requester', auth.uid());
  if v_pin.id is not null and (v_pin.fail_count > 0 or v_pin.locked_until is not null) then
    update account_supervisor_pins set fail_count = 0, fail_window_start = null, locked_until = null
     where id = v_pin.id;
  end if;

  insert into supervisor_auth_tokens
    (tenant_id, action, supervisor_id, requested_by, amount, ref_id, reason, expires_at, auth_mode)
  values
    (v_tenant, p_action, p_supervisor_id, auth.uid(), round(coalesce(p_amount, 0), 2), p_ref, v_reason, v_expires, v_mode)
  returning id into v_token;

  if v_mode = 'one_time' then
    update supervisor_one_time_pins
       set used_at = now(), used_by = auth.uid(), used_action = p_action,
           used_amount = round(coalesce(p_amount, 0), 2), used_token = v_token
     where id = v_ot.id;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, reason, after_data)
  values (v_tenant, auth.uid(), 'users', p_supervisor_id, 'supervisor_authorized', v_reason,
          jsonb_build_object('supervisor_id', p_supervisor_id, 'requested_by', auth.uid(),
                             'pin_action', p_action, 'amount', p_amount, 'ref_id', p_ref,
                             'token_id', v_token, 'expires_at', v_expires, 'auth_mode', v_mode,
                             'one_time_id', case when v_mode = 'one_time' then v_ot.id end));
  -- SEC-39: aviso al supervisor de que se usó su PIN.
  perform _pin_notify(v_tenant, 'used', p_supervisor_id, auth.uid(), p_action, p_amount, p_ref);
  return jsonb_build_object('ok', true, 'token', v_token, 'expires_at', v_expires, 'mode', v_mode);
end;
$$;
revoke all on function supervisor_authorize(text, uuid, text, numeric, text, uuid) from public, anon;
grant execute on function supervisor_authorize(text, uuid, text, numeric, text, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- F) Mail: copia exacta de 20270114100000 + avisos de PIN (SEC-39).
-- -----------------------------------------------------------------------------
create or replace function alert_email_pending(p_limit int default 200)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_out jsonb;
begin
  update alert_events set email_status = 'skipped', email_error = 'expired'
   where email_status = 'pending' and ran_at < now() - interval '2 days';
  -- SEC-39: mismo vencimiento para los avisos de PIN.
  update supervisor_pin_notices set email_status = 'skipped', email_error = 'expired'
   where email_status = 'pending' and created_at < now() - interval '2 days';

  select coalesce(jsonb_agg(row_to_json(x)::jsonb order by x.tenant_id, x.ran_at), '[]'::jsonb) into v_out from (
   (select e.id as event_id, e.tenant_id, e.rule_id, e.kind, e.ran_at, e.hits, e.new_hits, e.items,
           r.only_new, alert_catalog() -> e.kind ->> 'label' as label,
           alert_catalog() -> e.kind ->> 'severity' as severity,
           (select st.name from stores st where st.id = r.store_id) as store_name,
           coalesce((select array_agg(distinct lower(u.email) order by lower(u.email))
                       from tenant_users tu join users u on u.id = tu.user_id
                      where tu.tenant_id = e.tenant_id and tu.status = 'active'
                        and (tu.role = any (r.audience_roles) or tu.user_id = any (r.audience_user_ids))
                        and u.email is not null and u.email <> ''), '{}') as recipients
      from alert_events e
      join alert_rules r on r.id = e.rule_id
     where e.email_status = 'pending'
     order by e.ran_at
     limit greatest(1, least(coalesce(p_limit, 200), 500)))
   union all
   -- SEC-39: avisos de PIN como un evento de un caso, sin regla. El
   -- destinatario es el supervisor (si sigue activo en el negocio).
   (select n.id as event_id, n.tenant_id, null::uuid as rule_id, 'pin_supervisor'::text as kind,
           n.created_at as ran_at, 1 as hits, 1 as new_hits,
           jsonb_build_array(jsonb_build_object('key', n.id::text, 'title', n.title, 'detail', n.body)) as items,
           false as only_new, 'PIN de supervisor'::text as label,
           (case when n.kind = 'locked' then 'warning' else 'info' end)::text as severity,
           null::text as store_name,
           coalesce((select array_agg(distinct lower(u.email) order by lower(u.email))
                       from tenant_users tu join users u on u.id = tu.user_id
                      where tu.tenant_id = n.tenant_id and tu.status = 'active'
                        and tu.user_id = n.supervisor_id
                        and u.email is not null and u.email <> ''), '{}') as recipients
      from supervisor_pin_notices n
     where n.email_status = 'pending'
     order by n.created_at
     limit greatest(1, least(coalesce(p_limit, 200), 500)))
  ) x;
  return v_out;
end;
$$;
revoke all on function alert_email_pending(int) from public, anon, authenticated;
grant execute on function alert_email_pending(int) to service_role;

create or replace function alert_email_mark(p_ids uuid[], p_status text, p_error text default null)
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_n int;
  v_p int;
begin
  if p_status not in ('sent', 'failed', 'skipped') then
    raise exception 'invalid_status';
  end if;
  update alert_events set email_status = p_status, email_error = left(p_error, 500)
   where id = any (p_ids) and email_status = 'pending';
  get diagnostics v_n = row_count;
  -- SEC-39: los ids de avisos de PIN vienen en la misma lista.
  update supervisor_pin_notices set email_status = p_status, email_error = left(p_error, 500)
   where id = any (p_ids) and email_status = 'pending';
  get diagnostics v_p = row_count;
  return v_n + v_p;
end;
$$;
revoke all on function alert_email_mark(uuid[], text, text) from public, anon, authenticated;
grant execute on function alert_email_mark(uuid[], text, text) to service_role;
