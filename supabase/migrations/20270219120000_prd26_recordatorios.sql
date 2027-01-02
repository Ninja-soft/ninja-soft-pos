-- =============================================================================
-- 20270219120000_prd26_recordatorios  (PRD-26 · H40 / F12, ADR-337)
--
-- Recordatorios automáticos por email a los clientes del negocio: turnos
-- (horas antes), cumpleaños y "te extrañamos" (días sin comprar). Este PR es
-- el MOTOR; la pantalla de configuración es PRD-27 y WhatsApp es PRD-28.
--
--   A) Flag `reminders_engine` (feature_flags, per_tenant, default false): el
--      motor no encola ni manda nada para un negocio sin el flag prendido desde
--      internal. Key distinta de la feature de plan: tenant_has_feature_for
--      toma como override los flags cuya key coincide con la feature.
--   B) Feature `recordatorios_auto` OPTIONAL (is_basic=false, grupo clientes),
--      desde Pro en plans.limits.modules (pro, business, enterprise; start no;
--      los demás planes globales copian `promociones`). Gating real en
--      reminders_tick, reminders_claim y reminder_settings_save.
--   C) customers.reminders_opt_out (+ _at): el cliente que se dio de baja no
--      recibe más recordatorios. Default constante: sólo catálogo, sin
--      reescribir la tabla.
--   D) system_emails_kind_check suma reminder_appointment, reminder_birthday y
--      reminder_winback (definición previa: 20270114100000_h162_alertas).
--      process_pending_emails sólo despacha kind 'system': estas filas las
--      manda la Edge reminders_email con el email del negocio.
--   E) reminder_settings: una fila por negocio (apagado por defecto), lectura
--      del negocio, escritura sólo por reminder_settings_save (dueño o
--      encargado, auditado).
--   F) reminder_log: una fila por recordatorio con índice único
--      (tenant, cliente, tipo, referencia) → el mismo recordatorio no se encola
--      dos veces aunque el cron se repita o corra en paralelo. Guarda el estado
--      del envío (queued → sending → sent | failed | skipped) y el hash del
--      token del link de baja.
--   G) reminders_tick(p_limit) (service_role): encola lo que corresponde
--      ahora, en hora de Argentina, con tope diario por negocio.
--   H) reminders_claim / reminders_mark (service_role): la Edge toma lotes con
--      FOR UPDATE SKIP LOCKED y marca el resultado. A lo sumo un envío por
--      recordatorio: un envío interrumpido o fallado no se reintenta.
--   I) reminders_unsubscribe(p_token) (anon): link de baja del email, con
--      rate limit por IP y por token, auditado.
--   J) pg_cron `reminders-email` cada 15 minutos → Edge reminders_email (URL y
--      headers desde platform_secrets.internal_cron, OPS-61). Sin pg_cron o
--      pg_net (stack local, CI) se omite.
--
-- RLS: tenant_id = (select current_tenant_id()) o (select internal_scope())
-- (ADR-052; nunca is_internal()). El log además exige customers.view.
-- Sólo SELECT para authenticated; anon nada.
--
-- No se redefine ninguna función existente. Se reemplaza un CHECK de
-- system_emails (ver D).
--
-- Locks: ADD COLUMN con default constante en customers (catálogo), DROP/ADD de
-- un CHECK en system_emails (valida la tabla con lock breve), tablas nuevas.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Flag de rollout
-- -----------------------------------------------------------------------------
insert into feature_flags (key, description, default_enabled)
values ('reminders_engine',
        '[per_tenant] Recordatorios automáticos por email (PRD-26): turnos, cumpleaños y te extrañamos. Apagado hasta validar con negocios reales.',
        false)
on conflict (key) do nothing;

create or replace function _reminders_flag_on(p_tenant uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select tff.enabled from tenant_feature_flags tff
       join feature_flags ff on ff.id = tff.feature_flag_id
      where tff.tenant_id = p_tenant and ff.key = 'reminders_engine'
      limit 1),
    (select ff.default_enabled from feature_flags ff where ff.key = 'reminders_engine'),
    false
  );
