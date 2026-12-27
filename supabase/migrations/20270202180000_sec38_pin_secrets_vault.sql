-- =============================================================================
-- 20270202180000_sec38_pin_secrets_vault  (SEC-38, ADR-214)
--
-- Secretos del PIN autenticador sellados en reposo. Hasta acá
-- supervisor_pin_methods.rotating_secret, totp_secret y totp_pending_secret
-- eran bytea en claro: cualquiera con un volcado, un backup o una lectura con
-- service_role podía generar los códigos de cualquier supervisor. El HMAC se
-- calcula en SQL (supervisor_authorize, supervisor_rotating_code,
-- supervisor_totp_confirm), así que la clave tiene que estar en la base: vive
-- en Supabase Vault (diseño del punto 6 de ADR-206).
--
--   A) Clave maestra `pin_secrets_kek` en vault.secrets: 32 bytes al azar en
--      base64, generados acá y nunca impresos ni devueltos. Si ya existe no se
--      toca. Sin Vault (base sin la extensión) se avisa y no se crea nada.
--   B) Helpers internos (nadie de anon / authenticated los ejecuta):
--        _pin_kek()            lee la clave de vault.decrypted_secrets.
--        _pin_is_sealed(bytea) reconoce el sobre.
--        _pin_seal(bytea)      sella (idempotente: lo sellado queda igual).
--        _pin_open(bytea)      abre; lo no sellado (heredado) pasa tal cual.
--      Sobre: 'NSP' || 0x01 (versión) || pgp_sym_encrypt_bytea(secreto, kek,
--      aes256). Los secretos heredados miden 20 (TOTP) o 32 (rotativo) bytes;
--      un sobre mide bastante más de 36, así que "prefijo + largo > 36" nunca
--      confunde un secreto heredado con un sobre.
--   C) Las RPC que escriben o leen esas columnas sellan al escribir y abren en
--      memoria al leer (nunca devuelven el secreto, salvo el base32 del QR en
--      supervisor_totp_begin, como siempre). Copias exactas de su última
--      definición:
--        supervisor_rotating_enable, supervisor_rotating_code,
--        supervisor_totp_begin, supervisor_totp_confirm  (20261023100000)
--        supervisor_authorize                            (20270202173900, SEC-39)
--      El resto (supervisor_ready_modes, supervisor_my_pins, *_disable,
--      supervisor_methods_reset) sólo mira "null / no null" o borra: no cambia.
--   D) Backfill idempotente (_pin_secrets_backfill): sella sólo lo que no está
--      sellado. Corre acá mismo; sin clave no hace nada (lo heredado se sigue
--      leyendo igual).
-- =============================================================================

create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- A) Clave maestra en Vault
-- -----------------------------------------------------------------------------
do $$
begin
  if to_regclass('vault.secrets') is null
     or not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                     where n.nspname = 'vault' and p.proname = 'create_secret') then
    raise notice 'sec38: supabase_vault no disponible; pin_secrets_kek no se crea y los secretos quedan en claro';
    return;
  end if;
  if not exists (select 1 from vault.secrets where name = 'pin_secrets_kek') then
    perform vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'base64'),
      'pin_secrets_kek',
      'SEC-38: clave de los secretos del PIN autenticador (supervisor_pin_methods). Perderla obliga a reenrolar.');
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- B) Helpers
-- -----------------------------------------------------------------------------
create or replace function _pin_kek()
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v text;
begin
  if to_regclass('vault.decrypted_secrets') is null then return null; end if;
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1 limit 1'
     into v using 'pin_secrets_kek';
  return nullif(v, '');
end;
$$;
revoke all on function _pin_kek() from public, anon, authenticated;

create or replace function _pin_is_sealed(p bytea)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select p is not null and length(p) > 36 and substring(p from 1 for 4) = '\x4e535001'::bytea;
$$;
revoke all on function _pin_is_sealed(bytea) from public, anon, authenticated;

create or replace function _pin_seal(p bytea)
returns bytea
language plpgsql
volatile
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  k text;
begin
  if p is null then return null; end if;
  if _pin_is_sealed(p) then return p; end if;
  k := _pin_kek();
  if k is null then raise exception 'pin_kek_missing'; end if;
  return '\x4e535001'::bytea || pgp_sym_encrypt_bytea(p, k, 'cipher-algo=aes256');
end;
$$;
revoke all on function _pin_seal(bytea) from public, anon, authenticated;

