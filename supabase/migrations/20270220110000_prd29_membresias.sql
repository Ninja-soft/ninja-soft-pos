-- =============================================================================
-- 20270220110000_prd29_membresias  (PRD-29 · H41 / F12, ADR-339)
--
-- Membresías prepagas sobre los packs de sesiones. Una membresía ES un pack
-- con período: se vende igual que cualquier pack (create_sale, extra
-- kind='pack', sin recrear create_sale) y cada venta paga UN período.
--
--   A) Feature `membresias` OPTIONAL (is_basic=false, grupo ventas), desde Pro
--      en plans.limits.modules (pro, business, enterprise; start no; los demás
--      planes globales copian `promociones`). Gating real en el trigger de
--      venta (_membership_on_credit_insert), en el alta/edición del pack con
--      período (_service_pack_membership_gate) y en membership_set_status.
--   B) service_packs suma period ('month' | 'week'; NULL = pack clásico),
--      sessions_per_period (NULL = ilimitado) y renewable. Un pack clásico no
--      cambia en nada (period NULL): compatibilidad total con los packs vivos.
--   C) customer_pack_credits suma membership_id, valid_from (NULL = válido
--      desde el alta) y unlimited. Todas nullable o con default constante:
--      sólo catálogo, sin reescribir la tabla.
--   D) customer_memberships: una fila por membresía del cliente (pack,
--      estado active | paused | expired | cancelled, current_period_end =
--      pagado hasta). Lectura por RLS (customers.view), escritura sólo por
--      los triggers y las RPC de este archivo (SECURITY DEFINER), auditada.
--   E) _membership_on_credit_insert (BEFORE INSERT en customer_pack_credits):
--      la venta de un pack con período crea la membresía (primer período) o
--      la renueva (un período más desde el fin del pagado, nunca desde hoy).
--      El saldo de cada período es un crédito propio: sessions_total =
--      sessions_per_period, valid_from = inicio del período, expires_at = fin.
--      Sin arrastre entre períodos: el límite por período es exacto.
--   F) _membership_credit_guard (BEFORE UPDATE en customer_pack_credits):
--      consumir una sesión exige membresía activa y período empezado; el
--      ilimitado mantiene sessions_total = sessions_used + 1 (create_sale
--      nunca ve "sin saldo"). Desde el Data API no se tocan los campos de la
--      membresía ni el vencimiento de sus créditos.
--   G) membership_set_status(p_membership_id, p_action, p_reason): pausar,
--      reanudar y cancelar (customers.edit, feature, auditada, idempotente).
--      Reanudar corre el fin del período y el de sus créditos los días
--      locales que estuvo pausada.
--   H) memberships_expire_tick(p_limit) (service_role) + pg_cron diario
--      'memberships-expire-daily' (03:10 UTC = 00:10 Argentina): vence las
--      membresías cuyo período terminó, audita y avisa al dueño y al
--      encargado (notifications, una por negocio y corrida).
--   I) customer_pack_credits(p_customer_id, p_only_available) suma los datos
--      de la membresía y no ofrece un crédito de un período que no empezó o
--      de una membresía no activa.
--
-- Fechas: el período se calcula en días LOCALES de la sucursal de la venta
-- (stores.timezone; por defecto America/Argentina/Buenos_Aires) y termina a
-- la medianoche local. Fin del período n = ancla + n meses (o 7·n días) + días
-- pausada: sin deriva (31/1 → 28/2 → 31/3).
--
-- RLS: tenant_id = (select current_tenant_id()) con customers.view, o
-- (select internal_scope()) (ADR-052; nunca is_internal()). Sólo SELECT para
-- authenticated; anon nada.
--
-- Funciones redefinidas (copiadas de su última definición, marcadas PRD-29):
--   · customer_pack_credits(uuid, boolean) ← 20260608560000_service_packs.sql
--     (única definición).
-- No se recrea create_sale.
--
-- Locks: ADD COLUMN nullable / default constante (catálogo), ADD CONSTRAINT
-- CHECK en service_packs (tabla chica; las filas vivas tienen period NULL),
-- tabla e índices nuevos, triggers nuevos.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Feature de plan
-- -----------------------------------------------------------------------------
insert into features (key, label, description, grupo, is_basic, sort) values
  ('membresias', 'Membresías prepagas',
   'Packs con período (mensual o semanal): el cliente paga el período en el POS y tiene sesiones (o ilimitadas) hasta que termina; renovar suma un período, se puede pausar y vence solo',
   'ventas', false, 37)