$$;
revoke all on function _reminders_flag_on(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- B) Feature de plan
-- -----------------------------------------------------------------------------
insert into features (key, label, description, grupo, is_basic, sort) values
  ('recordatorios_auto', 'Recordatorios automáticos por email',
   'Emails automáticos a los clientes: recordatorio del turno unas horas antes, saludo de cumpleaños y "te extrañamos" a quien hace tiempo no compra, con el email del negocio y link de baja',
   'clientes', false, 136)
on conflict (key) do update
  set label = excluded.label,
      description = excluded.description,
      grupo = excluded.grupo,
      is_basic = false;

update plans p
set limits = jsonb_set(
  coalesce(p.limits, '{}'::jsonb), '{modules}',
  coalesce(p.limits -> 'modules', '{}'::jsonb)
    || jsonb_build_object('recordatorios_auto',
         case when p.key in ('pro', 'business', 'enterprise') then true
              when p.key = 'start' then false
              else coalesce((p.limits -> 'modules' ->> 'promociones')::boolean, false) end), true)
where p.tenant_id is null
  and not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'recordatorios_auto');

-- -----------------------------------------------------------------------------
-- C) Baja del cliente
-- -----------------------------------------------------------------------------
alter table customers add column if not exists reminders_opt_out boolean not null default false;
alter table customers add column if not exists reminders_opt_out_at timestamptz;

comment on column customers.reminders_opt_out is
  'PRD-26 (ADR-337): el cliente no recibe recordatorios automáticos (link de baja del email o marcado por el negocio).';

-- -----------------------------------------------------------------------------
-- D) Tipos de email (copia de 20270114100000_h162_alertas + PRD-26)
-- -----------------------------------------------------------------------------
alter table system_emails drop constraint if exists system_emails_kind_check;
alter table system_emails add constraint system_emails_kind_check
  check (kind in ('system', 'receipt', 'smtp_test', 'password_recovery', 'account_reminder',
                  'account_statement', 'payment_link', 'quote', 'alerts_digest',
                  'reminder_appointment', 'reminder_birthday', 'reminder_winback'));  -- PRD-26

-- -----------------------------------------------------------------------------
-- E) Configuración por negocio
-- -----------------------------------------------------------------------------
create table if not exists reminder_settings (
  tenant_id                uuid primary key references tenants(id) on delete cascade,
  enabled                  boolean not null default false,
  appointments_enabled     boolean not null default true,
  appointment_hours_before int not null default 24 check (appointment_hours_before between 1 and 168),
  birthdays_enabled        boolean not null default true,
  -- Hora local (Argentina) desde la que salen cumpleaños y "te extrañamos".
  send_hour                int not null default 10 check (send_hour between 0 and 23),
  winback_enabled          boolean not null default false,
  winback_days             int not null default 60 check (winback_days between 7 and 365),
  -- Tope de recordatorios por día (Argentina) del negocio.
  daily_cap                int not null default 200 check (daily_cap between 1 and 2000),
  -- {appointment|birthday|winback: {subject, body}}; lo que falta usa el default.
  templates                jsonb not null default '{}'::jsonb check (jsonb_typeof(templates) = 'object'),
  updated_at               timestamptz not null default now(),
  updated_by               uuid
);

comment on table reminder_settings is
  'PRD-26 (ADR-337): recordatorios automáticos por email del negocio. Se escribe sólo con reminder_settings_save.';

drop trigger if exists set_updated_at_reminder_settings on reminder_settings;
create trigger set_updated_at_reminder_settings
  before update on reminder_settings
  for each row execute function set_updated_at();

alter table reminder_settings enable row level security;
drop policy if exists reminder_settings_select on reminder_settings;
create policy reminder_settings_select on reminder_settings
  for select using (tenant_id = (select current_tenant_id()) or (select internal_scope()));

revoke all on reminder_settings from anon, authenticated;
grant select on reminder_settings to authenticated;