create or replace function _pin_open(p bytea)
returns bytea
language plpgsql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  k text;
begin
  if p is null then return null; end if;
  -- Heredado (anterior a SEC-38): pasa tal cual.
  if not _pin_is_sealed(p) then return p; end if;
  k := _pin_kek();
  if k is null then raise exception 'pin_kek_missing'; end if;
  begin
    return pgp_sym_decrypt_bytea(substring(p from 5), k);
  exception when others then
    -- Nunca se usa el sobre como si fuera el secreto ni se filtra el detalle.
    raise exception 'pin_secret_unreadable';
  end;
end;
$$;
revoke all on function _pin_open(bytea) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- C) RPC que escriben o leen los secretos
-- -----------------------------------------------------------------------------

-- Copia exacta de 20261023100000 + sella el secreto nuevo (SEC-38).
create or replace function supervisor_rotating_enable(p_regenerate boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_had    boolean;
begin
  perform _my_pins_guard('rotating');
  select rotating_secret is not null into v_had
    from supervisor_pin_methods where tenant_id = v_tenant and user_id = auth.uid();
  if coalesce(v_had, false) and not coalesce(p_regenerate, false) then return supervisor_my_pins(); end if;
  insert into supervisor_pin_methods (tenant_id, user_id, rotating_secret, rotating_set_at)
  values (v_tenant, auth.uid(), _pin_seal(gen_random_bytes(32)), now())
  on conflict (tenant_id, user_id) do update
    set rotating_secret = excluded.rotating_secret, rotating_set_at = now(), updated_at = now();
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'users', auth.uid(),
          case when coalesce(v_had, false) then 'supervisor_rotating_regenerated' else 'supervisor_rotating_enabled' end,
          jsonb_build_object('supervisor_id', auth.uid()));
  return supervisor_my_pins();
end;
$$;
revoke all on function supervisor_rotating_enable(boolean) from public, anon;
grant execute on function supervisor_rotating_enable(boolean) to authenticated;

-- Copia exacta de 20261023100000 + abre el secreto en memoria (SEC-38).
create or replace function supervisor_rotating_code()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v        security_settings%rowtype;
  v_secret bytea;
  v_ctr    bigint;
begin
  v := _my_pins_guard('rotating');
  select rotating_secret into v_secret
    from supervisor_pin_methods where tenant_id = v_tenant and user_id = auth.uid();
  if v_secret is null then raise exception 'rotating_not_enabled'; end if;
  v_secret := _pin_open(v_secret);
  v_ctr := otp_rotating_counter(now(), v.pin_rotation_hours);
  return jsonb_build_object(
    'code', otp_hotp(v_secret, v_ctr, 'sha256', 6),
    'period_hours', v.pin_rotation_hours,
    'valid_from', otp_rotating_start(v_ctr, v.pin_rotation_hours),
    'valid_until', otp_rotating_start(v_ctr + 1, v.pin_rotation_hours),
    'server_time', now());
end;
$$;
revoke all on function supervisor_rotating_code() from public, anon;
grant execute on function supervisor_rotating_code() to authenticated;

-- Copia exacta de 20261023100000 + guarda el pendiente sellado (SEC-38). El
-- base32 del QR sale del secreto en memoria, igual que antes.
create or replace function supervisor_totp_begin(p_step int default 30)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v_secret  bytea := gen_random_bytes(20);
  v_account text;
begin
  perform _my_pins_guard('totp');
  if p_step not in (30, 60) then raise exception 'invalid_step'; end if;
  insert into supervisor_pin_methods (tenant_id, user_id, totp_pending_secret, totp_pending_step, totp_pending_at)
  values (v_tenant, auth.uid(), _pin_seal(v_secret), p_step, now())
  on conflict (tenant_id, user_id) do update
    set totp_pending_secret = excluded.totp_pending_secret, totp_pending_step = excluded.totp_pending_step,
        totp_pending_at = now(), updated_at = now();
  select coalesce(nullif(t.name, ''), 'Negocio') || ' (' ||
         coalesce(nullif(u.email, ''), nullif(u.full_name, ''), 'supervisor') || ')'
    into v_account
    from tenants t, public.users u
   where t.id = v_tenant and u.id = auth.uid();
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'users', auth.uid(), 'supervisor_totp_enroll_started',
          jsonb_build_object('supervisor_id', auth.uid(), 'step', p_step));
  return jsonb_build_object('secret_base32', otp_base32(v_secret), 'step', p_step,
                            'account', coalesce(v_account, 'NinjaSoft'), 'digits', 6, 'algorithm', 'SHA1');
end;
$$;
revoke all on function supervisor_totp_begin(int) from public, anon;
grant execute on function supervisor_totp_begin(int) to authenticated;