on conflict (key) do update
  set label = excluded.label,
      description = excluded.description,
      grupo = excluded.grupo,
      is_basic = false;

update plans p
set limits = jsonb_set(
  coalesce(p.limits, '{}'::jsonb), '{modules}',
  coalesce(p.limits -> 'modules', '{}'::jsonb)
    || jsonb_build_object('membresias',
         case when p.key in ('pro', 'business', 'enterprise') then true
              when p.key = 'start' then false
              else coalesce((p.limits -> 'modules' ->> 'promociones')::boolean, false) end), true)
where p.tenant_id is null
  and not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'membresias');

-- -----------------------------------------------------------------------------
-- B) service_packs: período
-- -----------------------------------------------------------------------------
alter table service_packs add column if not exists period text;
alter table service_packs add column if not exists sessions_per_period int;
alter table service_packs add column if not exists renewable boolean not null default true;

alter table service_packs drop constraint if exists service_packs_period_check;
alter table service_packs add constraint service_packs_period_check
  check (period is null or period in ('month', 'week'));
alter table service_packs drop constraint if exists service_packs_membership_shape_check;
alter table service_packs add constraint service_packs_membership_shape_check
  check ((sessions_per_period is null or sessions_per_period > 0)
         and (period is not null or sessions_per_period is null)
         -- La membresía dura su período: no lleva vigencia en días.
         and (period is null or validity_days is null));

comment on column service_packs.period is
  'PRD-29 (ADR-339): NULL = pack clásico; month | week = membresía (cada venta paga un período).';
comment on column service_packs.sessions_per_period is
  'PRD-29 (ADR-339): sesiones por período de la membresía; NULL = ilimitadas. Sólo con period.';
comment on column service_packs.renewable is
  'PRD-29 (ADR-339): false = no se puede volver a vender mientras la membresía está vigente.';

-- -----------------------------------------------------------------------------
-- D) customer_memberships
-- -----------------------------------------------------------------------------
create table if not exists customer_memberships (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants(id) on delete cascade,
  customer_id         uuid not null references customers(id) on delete cascade,
  pack_id             uuid references service_packs(id) on delete set null,
  -- Snapshot al crear (estable aunque el pack cambie o se borre).
  pack_name           text not null,
  period              text not null check (period in ('month', 'week')),
  status              text not null default 'active'
                        check (status in ('active', 'paused', 'expired', 'cancelled')),
  -- Zona de la sucursal de la primera venta: todas las fechas locales salen de acá.
  timezone            text not null default 'America/Argentina/Buenos_Aires',
  -- Día local del alta: fin del período n = anchor + n períodos + pause_days.
  anchor_date         date not null,
  periods_count       int not null default 1 check (periods_count >= 1),
  pause_days          int not null default 0 check (pause_days >= 0),
  started_at          timestamptz not null default now(),
  -- Pagado hasta (exclusivo, medianoche local).
  current_period_end  timestamptz not null,
  paused_at           timestamptz,
  expired_at          timestamptz,
  cancelled_at        timestamptz,
  status_reason       text check (status_reason is null or char_length(status_reason) <= 300),
  last_sale_id        uuid references sales(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  created_by          uuid references public.users(id) default auth.uid(),
  deleted_at          timestamptz,
  constraint customer_memberships_paused_at check ((status = 'paused') = (paused_at is not null))
);

comment on table customer_memberships is
  'PRD-29 (ADR-339): membresía prepaga de un cliente sobre un pack con período. La escriben sólo los triggers de customer_pack_credits y membership_set_status / memberships_expire_tick.';

-- Una sola membresía vigente (activa o pausada) por cliente y pack.
create unique index if not exists customer_memberships_open_uidx
  on customer_memberships (tenant_id, customer_id, pack_id)
  where status in ('active', 'paused') and deleted_at is null;
create index if not exists customer_memberships_customer_idx
  on customer_memberships (tenant_id, customer_id);
create index if not exists customer_memberships_due_idx
  on customer_memberships (current_period_end)
  where status = 'active' and deleted_at is null;
create index if not exists customer_memberships_customer_id_fk_idx on customer_memberships (customer_id);
create index if not exists customer_memberships_pack_id_fk_idx on customer_memberships (pack_id);
create index if not exists customer_memberships_last_sale_id_fk_idx on customer_memberships (last_sale_id);
create index if not exists customer_memberships_created_by_fk_idx on customer_memberships (created_by);

drop trigger if exists set_updated_at_customer_memberships on customer_memberships;
create trigger set_updated_at_customer_memberships
  before update on customer_memberships
  for each row execute function set_updated_at();

drop trigger if exists audit_customer_memberships on customer_memberships;
create trigger audit_customer_memberships
  after insert or update or delete on customer_memberships
  for each row execute function write_audit_log();

alter table customer_memberships enable row level security;
drop policy if exists customer_memberships_select on customer_memberships;
create policy customer_memberships_select on customer_memberships
  for select using ((tenant_id = (select current_tenant_id())
                     and (select has_capability('customers.view')))
                    or (select internal_scope()));
-- Igual que el resto de los datos de clientes (20261230100000_logistica_l2_flota):
-- el Repartidor no los lee.
drop policy if exists customer_memberships_driver_scope on customer_memberships;
create policy customer_memberships_driver_scope on customer_memberships
  as restrictive for select to authenticated using (not (select is_driver_member()));

revoke all on customer_memberships from anon, authenticated;
grant select on customer_memberships to authenticated;

-- -----------------------------------------------------------------------------
-- C) customer_pack_credits: datos de la membresía
-- -----------------------------------------------------------------------------
alter table customer_pack_credits add column if not exists membership_id uuid
  references customer_memberships(id) on delete set null;