-- -----------------------------------------------------------------------------
-- F) Bitácora e idempotencia
-- -----------------------------------------------------------------------------
create table if not exists reminder_log (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id) on delete cascade,
  customer_id     uuid not null references customers(id) on delete cascade,
  kind            text not null check (kind in ('appointment', 'birthday', 'winback')),
  -- appt:<turno>:<inicio epoch> | birthday:<año> | winback:<última venta>
  ref_key         text not null check (char_length(ref_key) between 1 and 120),
  ref_id          uuid,
  recipient       text not null,
  status          text not null default 'queued'
                    check (status in ('queued', 'sending', 'sent', 'failed', 'skipped')),
  skip_reason     text,
  error           text,
  attempts        int not null default 0,
  claimed_at      timestamptz,
  system_email_id uuid references system_emails(id) on delete set null,
  -- sha256 del token del link de baja de ESTE email (el token no se guarda).
  unsub_hash      text unique,
  created_at      timestamptz not null default now(),
  sent_at         timestamptz
);

comment on table reminder_log is
  'PRD-26 (ADR-337): un recordatorio por (negocio, cliente, tipo, referencia). El índice único impide encolar dos veces; status sigue el envío.';

create unique index if not exists reminder_log_dedupe_uidx
  on reminder_log (tenant_id, customer_id, kind, ref_key);
create index if not exists reminder_log_customer_idx on reminder_log (customer_id);
create index if not exists reminder_log_system_email_idx on reminder_log (system_email_id);
create index if not exists reminder_log_tenant_created_idx on reminder_log (tenant_id, created_at desc);
create index if not exists reminder_log_pending_idx
  on reminder_log (status, created_at)
  where status in ('queued', 'sending');

alter table reminder_log enable row level security;
drop policy if exists reminder_log_select on reminder_log;
create policy reminder_log_select on reminder_log
  for select using ((tenant_id = (select current_tenant_id())
                     and (select has_capability('customers.view')))
                    or (select internal_scope()));

revoke all on reminder_log from anon, authenticated;
grant select on reminder_log to authenticated;

-- -----------------------------------------------------------------------------
-- G) Plantillas y render
-- -----------------------------------------------------------------------------
create or replace function _reminder_default_templates()
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'appointment', jsonb_build_object(
      'subject', 'Recordatorio de tu turno en {{negocio}}',
      'body', E'Hola {{cliente}}:\n\nTe recordamos tu turno de {{servicio}} el {{fecha}} a las {{hora}}{{con_profesional}}.\n\nSi no podés venir, avisanos así lo reprogramamos.\n\n{{negocio}}'),
    'birthday', jsonb_build_object(
      'subject', '¡Feliz cumpleaños, {{cliente}}!',
      'body', E'Hola {{cliente}}:\n\nTodo el equipo de {{negocio}} te desea un muy feliz cumpleaños. ¡Te esperamos para festejarlo!\n\n{{negocio}}'),
    'winback', jsonb_build_object(
      'subject', 'Te extrañamos en {{negocio}}',
      'body', E'Hola {{cliente}}:\n\nHace un tiempo que no te vemos por {{negocio}}. Cuando quieras, te esperamos.\n\n{{negocio}}')
  );
$$;
revoke all on function _reminder_default_templates() from public, anon, authenticated;

