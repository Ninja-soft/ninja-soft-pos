-- =============================================================================
-- SEC-64 · Tope persistente de intentos de tarjeta en los checkouts propios
-- (ADR-195)
-- =============================================================================
-- getnet_checkout y payway_checkout son Edges PÚBLICAS: el link
-- /pagar/{intent} es la credencial del cobro. Hasta acá el único freno era
-- 120/min por IP y por isolate, en memoria (ADR-098): con el link alcanzaba
-- para probar tarjetas robadas (card testing).
--
-- card_payment_attempts guarda un registro por intento de tarjeta:
--   * tenant_id / intent_id / provider del cobro.
--   * ip_hash: sha256(pepper + IP) que calcula la Edge (la IP nunca en claro;
--     null si no se conoce → sólo cuenta el tope por cobro).
--   * outcome: 'pending' (en curso; cuenta sólo 10 min: un intento que la Edge
--     no cerró no bloquea el cobro para siempre) → approved | rejected | error | review |
--     gateway | mismatch. Cuentan para el tope: pending, rejected, error
--     (espejo en supabase/functions/_shared/cardAttempts.ts, COUNTED_OUTCOMES).
--
-- _card_attempt_begin (chequea y reserva, atómico): lock de transacción por
-- cobro y por IP, cuenta los fallidos (del cobro en toda su vida; de la IP en
-- la ventana, sumando todos los cobros) y, si no pasó ningún tope, inserta el
-- intento 'pending'. Si el cobro llegó al tope audita
-- `card_attempts_intent_blocked` (una sola vez por cobro).
-- _card_attempt_finish: cierra el intento con su resultado y, si con éste el
-- cobro llega al tope, audita el bloqueo en ese momento.
-- Los límites los manda la Edge (CARD_ATTEMPT_LIMITS) y acá se validan en rango.
--
-- Tabla sin policies (RLS activa, sin grants a anon / authenticated): sólo la
-- leen y escriben las Edges con service_role. No es dato de negocio: la RPC
-- borra lo de más de 30 días de a poco (sin cron). Funciones SECURITY DEFINER
-- con search_path fijo, EXECUTE sólo para service_role (SEC-15). Aditiva: las
-- Edges siguen andando si se despliegan antes (PGRST202 → sólo el límite en
-- memoria).
-- =============================================================================

create table if not exists public.card_payment_attempts (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenants(id) on delete cascade,
  intent_id   uuid not null references public.mp_payment_intents(id) on delete cascade,
  provider    text not null check (provider in ('getnet', 'payway')),
  ip_hash     text check (ip_hash ~ '^[0-9a-f]{64}$'),
  outcome     text not null default 'pending'
              check (outcome in ('pending', 'approved', 'rejected', 'error', 'review', 'gateway', 'mismatch')),
  created_at  timestamptz not null default now(),
  finished_at timestamptz
);
comment on table public.card_payment_attempts is
  'SEC-64 (ADR-195): intentos de tarjeta de los checkouts propios (getnet/payway) para el tope por cobro y por IP (sha256, nunca en claro). Sólo service_role.';

create index if not exists card_payment_attempts_intent_idx
  on public.card_payment_attempts (intent_id, outcome);
create index if not exists card_payment_attempts_ip_idx
  on public.card_payment_attempts (ip_hash, created_at)
  where ip_hash is not null;
create index if not exists card_payment_attempts_created_idx
  on public.card_payment_attempts (created_at);
create index if not exists card_payment_attempts_tenant_idx
  on public.card_payment_attempts (tenant_id, created_at desc);

alter table public.card_payment_attempts enable row level security;
revoke all on table public.card_payment_attempts from anon, authenticated;
grant select, insert, update, delete on table public.card_payment_attempts to service_role;