alter table customer_pack_credits add column if not exists valid_from timestamptz;
alter table customer_pack_credits add column if not exists unlimited boolean not null default false;

create index if not exists customer_pack_credits_membership_id_fk_idx
  on customer_pack_credits (membership_id) where membership_id is not null;

comment on column customer_pack_credits.membership_id is
  'PRD-29 (ADR-339): crédito de un período de membresía (NULL = pack clásico).';
comment on column customer_pack_credits.valid_from is
  'PRD-29 (ADR-339): inicio del período (una renovación anticipada no se consume antes). NULL = desde el alta.';
comment on column customer_pack_credits.unlimited is
  'PRD-29 (ADR-339): membresía ilimitada; sessions_total acompaña a sessions_used + 1.';

-- -----------------------------------------------------------------------------
-- Helpers de fechas
-- -----------------------------------------------------------------------------
-- Zona válida o la de Argentina.
create or replace function _membership_tz(p_tz text)
returns text
language sql
stable
set search_path = public, pg_temp
as $$
  select case when p_tz is not null and exists (select 1 from pg_timezone_names where name = p_tz)
              then p_tz else 'America/Argentina/Buenos_Aires' end;
$$;
revoke all on function _membership_tz(text) from public, anon, authenticated;

-- Fin (exclusivo) del período n: medianoche local de anchor + n períodos + pausa.
create or replace function _membership_period_end(p_anchor date, p_period text, p_periods int, p_pause_days int, p_tz text)
returns timestamptz
language sql
stable
set search_path = public, pg_temp
as $$
  select ((case p_period
             when 'week' then p_anchor + 7 * p_periods
             else (p_anchor + make_interval(months => p_periods))::date
           end) + coalesce(p_pause_days, 0))::timestamp at time zone p_tz;
$$;
revoke all on function _membership_period_end(date, text, int, int, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- B2) Gating del pack con período
-- -----------------------------------------------------------------------------
create or replace function _service_pack_membership_gate()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.period is not null
     and (tg_op = 'INSERT'
          or old.period is distinct from new.period
          or old.sessions_per_period is distinct from new.sessions_per_period
          or old.renewable is distinct from new.renewable)
     and not tenant_has_feature_for(new.tenant_id, 'membresias') then
    raise exception 'feature_not_in_plan: membresias';
  end if;
  return new;
end;
$$;
revoke all on function _service_pack_membership_gate() from public, anon, authenticated;

drop trigger if exists service_packs_membership_gate on service_packs;
create trigger service_packs_membership_gate
  before insert or update on service_packs
  for each row execute function _service_pack_membership_gate();

