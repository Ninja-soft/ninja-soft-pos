-- =============================================================================
-- SEC-32 · Bloqueo por intentos fallidos en mp_token_broker (ADR-200)
-- =============================================================================
-- La Edge mp_token_broker identifica la clave por su SHA-256 (key_hash). Una
-- clave inexistente o mal escrita NO corresponde a ninguna fila: para esos
-- intentos el freno es el límite por IP en memoria (30/min, ADR-200) y la
-- entropía de la clave (40+ caracteres). El contador por fila cubre el caso
-- en que la clave es válida pero se usa desde una IP fuera de allowed_ips
-- (clave filtrada): a los 10 fallos la clave queda bloqueada 15 minutos para
-- TODAS las IPs.
--
--   * failed_attempts: fallos seguidos desde el último éxito (o desde que
--     venció el último bloqueo). Un éxito lo vuelve a 0 (lo hace la Edge en el
--     mismo update de last_used_at).
--   * locked_until: hasta cuándo rechaza la clave. Mientras está bloqueada la
--     Edge responde lo mismo que a una clave inexistente (401 invalid_key) y
--     NO suma fallos: no se puede distinguir una clave bloqueada de una que no
--     existe, y un atacante no puede extender el bloqueo indefinidamente.
--
-- _mp_token_broker_register_failure suma el fallo de forma atómica (un solo
-- UPDATE con lock de fila) y, al llegar al tope, fija locked_until y audita
-- `mp_token_broker_locked`. Los límites los manda la Edge (espejo y tests en
-- supabase/functions/_shared/brokerLockout.ts) y acá se validan en rango.
-- SECURITY DEFINER con search_path fijo, EXECUTE sólo service_role (SEC-15).
-- Aditiva: si la Edge se despliega antes, cae al select legado y sólo queda
-- el límite por IP.
-- =============================================================================

alter table public.mp_token_broker_keys
  add column if not exists failed_attempts integer not null default 0,
  add column if not exists locked_until timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'mp_token_broker_keys_failed_attempts_nonneg'
       and conrelid = 'public.mp_token_broker_keys'::regclass
  ) then
    alter table public.mp_token_broker_keys
      add constraint mp_token_broker_keys_failed_attempts_nonneg check (failed_attempts >= 0);
  end if;
end;
$$;

comment on column public.mp_token_broker_keys.failed_attempts is
  'SEC-32 (ADR-200): fallos seguidos (IP fuera de allowed_ips) desde el último éxito o el último bloqueo vencido.';
comment on column public.mp_token_broker_keys.locked_until is
  'SEC-32 (ADR-200): la clave se rechaza (401 invalid_key, igual que una inexistente) hasta este momento.';

create or replace function public._mp_token_broker_register_failure(
  p_key          uuid,
  p_max_failures integer,
  p_lock_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant   uuid;
  v_failed   integer;
  v_until    timestamptz;
  v_locked   boolean := false;
begin
  if p_key is null
     or p_max_failures is null or p_max_failures not between 1 and 100
     or p_lock_seconds is null or p_lock_seconds not between 60 and 86400 then
    raise exception 'broker_failure_invalid_args' using errcode = '22023';
  end if;

  select k.tenant_id, k.failed_attempts, k.locked_until
    into v_tenant, v_failed, v_until
    from mp_token_broker_keys k
   where k.id = p_key
     and k.revoked_at is null
     and k.deleted_at is null
     for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  -- Bloqueada: no suma (no se extiende el bloqueo).
  if v_until is not null and v_until > now() then
    return jsonb_build_object('ok', true, 'locked', true, 'locked_now', false,
                              'failed_attempts', v_failed, 'locked_until', v_until);
  end if;

  -- Bloqueo vencido: el contador arranca de nuevo.
  if v_until is not null then
    v_failed := 0;
    v_until := null;
  end if;

  v_failed := v_failed + 1;
  if v_failed >= p_max_failures then
    v_until := now() + make_interval(secs => p_lock_seconds);
    v_locked := true;
  end if;

  update mp_token_broker_keys
     set failed_attempts = v_failed,
         locked_until = v_until
   where id = p_key;

  if v_locked then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, null, 'mp_token_broker_keys', p_key, 'mp_token_broker_locked',
            jsonb_build_object('failures', v_failed, 'locked_until', v_until, 'task', 'SEC-32'));
  end if;

  return jsonb_build_object('ok', true, 'locked', v_locked, 'locked_now', v_locked,
                            'failed_attempts', v_failed, 'locked_until', v_until);
end;
$$;

comment on function public._mp_token_broker_register_failure(uuid, integer, integer) is
  'SEC-32 (ADR-200): suma un fallo a una clave del broker y la bloquea al llegar al tope. Sólo service_role.';

revoke all on function public._mp_token_broker_register_failure(uuid, integer, integer)
  from public, anon, authenticated;
grant execute on function public._mp_token_broker_register_failure(uuid, integer, integer)
  to service_role;