create or replace function _reminder_escape(p text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select replace(replace(replace(replace(replace(coalesce(p, ''),
    '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;'), '''', '&#39;');
$$;
revoke all on function _reminder_escape(text) from public, anon, authenticated;

-- Reemplaza {{var}} (con o sin espacios) por su valor.
create or replace function _reminder_fill(p_text text, p_vars jsonb, p_escape boolean)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v text := coalesce(p_text, '');
  k text;
  val text;
begin
  for k, val in select key, value from jsonb_each_text(coalesce(p_vars, '{}'::jsonb)) loop
    if p_escape then val := _reminder_escape(val); end if;
    v := replace(replace(v, '{{' || k || '}}', coalesce(val, '')), '{{ ' || k || ' }}', coalesce(val, ''));
  end loop;
  return v;
end;
$$;
revoke all on function _reminder_fill(text, jsonb, boolean) from public, anon, authenticated;

-- Asunto y HTML de un recordatorio. p_brand: {name, accent, logo_url}.
create or replace function _reminder_render(p_kind text, p_templates jsonb, p_vars jsonb, p_brand jsonb, p_unsub_url text)
returns table (subject text, html text)
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_tpl     jsonb := coalesce(p_templates -> p_kind, '{}'::jsonb);
  v_def     jsonb := _reminder_default_templates() -> p_kind;
  v_subject text := coalesce(nullif(btrim(v_tpl ->> 'subject'), ''), v_def ->> 'subject');
  v_body    text := coalesce(nullif(btrim(v_tpl ->> 'body'), ''), v_def ->> 'body');
  v_name    text := coalesce(nullif(btrim(p_brand ->> 'name'), ''), 'Tu negocio');
  v_accent  text := case when coalesce(p_brand ->> 'accent', '') ~ '^#[0-9a-fA-F]{6}$' then p_brand ->> 'accent' else '#111827' end;
  v_logo    text := nullif(btrim(coalesce(p_brand ->> 'logo_url', '')), '');
  v_inner   text;
begin
  -- Asunto: texto plano, sin saltos ni caracteres de control (viaja en headers).
  subject := left(btrim(regexp_replace(_reminder_fill(v_subject, p_vars, false), '[[:cntrl:]]+', ' ', 'g')), 200);
  -- Cuerpo: la plantilla se escapa entera y después se insertan los valores escapados.
  v_inner := replace(_reminder_fill(_reminder_escape(v_body), p_vars, true), E'\n', '<br>');
  html := '<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden">'
    || '<div style="background:' || v_accent || ';padding:20px;text-align:center">'
    || case when v_logo is not null and v_logo ~ '^https://'
            then '<img src="' || _reminder_escape(v_logo) || '" alt="' || _reminder_escape(v_name) || '" style="max-height:48px;display:inline-block">'
            else '' end
    || '<div style="color:#ffffff;font-size:16px;font-weight:bold;margin-top:8px">' || _reminder_escape(v_name) || '</div></div>'
    || '<div style="padding:24px;color:#111827;line-height:1.55;font-size:15px">' || v_inner || '</div>'
    || '<div style="padding:14px 24px;color:#6b7280;font-size:12px;border-top:1px solid #f1f5f9">'
    || 'Recibís este email porque sos cliente de ' || _reminder_escape(v_name) || '. '
    || '<a href="' || _reminder_escape(p_unsub_url) || '" style="color:#6b7280">No quiero recibir más recordatorios</a></div>'
    || '<div style="background:#09051C;padding:14px 12px;text-align:center;color:#9ca3af;font-size:11px">Enviado con NinjaPos</div>'
    || '</div>';
  return next;
end;
$$;
revoke all on function _reminder_render(text, jsonb, jsonb, jsonb, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- E2) Guardar la configuración (dueño o encargado, auditado)
-- -----------------------------------------------------------------------------
create or replace function reminder_settings_save(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_old    reminder_settings%rowtype;
  v_new    reminder_settings%rowtype;
  v_tpls   jsonb;
  v_k      text;
  v_t      jsonb;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if not coalesce(is_tenant_manager(), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'recordatorios_auto') then
    raise exception 'feature_not_in_plan: recordatorios_auto';
  end if;
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'invalid_settings'; end if;

  select * into v_old from reminder_settings where tenant_id = v_tenant for update;

  v_tpls := coalesce(v_old.templates, '{}'::jsonb);
  if p ? 'templates' then
    if jsonb_typeof(p -> 'templates') <> 'object' then raise exception 'invalid_templates'; end if;
    for v_k, v_t in select * from jsonb_each(p -> 'templates') loop
      if v_k not in ('appointment', 'birthday', 'winback') then raise exception 'invalid_templates'; end if;
      if jsonb_typeof(v_t) = 'null' then
        v_tpls := v_tpls - v_k;  -- vuelve al default
        continue;
      end if;
      if jsonb_typeof(v_t) <> 'object'
         or jsonb_typeof(coalesce(v_t -> 'subject', '""')) <> 'string'
         or jsonb_typeof(coalesce(v_t -> 'body', '""')) <> 'string'
         or char_length(btrim(coalesce(v_t ->> 'subject', ''))) not between 1 and 150
         or char_length(btrim(coalesce(v_t ->> 'body', ''))) not between 1 and 2000 then
        raise exception 'invalid_templates';
      end if;
      v_tpls := v_tpls || jsonb_build_object(v_k, jsonb_build_object(
        'subject', btrim(v_t ->> 'subject'), 'body', btrim(v_t ->> 'body')));
    end loop;
  end if;

  begin
    insert into reminder_settings as s (
      tenant_id, enabled, appointments_enabled, appointment_hours_before, birthdays_enabled, send_hour,
      winback_enabled, winback_days, daily_cap, templates, updated_by)
    values (
      v_tenant,
      coalesce((p ->> 'enabled')::boolean, v_old.enabled, false),
      coalesce((p ->> 'appointments_enabled')::boolean, v_old.appointments_enabled, true),
      coalesce((p ->> 'appointment_hours_before')::int, v_old.appointment_hours_before, 24),
      coalesce((p ->> 'birthdays_enabled')::boolean, v_old.birthdays_enabled, true),
      coalesce((p ->> 'send_hour')::int, v_old.send_hour, 10),
      coalesce((p ->> 'winback_enabled')::boolean, v_old.winback_enabled, false),
      coalesce((p ->> 'winback_days')::int, v_old.winback_days, 60),
      coalesce((p ->> 'daily_cap')::int, v_old.daily_cap, 200),
      v_tpls,
      auth.uid())
    on conflict (tenant_id) do update
      set enabled = excluded.enabled,
          appointments_enabled = excluded.appointments_enabled,
          appointment_hours_before = excluded.appointment_hours_before,
          birthdays_enabled = excluded.birthdays_enabled,
          send_hour = excluded.send_hour,
          winback_enabled = excluded.winback_enabled,
          winback_days = excluded.winback_days,
          daily_cap = excluded.daily_cap,
          templates = excluded.templates,
          updated_by = excluded.updated_by
    returning * into v_new;
  exception
    when check_violation then raise exception 'out_of_range';
    when invalid_text_representation or numeric_value_out_of_range then raise exception 'invalid_settings';
  end;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'reminder_settings', null,
          case when v_old.tenant_id is null then 'reminder_settings_created' else 'reminder_settings_updated' end,
          case when v_old.tenant_id is null then null else to_jsonb(v_old) - 'tenant_id' end,
          to_jsonb(v_new) - 'tenant_id');
  return to_jsonb(v_new) - 'tenant_id';
end;
$$;
revoke all on function reminder_settings_save(jsonb) from public, anon;
grant execute on function reminder_settings_save(jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- G2) reminders_tick: encola lo que corresponde ahora (service_role)
-- -----------------------------------------------------------------------------
create or replace function reminders_tick(p_limit int default 500)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tz        constant text := 'America/Argentina/Buenos_Aires';
  v_now       timestamptz := now();
  v_local     timestamp := now() at time zone 'America/Argentina/Buenos_Aires';
  v_today     date := (now() at time zone 'America/Argentina/Buenos_Aires')::date;
  v_day_start timestamptz := date_trunc('day', now() at time zone 'America/Argentina/Buenos_Aires') at time zone 'America/Argentina/Buenos_Aires';
  v_leap      boolean;
  v_left      int := least(greatest(coalesce(p_limit, 500), 0), 2000);
  v_s         reminder_settings%rowtype;
  v_used      int;
  v_room      int;
  v_total     int := 0;
  v_tenants   int := 0;
  v_brand     jsonb;
  v_token     text;
  v_log_id    uuid;
  v_mail_id   uuid;
  v_subject   text;
  v_html      text;
  r           record;
begin
  -- Dos corridas a la vez no compiten: la segunda sale sin hacer nada (el
  -- índice único igual frena cualquier duplicado).
  if not pg_try_advisory_xact_lock(hashtext('reminders_tick')) then
    return jsonb_build_object('queued', 0, 'tenants', 0, 'busy', true);
  end if;

  v_leap := extract(day from (make_date(extract(year from v_today)::int, 3, 1) - 1)) = 29;

  for v_s in select s.* from reminder_settings s where s.enabled order by s.tenant_id loop
    exit when v_left <= 0;
    continue when not _reminders_flag_on(v_s.tenant_id);
    continue when not tenant_has_feature_for(v_s.tenant_id, 'recordatorios_auto');
    continue when coalesce(subscription_blocked(v_s.tenant_id), false);
    -- Sin email del negocio no se encola (la Edge no manda con el de la plataforma).
    continue when not exists (
      select 1 from tenant_email_smtp m
       where m.tenant_id = v_s.tenant_id
         and (m.provider = 'ninjasoft' or coalesce(m.from_email, '') <> ''));

    -- Tope diario del negocio (día de Argentina; lo omitido no cuenta).
    select count(*) into v_used
      from reminder_log l
     where l.tenant_id = v_s.tenant_id and l.created_at >= v_day_start and l.status <> 'skipped';
    v_room := least(v_left, greatest(v_s.daily_cap - v_used, 0), 100);
    continue when v_room <= 0;

    select jsonb_build_object(
             'name', coalesce(nullif(btrim(b.trade_name), ''), nullif(btrim(b.legal_name), ''), t.name),
             'accent', b.accent,
             'logo_url', b.logo_url)
      into v_brand
      from tenants t left join tenant_branding b on b.tenant_id = t.id
     where t.id = v_s.tenant_id;

    v_tenants := v_tenants + 1;

    for r in
      with cust as (
        select c.id, c.name, lower(btrim(c.email)) as email, c.birth_date
          from customers c
         where c.tenant_id = v_s.tenant_id
           and c.deleted_at is null
           and c.is_active
           and not c.reminders_opt_out
           and c.email is not null
           and btrim(c.email) ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
      ),
      cand as (
        -- Turnos: reservado o confirmado, entre 30 minutos y N horas desde ahora.
        select 'appointment'::text as kind,
               'appt:' || a.id::text || ':' || extract(epoch from a.starts_at)::bigint::text as ref_key,
               a.id as ref_id, cu.id as customer_id, cu.email, cu.name,
               jsonb_build_object(
                 'fecha', to_char(a.starts_at at time zone v_tz, 'DD/MM/YYYY'),
                 'hora', to_char(a.starts_at at time zone v_tz, 'HH24:MI'),
                 'servicio', a.service_name,
                 'profesional', coalesce(p.name, ''),
                 'con_profesional', case when p.name is not null then ' con ' || p.name else '' end) as vars,
               a.starts_at as due
          from appointments a
          join cust cu on cu.id = a.customer_id
          left join professionals p on p.id = a.professional_id
         where v_s.appointments_enabled
           and a.tenant_id = v_s.tenant_id
           and a.status in ('reservado', 'confirmado')
           and a.starts_at > v_now + interval '30 minutes'
           and a.starts_at <= v_now + make_interval(hours => v_s.appointment_hours_before)
        union all
        -- Cumpleaños: hoy (Argentina) desde la hora elegida; 29/2 sale el 28/2 en años no bisiestos.
        select 'birthday', 'birthday:' || extract(year from v_today)::int::text, null::uuid,
               cu.id, cu.email, cu.name, '{}'::jsonb, v_now
          from cust cu
         where v_s.birthdays_enabled
           and extract(hour from v_local) >= v_s.send_hour
           and cu.birth_date is not null
           and (to_char(cu.birth_date, 'MM-DD') = to_char(v_today, 'MM-DD')
                or (not v_leap and to_char(cu.birth_date, 'MM-DD') = '02-29' and to_char(v_today, 'MM-DD') = '02-28'))
        union all
        -- Te extrañamos: la última venta completada tiene entre N y N+30 días
        -- (no barre la base histórica entera al prenderlo). Uno por última venta.
        select 'winback', 'winback:' || ls.id::text, ls.id,
               cu.id, cu.email, cu.name, jsonb_build_object('dias', v_s.winback_days::text), ls.created_at
          from cust cu
          join lateral (
            select s.id, s.created_at
              from sales s
             where s.tenant_id = v_s.tenant_id and s.customer_id = cu.id and s.status = 'completed'
             order by s.created_at desc
             limit 1
          ) ls on true
         where v_s.winback_enabled
           and extract(hour from v_local) >= v_s.send_hour
           and ls.created_at < v_now - make_interval(days => v_s.winback_days)
           and ls.created_at >= v_now - make_interval(days => v_s.winback_days + 30)
      )
      select cand.*
        from cand
       where not exists (
               select 1 from reminder_log l
                where l.tenant_id = v_s.tenant_id and l.customer_id = cand.customer_id
                  and l.kind = cand.kind and l.ref_key = cand.ref_key)
       order by cand.due
       limit v_room
    loop
      v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
      v_log_id := null;
      insert into reminder_log (tenant_id, customer_id, kind, ref_key, ref_id, recipient, unsub_hash)
      values (v_s.tenant_id, r.customer_id, r.kind, r.ref_key, r.ref_id, r.email,
              encode(sha256(convert_to(v_token, 'UTF8')), 'hex'))
      on conflict (tenant_id, customer_id, kind, ref_key) do nothing
      returning id into v_log_id;
      continue when v_log_id is null;

      select x.subject, x.html into v_subject, v_html
        from _reminder_render(
               r.kind, v_s.templates,
               r.vars || jsonb_build_object('cliente', coalesce(nullif(btrim(r.name), ''), 'cliente'),
                                            'negocio', v_brand ->> 'name'),
               v_brand,
               'https://pos.soft.ninja/baja/' || v_token) x;

      insert into system_emails (tenant_id, recipient, subject, kind, status, html_content)
      values (v_s.tenant_id, r.email, v_subject, 'reminder_' || r.kind, 'pending', v_html)
      returning id into v_mail_id;
      update reminder_log set system_email_id = v_mail_id where id = v_log_id;

      v_total := v_total + 1;
      v_left := v_left - 1;
    end loop;
  end loop;

  return jsonb_build_object('queued', v_total, 'tenants', v_tenants);
end;
$$;
revoke all on function reminders_tick(int) from public, anon, authenticated;
grant execute on function reminders_tick(int) to service_role;

-- -----------------------------------------------------------------------------
-- H) Despacho: claim + mark (service_role, los usa la Edge reminders_email)
-- -----------------------------------------------------------------------------
create or replace function reminders_claim(p_limit int default 60)
returns table (log_id uuid, tenant_id uuid, kind text, recipient text, subject text, html text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
begin
  -- Un envío que quedó a mitad (worker caído) no se repite: puede haber salido.
  update reminder_log l
     set status = 'failed', error = 'interrupted'
   where l.status = 'sending' and l.claimed_at < now() - interval '15 minutes';

  -- Lo que ya no corresponde no sale: viejo (un turno avisado tarde confunde),
  -- cliente que se dio de baja o se borró, negocio sin flag / feature / motor.
  update reminder_log l
     set status = 'skipped', skip_reason = 'expired'
   where l.status = 'queued' and l.created_at < now() - interval '12 hours';
  update reminder_log l
     set status = 'skipped', skip_reason = 'opted_out'
    from customers c
   where l.status = 'queued' and c.id = l.customer_id
     and (c.reminders_opt_out or c.deleted_at is not null);
  update reminder_log l
     set status = 'skipped', skip_reason = 'disabled'
   where l.status = 'queued'
     and (not exists (select 1 from reminder_settings s where s.tenant_id = l.tenant_id and s.enabled)
          or not _reminders_flag_on(l.tenant_id)
          or not tenant_has_feature_for(l.tenant_id, 'recordatorios_auto'));
  update system_emails e
     set status = 'failed', error_message = 'reminder_' || coalesce(l.skip_reason, l.error, 'skipped')
    from reminder_log l
   where e.id = l.system_email_id and e.status = 'pending' and l.status in ('skipped', 'failed');

  return query
  with c as (
    select l.id, e.subject, e.html_content
      from reminder_log l
      join system_emails e on e.id = l.system_email_id
     where l.status = 'queued'
     order by l.created_at
     limit least(greatest(coalesce(p_limit, 60), 1), 200)
     for update of l skip locked
  ), u as (
    update reminder_log l
       set status = 'sending', claimed_at = now(), attempts = l.attempts + 1
      from c
     where l.id = c.id
    returning l.id, l.tenant_id, l.kind, l.recipient
  )
  select u.id, u.tenant_id, u.kind, u.recipient, c.subject, c.html_content
    from u join c on c.id = u.id;
end;
$$;
revoke all on function reminders_claim(int) from public, anon, authenticated;
grant execute on function reminders_claim(int) to service_role;

create or replace function reminders_mark(p_id uuid, p_status text, p_error text default null)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v reminder_log%rowtype;
  v_err text := left(nullif(btrim(coalesce(p_error, '')), ''), 500);
begin
  if p_status not in ('sent', 'failed', 'skipped') then raise exception 'invalid_status'; end if;
  select * into v from reminder_log where id = p_id and status = 'sending' for update;
  if not found then return false; end if;

  update reminder_log
     set status = p_status,
         error = case when p_status = 'failed' then v_err end,
         skip_reason = case when p_status = 'skipped' then coalesce(v_err, 'skipped') end,
         sent_at = case when p_status = 'sent' then now() end
   where id = p_id;

  update system_emails
     set status = case when p_status = 'sent' then 'sent' else 'failed' end,
         sent_at = case when p_status = 'sent' then now() end,
         attempts = v.attempts,
         last_attempt_at = now(),
         next_attempt_at = null,
         error_message = case when p_status = 'sent' then null else v_err end
   where id = v.system_email_id;
  return true;
end;
$$;
revoke all on function reminders_mark(uuid, text, text) from public, anon, authenticated;
grant execute on function reminders_mark(uuid, text, text) to service_role;

-- -----------------------------------------------------------------------------
-- I) Link de baja (anon): /baja/<token>
-- -----------------------------------------------------------------------------
create or replace function reminders_unsubscribe(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_token  text := lower(btrim(coalesce(p_token, '')));
  v_hash   text;
  v_log    reminder_log%rowtype;
  v_name   text;
  v_done   boolean := false;
begin
  v_hash := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');
  -- Sin raise: un raise revierte la request y el contador no sumaría (SEC-34).
  if not _public_rate_hit('reminders_unsubscribe:ip', _public_request_ip(), 20, interval '10 minutes')
     or not _public_rate_hit('reminders_unsubscribe:token', v_hash, 5, interval '10 minutes') then
    return jsonb_build_object('ok', false, 'reason', 'rate_limited');
  end if;
  if v_token !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;

  select * into v_log from reminder_log where unsub_hash = v_hash;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;

  update customers
     set reminders_opt_out = true, reminders_opt_out_at = now()
   where id = v_log.customer_id and tenant_id = v_log.tenant_id and not reminders_opt_out;
  v_done := found;

  if v_done then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_log.tenant_id, null, 'customers', v_log.customer_id, 'reminders_opt_out',
            jsonb_build_object('source', 'email_link', 'kind', v_log.kind, 'reminder_id', v_log.id));
  end if;

  select coalesce(nullif(btrim(b.trade_name), ''), nullif(btrim(b.legal_name), ''), t.name) into v_name
    from tenants t left join tenant_branding b on b.tenant_id = t.id
   where t.id = v_log.tenant_id;

  return jsonb_build_object('ok', true, 'business', v_name, 'already', not v_done);
end;
$$;
revoke all on function reminders_unsubscribe(text) from public;
grant execute on function reminders_unsubscribe(text) to anon, authenticated;

-- -----------------------------------------------------------------------------
-- J) pg_cron. Sin pg_cron o pg_net (stack local, CI) se omite.
-- -----------------------------------------------------------------------------
do $cron$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron no disponible; se omite reminders-email.';
    return;
  end if;
  perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'reminders-email';
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    raise notice 'pg_net no disponible; se omite reminders-email.';
    return;
  end if;
  perform cron.schedule('reminders-email', '4-59/15 * * * *', $job$
    select net.http_post(
      url := (select secrets ->> 'url' from platform_secrets where key = 'internal_cron') || '/functions/v1/reminders_email',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'apikey', (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'X-Cron-Secret', (select secrets ->> 'token' from platform_secrets where key = 'internal_cron')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 55000
    )
    where exists (select 1 from public.reminder_settings where enabled)
       or exists (select 1 from public.reminder_log where status = 'queued');
  $job$);
end;
$cron$;