-- -----------------------------------------------------------------------------
-- E) Venta de la membresía: crea o renueva el período
-- -----------------------------------------------------------------------------
create or replace function _membership_on_credit_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_pk    service_packs%rowtype;
  v_m     customer_memberships%rowtype;
  v_tz    text;
  v_from  timestamptz;
  v_end   timestamptz;
  v_sale  record;
begin
  -- Nadie marca un crédito como de membresía a mano: sale del pack.
  new.membership_id := null;
  new.unlimited := false;

  if new.pack_id is null then
    return new;
  end if;
  select * into v_pk from service_packs where id = new.pack_id and tenant_id = new.tenant_id;
  if not found or v_pk.period is null then
    return new;  -- pack clásico: igual que antes de PRD-29.
  end if;

  if not tenant_has_feature_for(new.tenant_id, 'membresias') then
    raise exception 'feature_not_in_plan: membresias';
  end if;
  if not exists (select 1 from customers c where c.id = new.customer_id and c.tenant_id = new.tenant_id) then
    raise exception 'customer_not_found';
  end if;
  -- Una membresía siempre se paga: el crédito sale de una venta del cliente.
  select s.id, s.store_id, s.customer_id, s.status into v_sale
    from sales s where s.id = new.sale_id and s.tenant_id = new.tenant_id;
  if not found then
    raise exception 'membership_needs_sale';
  end if;
  if v_sale.customer_id is distinct from new.customer_id or v_sale.status <> 'completed' then
    raise exception 'membership_needs_sale';
  end if;

  -- Serializa ventas simultáneas de la misma membresía (también la primera,
  -- cuando todavía no hay fila que bloquear).
  perform pg_advisory_xact_lock(hashtext('membership:' || new.tenant_id::text || ':'
                                         || new.customer_id::text || ':' || new.pack_id::text));

  select * into v_m from customer_memberships
   where tenant_id = new.tenant_id and customer_id = new.customer_id and pack_id = new.pack_id
     and status in ('active', 'paused') and deleted_at is null
   for update;

  -- Activa con el período ya terminado (el cron todavía no pasó): vence ahora
  -- y la venta abre una membresía nueva.
  if found and v_m.status = 'active' and v_m.current_period_end <= now() then
    update customer_memberships set status = 'expired', expired_at = now() where id = v_m.id;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
    values (new.tenant_id, auth.uid(), 'customer_memberships', v_m.id, 'membership_expired',
            jsonb_build_object('status', 'active', 'current_period_end', v_m.current_period_end),
            jsonb_build_object('status', 'expired', 'source', 'sale', 'sale_id', new.sale_id));
    v_m := null;
  end if;

  if v_m.id is not null then
    if not v_pk.renewable then
      raise exception 'membership_not_renewable';
    end if;
    -- Renovación: un período más desde el fin del pagado.
    v_from := v_m.current_period_end;
    v_end := _membership_period_end(v_m.anchor_date, v_m.period, v_m.periods_count + 1, v_m.pause_days, v_m.timezone);
    update customer_memberships
       set periods_count = periods_count + 1,
           current_period_end = v_end,
           last_sale_id = new.sale_id
     where id = v_m.id;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
    values (new.tenant_id, auth.uid(), 'customer_memberships', v_m.id, 'membership_renewed',
            jsonb_build_object('periods_count', v_m.periods_count, 'current_period_end', v_m.current_period_end),
            jsonb_build_object('periods_count', v_m.periods_count + 1, 'current_period_end', v_end,
                               'sale_id', new.sale_id));
  else
    select _membership_tz(st.timezone) into v_tz from stores st where st.id = v_sale.store_id;
    v_tz := _membership_tz(v_tz);
    v_from := now();
    v_end := _membership_period_end((now() at time zone v_tz)::date, v_pk.period, 1, 0, v_tz);
    insert into customer_memberships (
      tenant_id, customer_id, pack_id, pack_name, period, status, timezone,
      anchor_date, periods_count, pause_days, started_at, current_period_end, last_sale_id)
    values (
      new.tenant_id, new.customer_id, v_pk.id, v_pk.name, v_pk.period, 'active', v_tz,
      (now() at time zone v_tz)::date, 1, 0, now(), v_end, new.sale_id)
    returning * into v_m;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (new.tenant_id, auth.uid(), 'customer_memberships', v_m.id, 'membership_started',
            jsonb_build_object('pack_id', v_pk.id, 'period', v_pk.period, 'current_period_end', v_end,
                               'sessions_per_period', v_pk.sessions_per_period, 'sale_id', new.sale_id));
  end if;

  -- El crédito es el saldo de ESTE período.
  new.membership_id := v_m.id;
  new.valid_from := v_from;
  new.expires_at := v_end;
  new.unlimited := v_pk.sessions_per_period is null;
  new.sessions_total := coalesce(v_pk.sessions_per_period, 1);
  new.sessions_used := 0;
  return new;