-- -----------------------------------------------------------------------------
-- Auditoría del bloqueo (una sola vez por cobro)
-- -----------------------------------------------------------------------------
create or replace function public._card_attempt_audit_block(
  p_intent   uuid,
  p_tenant   uuid,
  p_provider text,
  p_failures integer,
  p_limit    integer
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if exists (
    select 1 from audit_logs a
     where a.entity_type = 'mp_payment_intents'
       and a.entity_id = p_intent
       and a.action = 'card_attempts_intent_blocked'
  ) then
    return;
  end if;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (p_tenant, null, 'mp_payment_intents', p_intent, 'card_attempts_intent_blocked',
          jsonb_build_object('provider', p_provider, 'failures', p_failures, 'limit', p_limit,
                             'channel', 'checkout_propio', 'task', 'SEC-64'));
end;
$$;

revoke all on function public._card_attempt_audit_block(uuid, uuid, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public._card_attempt_audit_block(uuid, uuid, text, integer, integer)
  to service_role;

-- -----------------------------------------------------------------------------
-- Chequear y reservar un intento
-- -----------------------------------------------------------------------------
create or replace function public._card_attempt_begin(
  p_intent            uuid,
  p_provider          text,
  p_ip_hash           text,
  p_intent_limit      integer,
  p_ip_limit          integer,
  p_ip_window_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant      uuid;
  v_intent_fail integer;
  v_ip_fail     integer := 0;
  v_id          uuid;
begin
  if p_intent is null or p_provider is null or p_provider not in ('getnet', 'payway') then
    raise exception 'card_attempt_invalid_args' using errcode = '22023';
  end if;
  if p_ip_hash is not null and p_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'card_attempt_invalid_ip_hash' using errcode = '22023';
  end if;
  if p_intent_limit is null or p_intent_limit not between 1 and 100
     or p_ip_limit is null or p_ip_limit not between 1 and 1000
     or p_ip_window_seconds is null or p_ip_window_seconds not between 60 and 86400 then
    raise exception 'card_attempt_invalid_limits' using errcode = '22023';
  end if;

  select i.tenant_id into v_tenant
    from mp_payment_intents i
   where i.id = p_intent and i.provider_key = p_provider;
  if not found then
    raise exception 'card_attempt_intent_not_found' using errcode = 'P0002';
  end if;

  -- Locks de transacción: siempre cobro y después IP (sin ciclos).
  perform pg_advisory_xact_lock(hashtextextended('sec64:intent:' || p_intent::text, 0));
  if p_ip_hash is not null then
    perform pg_advisory_xact_lock(hashtextextended('sec64:ip:' || p_ip_hash, 0));
  end if;

  select count(*) into v_intent_fail
    from card_payment_attempts a
   where a.intent_id = p_intent
     and (a.outcome in ('rejected', 'error')
          or (a.outcome = 'pending' and a.created_at > now() - interval '10 minutes'));
  if v_intent_fail >= p_intent_limit then
    perform _card_attempt_audit_block(p_intent, v_tenant, p_provider, v_intent_fail, p_intent_limit);
    return jsonb_build_object('ok', false, 'scope', 'intent', 'failures', v_intent_fail, 'limit', p_intent_limit);
  end if;

  if p_ip_hash is not null then
    select count(*) into v_ip_fail
      from card_payment_attempts a
     where a.ip_hash = p_ip_hash
       and a.created_at > now() - make_interval(secs => p_ip_window_seconds)
       and (a.outcome in ('rejected', 'error')
          or (a.outcome = 'pending' and a.created_at > now() - interval '10 minutes'));
    if v_ip_fail >= p_ip_limit then
      return jsonb_build_object('ok', false, 'scope', 'ip', 'failures', v_ip_fail, 'limit', p_ip_limit);
    end if;
  end if;

  -- Limpieza sin cron: lo de más de 30 días, de a poco.
  delete from card_payment_attempts
   where id in (
     select a.id from card_payment_attempts a
      where a.created_at < now() - interval '30 days'
      order by a.created_at
      limit 200
   );

  insert into card_payment_attempts (tenant_id, intent_id, provider, ip_hash)
  values (v_tenant, p_intent, p_provider, p_ip_hash)
  returning id into v_id;

  return jsonb_build_object(
    'ok', true,
    'attempt_id', v_id,
    -- Intentos que le quedan al cobro después de éste si falla.
    'remaining', p_intent_limit - v_intent_fail - 1
  );
end;
$$;

comment on function public._card_attempt_begin(uuid, text, text, integer, integer, integer) is
  'SEC-64 (ADR-195): chequea el tope de intentos de tarjeta por cobro y por IP y reserva el intento. Sólo service_role.';

revoke all on function public._card_attempt_begin(uuid, text, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public._card_attempt_begin(uuid, text, text, integer, integer, integer)
  to service_role;

-- -----------------------------------------------------------------------------
-- Cerrar un intento con su resultado
-- -----------------------------------------------------------------------------
create or replace function public._card_attempt_finish(
  p_attempt      uuid,
  p_outcome      text,
  p_intent_limit integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_intent   uuid;
  v_tenant   uuid;
  v_provider text;
  v_failures integer;
begin
  if p_attempt is null
     or p_outcome is null
     or p_outcome not in ('approved', 'rejected', 'error', 'review', 'gateway', 'mismatch')
     or p_intent_limit is null or p_intent_limit not between 1 and 100 then
    raise exception 'card_attempt_invalid_args' using errcode = '22023';
  end if;

  update card_payment_attempts a
     set outcome = p_outcome,
         finished_at = now()
   where a.id = p_attempt
     and a.outcome = 'pending'
  returning a.intent_id, a.tenant_id, a.provider into v_intent, v_tenant, v_provider;
  if not found then
    return jsonb_build_object('updated', false);
  end if;

  -- Mismo lock por cobro que _card_attempt_begin: una sola auditoría.
  perform pg_advisory_xact_lock(hashtextextended('sec64:intent:' || v_intent::text, 0));

  select count(*) into v_failures
    from card_payment_attempts a
   where a.intent_id = v_intent
     and (a.outcome in ('rejected', 'error')
          or (a.outcome = 'pending' and a.created_at > now() - interval '10 minutes'));

  if p_outcome in ('rejected', 'error') and v_failures >= p_intent_limit then
    perform _card_attempt_audit_block(v_intent, v_tenant, v_provider, v_failures, p_intent_limit);
  end if;

  return jsonb_build_object(
    'updated', true,
    'failures', v_failures,
    'blocked', v_failures >= p_intent_limit,
    'remaining', greatest(p_intent_limit - v_failures, 0)
  );
end;
$$;

comment on function public._card_attempt_finish(uuid, text, integer) is
  'SEC-64 (ADR-195): cierra un intento de tarjeta con su resultado y audita si el cobro llegó al tope. Sólo service_role.';

revoke all on function public._card_attempt_finish(uuid, text, integer)
  from public, anon, authenticated;
grant execute on function public._card_attempt_finish(uuid, text, integer)
  to service_role;