-- Copia exacta de 20261023100000 + abre el pendiente en memoria y guarda el
-- confirmado sellado (si el pendiente era heredado, queda sellado) (SEC-38).
create or replace function supervisor_totp_confirm(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_m      supervisor_pin_methods%rowtype;
  v_ctr    bigint;
  v_hit    bigint;
  d        int;
  v_secret bytea;
begin
  perform _my_pins_guard('totp');
  if not _pin_guard_rate(v_tenant, auth.uid(), 30) then raise exception 'rate_limited'; end if;
  select * into v_m from supervisor_pin_methods
   where tenant_id = v_tenant and user_id = auth.uid() for update;
  if v_m.totp_pending_secret is null or v_m.totp_pending_at < now() - interval '15 minutes' then
    raise exception 'totp_not_pending';
  end if;
  if p_code is null or p_code !~ '^[0-9]{6}$' then raise exception 'totp_invalid'; end if;
  v_secret := _pin_open(v_m.totp_pending_secret);
  v_ctr := floor(extract(epoch from now()) / v_m.totp_pending_step)::bigint;
  for d in -1 .. 1 loop
    if otp_hotp(v_secret, v_ctr + d, 'sha1', 6) = p_code then
      v_hit := v_ctr + d;
      exit;
    end if;
  end loop;
  if v_hit is null then raise exception 'totp_invalid'; end if;
  update supervisor_pin_methods
     set totp_secret = _pin_seal(totp_pending_secret), totp_step = totp_pending_step, totp_confirmed_at = now(),
         totp_last_counter = v_hit, totp_pending_secret = null, totp_pending_step = null,
         totp_pending_at = null, updated_at = now()
   where id = v_m.id;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'users', auth.uid(), 'supervisor_totp_enabled',
          jsonb_build_object('supervisor_id', auth.uid(), 'step', v_m.totp_pending_step));
  return supervisor_my_pins();
end;
$$;
revoke all on function supervisor_totp_confirm(text) from public, anon;
grant execute on function supervisor_totp_confirm(text) to authenticated;

-- Copia exacta de 20270202173900 (SEC-39) + abre el secreto TOTP / rotativo
-- en memoria sólo en la rama que lo usa (SEC-38).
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
  v_secret  bytea;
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
      v_secret := _pin_open(v_m.totp_secret);
      v_ctr := floor(extract(epoch from now()) / v_m.totp_step)::bigint;
      for d in -1 .. 1 loop
        if (v_m.totp_last_counter is null or v_ctr + d > v_m.totp_last_counter)
           and otp_hotp(v_secret, v_ctr + d, 'sha1', 6) = p_pin then
          v_mode := 'totp';
          update supervisor_pin_methods set totp_last_counter = v_ctr + d, updated_at = now() where id = v_m.id;
          exit;
        end if;
      end loop;
    end if;
    -- 3) Rotativo: el actual y, los primeros 5 minutos, el anterior.
    if v_mode is null and not v_scope and v_feat and 'rotating' = any (v_modes) and length(p_pin) = 6
       and v_m.rotating_secret is not null then
      v_secret := _pin_open(v_m.rotating_secret);
      v_ctr := otp_rotating_counter(now(), v.pin_rotation_hours);
      v_start := otp_rotating_start(v_ctr, v.pin_rotation_hours);
      if otp_hotp(v_secret, v_ctr, 'sha256', 6) = p_pin
         or (now() - v_start < interval '5 minutes' and v_ctr > 0
             and otp_hotp(v_secret, v_ctr - 1, 'sha256', 6) = p_pin) then
        v_mode := 'rotating';
      end if;
    end if;
    v_secret := null;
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
-- D) Backfill idempotente: sólo se sella lo que no está sellado.
-- -----------------------------------------------------------------------------
create or replace function _pin_secrets_backfill()
returns int
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_n int;
begin
  if _pin_kek() is null then
    raise notice 'sec38: sin pin_secrets_kek; backfill salteado';
    return 0;
  end if;
  update supervisor_pin_methods
     set rotating_secret     = _pin_seal(rotating_secret),
         totp_secret         = _pin_seal(totp_secret),
         totp_pending_secret = _pin_seal(totp_pending_secret)
   where (rotating_secret is not null and not _pin_is_sealed(rotating_secret))
      or (totp_secret is not null and not _pin_is_sealed(totp_secret))
      or (totp_pending_secret is not null and not _pin_is_sealed(totp_pending_secret));
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke all on function _pin_secrets_backfill() from public, anon, authenticated;
-- Server-side (tests de integración y una corrida manual si hiciera falta).
grant execute on function _pin_secrets_backfill() to service_role;

select _pin_secrets_backfill();