end;
$$;
revoke all on function _membership_on_credit_insert() from public, anon, authenticated;

drop trigger if exists customer_pack_credits_membership on customer_pack_credits;
create trigger customer_pack_credits_membership
  before insert on customer_pack_credits
  for each row execute function _membership_on_credit_insert();

-- -----------------------------------------------------------------------------
-- F) Consumo: membresía activa, período empezado, ilimitado
-- -----------------------------------------------------------------------------
create or replace function _membership_credit_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
begin
  if old.membership_id is null and new.membership_id is null then
    return new;  -- pack clásico.
  end if;

  -- Desde el Data API (cliente) no se tocan los datos de la membresía ni el
  -- vencimiento: sólo create_sale suma sessions_used. Las funciones de este
  -- archivo marcan ninja.membership_write.
  if coalesce(auth.role(), '') in ('authenticated', 'anon')
     and coalesce(current_setting('ninja.membership_write', true), '') <> 'on'
     and (new.membership_id is distinct from old.membership_id
          or new.unlimited is distinct from old.unlimited
          or new.valid_from is distinct from old.valid_from
          or new.expires_at is distinct from old.expires_at
          or new.sessions_total is distinct from old.sessions_total
          or new.customer_id is distinct from old.customer_id
          or new.pack_id is distinct from old.pack_id
          or new.sessions_used < old.sessions_used) then
    raise exception 'membership_credit_locked';
  end if;

  if new.sessions_used > old.sessions_used then
    -- FOR SHARE: una pausa / cancelación en curso espera a este consumo (y al revés).
    select m.status into v_status from customer_memberships m where m.id = new.membership_id for share;
    if v_status is distinct from 'active' then
      raise exception 'membership_not_active';
    end if;
    if new.valid_from is not null and new.valid_from > now() then
      raise exception 'membership_period_not_started';
    end if;
    if new.unlimited then
      new.sessions_total := greatest(old.sessions_total, new.sessions_used + 1);
    end if;
  end if;
  return new;
end;
$$;
revoke all on function _membership_credit_guard() from public, anon, authenticated;

drop trigger if exists customer_pack_credits_membership_guard on customer_pack_credits;
create trigger customer_pack_credits_membership_guard
  before update on customer_pack_credits
  for each row execute function _membership_credit_guard();

-- -----------------------------------------------------------------------------
-- G) Pausar / reanudar / cancelar
-- -----------------------------------------------------------------------------
create or replace function membership_set_status(p_membership_id uuid, p_action text, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_action text := lower(btrim(coalesce(p_action, '')));
  v_reason text := left(nullif(btrim(coalesce(p_reason, '')), ''), 300);
  v_m      customer_memberships%rowtype;
  v_new    customer_memberships%rowtype;
  v_target text;
  v_days   int := 0;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if not coalesce(has_active_capability('customers.edit'), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'membresias') then
    raise exception 'feature_not_in_plan: membresias';
  end if;
  if v_action not in ('pause', 'resume', 'cancel') then raise exception 'invalid_action'; end if;

  -- Mismo orden de locks que el consumo en create_sale (crédito → membresía):
  -- una reanudación y un consumo simultáneos se esperan, no se traban.
  perform 1 from customer_pack_credits c
   where c.membership_id = p_membership_id and c.tenant_id = v_tenant
   for update;

  select * into v_m from customer_memberships
   where id = p_membership_id and tenant_id = v_tenant and deleted_at is null
   for update;
  if not found then raise exception 'membership_not_found'; end if;

  v_target := case v_action when 'pause' then 'paused' when 'resume' then 'active' else 'cancelled' end;
  -- Idempotente: pedir el estado que ya tiene no cambia nada ni audita.
  if v_m.status = v_target then
    return jsonb_build_object('changed', false, 'membership', to_jsonb(v_m) - 'tenant_id');
  end if;

  if v_action = 'pause' then
    if v_m.status <> 'active' then raise exception 'membership_not_active'; end if;
    if v_m.current_period_end <= now() then raise exception 'membership_expired'; end if;
    update customer_memberships
       set status = 'paused', paused_at = now(), status_reason = v_reason
     where id = v_m.id
    returning * into v_new;
  elsif v_action = 'resume' then
    if v_m.status <> 'paused' then raise exception 'membership_not_paused'; end if;
    -- Días LOCALES pausada (pausar y reanudar el mismo día no corre nada).
    v_days := greatest(((now() at time zone v_m.timezone)::date
                        - (v_m.paused_at at time zone v_m.timezone)::date), 0);
    update customer_memberships
       set status = 'active', paused_at = null, status_reason = v_reason,
           pause_days = pause_days + v_days,
           current_period_end = _membership_period_end(anchor_date, period, periods_count,
                                                       pause_days + v_days, timezone)
     where id = v_m.id
    returning * into v_new;
    if v_days > 0 then
      -- Los créditos que seguían vigentes al pausar se corren los mismos días
      -- (en fecha local). El período en curso conserva su inicio.
      perform set_config('ninja.membership_write', 'on', true);
      update customer_pack_credits c
         set expires_at = ((c.expires_at at time zone v_m.timezone) + make_interval(days => v_days))
                            at time zone v_m.timezone,
             valid_from = case when c.valid_from > v_m.paused_at
                               then ((c.valid_from at time zone v_m.timezone) + make_interval(days => v_days))
                                      at time zone v_m.timezone
                               else c.valid_from end
       where c.membership_id = v_m.id and c.tenant_id = v_tenant
         and c.expires_at > v_m.paused_at;
      perform set_config('ninja.membership_write', '', true);
    end if;
  else
    if v_m.status not in ('active', 'paused') then raise exception 'membership_closed'; end if;
    update customer_memberships
       set status = 'cancelled', cancelled_at = now(), paused_at = null, status_reason = v_reason
     where id = v_m.id
    returning * into v_new;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'customer_memberships', v_m.id,
          case v_action when 'pause' then 'membership_paused'
                        when 'resume' then 'membership_resumed'
                        else 'membership_cancelled' end,
          jsonb_build_object('status', v_m.status, 'current_period_end', v_m.current_period_end),
          jsonb_build_object('status', v_new.status, 'current_period_end', v_new.current_period_end,
                             'shifted_days', v_days, 'reason', v_reason));

  return jsonb_build_object('changed', true, 'shifted_days', v_days, 'membership', to_jsonb(v_new) - 'tenant_id');
end;
$$;
revoke all on function membership_set_status(uuid, text, text) from public, anon;
grant execute on function membership_set_status(uuid, text, text) to authenticated;

-- -----------------------------------------------------------------------------
-- H) Vencimiento diario + aviso al dueño (service_role / pg_cron)
-- -----------------------------------------------------------------------------
create or replace function memberships_expire_tick(p_limit int default 5000)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_expired int := 0;
  v_tenants int := 0;
begin
  -- Dos corridas a la vez no compiten: la segunda sale sin hacer nada.
  if not pg_try_advisory_xact_lock(hashtext('memberships_expire_tick')) then
    return jsonb_build_object('expired', 0, 'tenants', 0, 'busy', true);
  end if;

  with due as (
    select m.id
      from customer_memberships m
     where m.status = 'active' and m.deleted_at is null and m.current_period_end <= now()
     order by m.current_period_end
     limit least(greatest(coalesce(p_limit, 5000), 1), 20000)
     for update skip locked
  ), upd as (
    update customer_memberships m
       set status = 'expired', expired_at = now()
      from due
     where m.id = due.id and m.status = 'active'
    returning m.id, m.tenant_id, m.customer_id, m.pack_name, m.current_period_end
  ), aud as (
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
    select u.tenant_id, null, 'customer_memberships', u.id, 'membership_expired',
           jsonb_build_object('status', 'active', 'current_period_end', u.current_period_end),
           jsonb_build_object('status', 'expired', 'source', 'cron')
      from upd u
    returning 1
  ), per_tenant as (
    select u.tenant_id, count(*)::int as n,
           array_to_string((array_agg(coalesce(nullif(btrim(c.name), ''), 'Cliente') || ' (' || u.pack_name || ')'
                                      order by c.name))[1:5], ', ') as names
      from upd u
      left join customers c on c.id = u.customer_id
     group by u.tenant_id
  ), notif as (
    insert into notifications (target_tenant_id, target_role, type, severity, title, body,
                               action_label, action_url, expires_at)
    select pt.tenant_id, r.role, 'alertas', 'warning',
           case when pt.n = 1 then 'Venció 1 membresía' else 'Vencieron ' || pt.n || ' membresías' end,
           left(pt.names || case when pt.n > 5 then ' y ' || (pt.n - 5) || ' más' else '' end
                || '. Se renuevan vendiendo el pack de nuevo en el POS.', 600),
           'Ver clientes', '/clientes', now() + interval '14 days'
      from per_tenant pt
     cross join unnest(array['owner', 'manager']) as r(role)
     where tenant_has_feature_for(pt.tenant_id, 'membresias')
    returning 1
  )
  -- Los INSERT de aud y notif corren siempre (Postgres ejecuta todo WITH que
  -- modifica datos, lo lea o no la consulta principal).
  select (select count(*) from upd)::int, (select count(*) from per_tenant)::int
    into v_expired, v_tenants;

  return jsonb_build_object('expired', coalesce(v_expired, 0), 'tenants', coalesce(v_tenants, 0));
end;
$$;
revoke all on function memberships_expire_tick(int) from public, anon, authenticated;
grant execute on function memberships_expire_tick(int) to service_role;

-- pg_cron: todos los días 03:10 UTC (00:10 Argentina, apenas terminó el día
-- local en que vencen). Sin pg_cron (local, CI) se omite.
do $cron$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron no disponible; se omite el vencimiento de membresías.';
    return;
  end if;
  if exists (select 1 from cron.job where jobname = 'memberships-expire-daily') then
    perform cron.unschedule('memberships-expire-daily');
  end if;
  perform cron.schedule('memberships-expire-daily', '10 3 * * *', $$select public.memberships_expire_tick(5000)$$);
end
$cron$;

-- -----------------------------------------------------------------------------
-- I) customer_pack_credits(): copia de 20260608560000_service_packs.sql + PRD-29
-- -----------------------------------------------------------------------------
create or replace function public.customer_pack_credits(
  p_customer_id uuid,
  p_only_available boolean default false
)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_tenant uuid := current_tenant_id();
begin
  if v_tenant is null then
    raise exception 'no_tenant';
  end if;
  if not exists (
    select 1 from tenant_users
     where tenant_id = v_tenant and user_id = auth.uid() and status = 'active'
  ) then
    raise exception 'forbidden';
  end if;

  return (
    select coalesce(jsonb_agg(j order by ord_exp, ord_created), '[]'::jsonb) from (
      select jsonb_build_object(
               'id', c.id,
               'pack_id', c.pack_id,
               'pack_name', c.pack_name,
               'product_id', c.product_id,
               'sessions_total', c.sessions_total,
               'sessions_used', c.sessions_used,
               'sessions_left', c.sessions_total - c.sessions_used,
               'expires_at', c.expires_at,
               'expired', (c.expires_at is not null and c.expires_at < now()),
               'sale_id', c.sale_id,
               'created_at', c.created_at,
               -- PRD-29: datos de la membresía (NULL en un pack clásico).
               'membership_id', c.membership_id,
               'membership_status', m.status,
               'unlimited', c.unlimited,
               'valid_from', c.valid_from,
               'not_started', (c.valid_from is not null and c.valid_from > now())
             ) as j,
             coalesce(c.expires_at, 'infinity'::timestamptz) as ord_exp,
             c.created_at as ord_created
      from customer_pack_credits c
      left join customer_memberships m on m.id = c.membership_id  -- PRD-29
      where c.tenant_id = v_tenant
        and c.customer_id = p_customer_id
        and (
          not p_only_available
          or (c.sessions_used < c.sessions_total
              and (c.expires_at is null or c.expires_at >= now())
              -- PRD-29: período empezado y membresía activa.
              and (c.valid_from is null or c.valid_from <= now())
              and (c.membership_id is null or m.status = 'active'))
        )
    ) t
  );
end;
$function$;

revoke all on function public.customer_pack_credits(uuid, boolean) from public, anon;
grant execute on function public.customer_pack_credits(uuid, boolean) to authenticated;
