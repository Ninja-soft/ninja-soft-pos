-- =============================================================================
-- 20270203210000_ops36_incident_alerts  (OPS-36 · ADR-230)
--
-- Alertas por email al staff ante incidentes de operación (ops_incidents,
-- OPS-35 / ADR-229), reconocimiento desde /internal/ops y destinatarios.
--
--   A) ops_alert_settings (una fila): qué staff recibe las alertas, por id de
--      usuario interno (nunca un email suelto). Vacío = los super_admin.
--   B) ops_incident_alerts: registro de cada aviso enviado (deduplicación,
--      throttle y "ya se avisó de este incidente").
--   C) Plantillas ops_incident_alert / ops_incident_digest en
--      system_email_templates (mismas del catálogo TS, lib/email/templates.ts;
--      on conflict do nothing: no pisa lo que edite el staff).
--   D) _ops_alert_recipients(): emails de los destinatarios vigentes (sólo
--      usuarios is_internal, sin ban).
--   E) ops_alerts_run(p_now): el job ops-alerts (cada 5 min). Encola en
--      system_emails (kind 'system'); los despacha la Edge
--      process_pending_emails del job dispatch-system-emails, sin cambios.
--        * critical abierto, sin reconocer y sin aviso previo de ESE incidente
--          (nuevo, reabierto = fila nueva, o escalado de high a critical) →
--          un email por destinatario;
--        * throttle: como mucho 1 aviso por (source, key) cada 60 min (un
--          incidente que se resuelve y reabre en loop no inunda la bandeja;
--          queda pendiente y avisa en la pasada siguiente a la hora);
--        * más de 3 en la misma pasada → UN digest con todos (tormenta);
--        * resumen diario a las 9:00 (Argentina) de los high abiertos sin
--          reconocer.
--   F) ops_incident_ack(p_id): "Reconocer" desde /internal/ops. Staff no
--      support, con internal_scope(); escribe audit_logs.
--   G) ops_alert_settings_get / ops_alert_settings_save.
--   H) Job ops-alerts ('2-57/5 * * * *', un minuto después de ops-collector).
--      SQL puro, sin http (ADR-208 no aplica).
--
-- Guardrail: sólo staff interno recibe estos emails; nunca un negocio.
-- Idempotente y aditiva (compatible hacia atrás).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Destinatarios.
-- -----------------------------------------------------------------------------
create table if not exists public.ops_alert_settings (
  id                 smallint primary key default 1 check (id = 1),
  recipient_user_ids uuid[] not null default '{}'
                       check (coalesce(array_length(recipient_user_ids, 1), 0) <= 20),
  updated_at         timestamptz not null default now(),
  updated_by         uuid references public.users(id) on delete set null
);

comment on table public.ops_alert_settings is
  'OPS-36 (ADR-230): staff interno que recibe las alertas de ops_incidents (ids de users is_internal). Vacío = los super_admin. Sólo por RPC.';

create index if not exists ops_alert_settings_updated_by_idx
  on public.ops_alert_settings (updated_by) where updated_by is not null;

alter table public.ops_alert_settings enable row level security;
revoke all on table public.ops_alert_settings from public, anon, authenticated;
grant all on table public.ops_alert_settings to service_role;

insert into public.ops_alert_settings (id) values (1) on conflict (id) do nothing;

-- -----------------------------------------------------------------------------
-- B) Registro de avisos.
-- -----------------------------------------------------------------------------
create table if not exists public.ops_incident_alerts (
  id          uuid primary key default gen_random_uuid(),
  incident_id uuid references public.ops_incidents(id) on delete cascade,
  source      text not null,
  key         text not null,
  kind        text not null check (kind in ('critical', 'storm', 'daily_high')),
  recipients  integer not null default 0 check (recipients >= 0),
  created_at  timestamptz not null default now()
);

comment on table public.ops_incident_alerts is
  'OPS-36 (ADR-230): un registro por incidente avisado (critical = email propio; storm = dentro de un digest de tormenta; daily_high = resumen diario). Deduplicación y throttle de ops_alerts_run(). Se purga a los 30 días. Sin acceso del Data API.';

create index if not exists ops_incident_alerts_incident_idx
  on public.ops_incident_alerts (incident_id, kind);
create index if not exists ops_incident_alerts_key_idx
  on public.ops_incident_alerts (source, key, created_at desc);
create index if not exists ops_incident_alerts_kind_idx
  on public.ops_incident_alerts (kind, created_at desc);

alter table public.ops_incident_alerts enable row level security;
revoke all on table public.ops_incident_alerts from public, anon, authenticated;
grant all on table public.ops_incident_alerts to service_role;

-- -----------------------------------------------------------------------------
-- C) Plantillas (generadas desde lib/email/templates.ts).
-- -----------------------------------------------------------------------------
insert into system_email_templates (key, subject, html) values
  ('ops_incident_alert',
   $tpl$Incidente crítico: {{fuente}} {{clave_texto}}$tpl$,
   $tpl$<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>NinjaPos</title></head><body style="margin:0;padding:0;background:#f3f2f8;-webkit-font-smoothing:antialiased"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all">{{fuente}} {{clave}}: {{conteo}} ocurrencias desde {{primer_visto}}.</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f2f8" style="background:#f3f2f8"><tr><td align="center" style="padding:28px 12px 40px"><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"><tr><td align="center" bgcolor="#09051C" style="background:#09051C;background-image:radial-gradient(120% 90% at 50% 0%,#3a1708 0%,#09051C 60%);border-radius:20px 20px 0 0;padding:40px 40px 36px;text-align:center"><a href="https://pos.soft.ninja" target="_blank" style="text-decoration:none"><img src="https://pos.soft.ninja/brand/ninja-isotipo-flame.png" alt="" width="40" height="52" style="display:block;margin:0 auto 16px;width:40px;height:52px;border:0" /><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Light_glckmm" alt="NinjaPOS" height="34" style="display:block;margin:0 auto;height:34px;border:0" /></a></td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:40px 40px 0;text-align:center"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 22px"><tr><td width="72" height="72" align="center" valign="middle" bgcolor="#fdecec" style="width:72px;height:72px;border-radius:50%;background:#fdecec;font-size:32px;line-height:72px;text-align:center">🚨</td></tr></table><p style="margin:0 0 8px;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#dc2626">Incidente crítico</p><h1 style="margin:0 0 12px;font-size:28px;line-height:1.2;font-weight:800;letter-spacing:-0.4px;color:#09051C">{{fuente}}: {{clave}}</h1><p style="margin:0 auto;max-width:420px;font-size:16px;line-height:1.6;color:#6b7280">El recolector de operación detectó un incidente crítico sin reconocer. Revisalo y reconocelo en el panel interno.</p></td></tr><tr><td bgcolor="#ffffff" style="background:#ffffff;padding:28px 40px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f7f6fb" style="background:#f7f6fb;border-radius:16px"><tr><td style="padding:14px 20px;font-size:14px;line-height:20px;color:#6b7280">Fuente</td><td align="right" style="padding:14px 20px;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{fuente}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Clave</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{clave}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Severidad</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{severidad}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Ocurrencias</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{conteo}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Primera vez</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{primer_visto}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Última vez</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{ultimo_visto}}</td></tr></table></td></tr><tr><td bgcolor="#ffffff" style="background:#ffffff;padding:20px 40px 0"><p style="margin:0;font-size:13px;line-height:1.6;color:#6b7280;word-break:break-word"><b>Muestra:</b> {{muestra}}</p></td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:32px 40px 44px;text-align:center;border-radius:0 0 20px 20px"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td align="center" bgcolor="#ff5a1f" style="border-radius:999px;background:#ff5a1f;background-image:linear-gradient(135deg,#ff4b22,#ff8a1f)"><a href="https://pos.soft.ninja/internal/ops" target="_blank" style="display:inline-block;padding:16px 36px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;font-weight:700;line-height:20px;color:#ffffff;text-decoration:none;border-radius:999px">Ver incidentes</a></td></tr></table><p style="margin:16px auto 0;max-width:400px;font-size:13px;line-height:1.5;color:#9ca3af">Mientras siga abierto y sin reconocer no se repite: como mucho un aviso por clave cada hora.</p></td></tr><tr><td style="padding:16px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;border-radius:20px"><tr><td align="center" style="padding:32px 32px 28px;text-align:center"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Dark_majzi0" alt="NinjaPOS" height="26" style="display:block;margin:0 auto 10px;height:26px;border:0" /><p style="margin:0 0 20px;font-size:13px;line-height:1.5;color:#6b7280">Vendé, cobrá y controlá tu negocio desde una sola pantalla.</p><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td style="padding:0 8px 0 0;font-size:12px;line-height:18px;color:#9ca3af">Un producto de</td><td><a href="https://soft.ninja" target="_blank" style="text-decoration:none"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_Soft_Dark_h9aklw" alt="Ninja Soft" height="18" style="display:block;height:18px;border:0" /></a></td></tr></table><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:24px 0 18px"><div style="height:1px;line-height:1px;font-size:1px;background:#f0eff5">&nbsp;</div></td></tr></table><p style="margin:0 0 14px;font-size:13px;line-height:1.6"><a href="https://pos.soft.ninja/login" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">pos.soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://soft.ninja" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://www.instagram.com/ninjasoft.latam/" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">Instagram</a></p><p style="margin:0 0 6px;font-size:12px;line-height:1.6;color:#9ca3af">Urquiza 3164 &middot; Rosario, Santa Fe, Argentina</p><p style="margin:0;font-size:11px;line-height:1.6;color:#b0b3ba">Recibiste este email porque sos staff de NinjaSoft y estás en los destinatarios de alertas de operación.</p></td></tr></table></td></tr></table></td></tr></table></body></html>$tpl$),
  ('ops_incident_digest',
   $tpl${{titulo}}$tpl$,
   $tpl$<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>NinjaPos</title></head><body style="margin:0;padding:0;background:#f3f2f8;-webkit-font-smoothing:antialiased"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all">{{resumen}}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f2f8" style="background:#f3f2f8"><tr><td align="center" style="padding:28px 12px 40px"><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"><tr><td align="center" bgcolor="#09051C" style="background:#09051C;background-image:radial-gradient(120% 90% at 50% 0%,#3a1708 0%,#09051C 60%);border-radius:20px 20px 0 0;padding:40px 40px 36px;text-align:center"><a href="https://pos.soft.ninja" target="_blank" style="text-decoration:none"><img src="https://pos.soft.ninja/brand/ninja-isotipo-flame.png" alt="" width="40" height="52" style="display:block;margin:0 auto 16px;width:40px;height:52px;border:0" /><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Light_glckmm" alt="NinjaPOS" height="34" style="display:block;margin:0 auto;height:34px;border:0" /></a></td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:40px 40px 0;text-align:center"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 22px"><tr><td width="72" height="72" align="center" valign="middle" bgcolor="#fdecec" style="width:72px;height:72px;border-radius:50%;background:#fdecec;font-size:32px;line-height:72px;text-align:center">📋</td></tr></table><p style="margin:0 0 8px;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#dc2626">Incidentes de operación</p><h1 style="margin:0 0 12px;font-size:28px;line-height:1.2;font-weight:800;letter-spacing:-0.4px;color:#09051C">{{titulo}}</h1><p style="margin:0 auto;max-width:420px;font-size:16px;line-height:1.6;color:#6b7280">{{resumen}}</p></td></tr><tr><td bgcolor="#ffffff" style="background:#ffffff;padding:20px 40px 0">{{lista}}</td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:32px 40px 44px;text-align:center;border-radius:0 0 20px 20px"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td align="center" bgcolor="#ff5a1f" style="border-radius:999px;background:#ff5a1f;background-image:linear-gradient(135deg,#ff4b22,#ff8a1f)"><a href="https://pos.soft.ninja/internal/ops" target="_blank" style="display:inline-block;padding:16px 36px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;font-weight:700;line-height:20px;color:#ffffff;text-decoration:none;border-radius:999px">Ver incidentes</a></td></tr></table></td></tr><tr><td style="padding:16px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;border-radius:20px"><tr><td align="center" style="padding:32px 32px 28px;text-align:center"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Dark_majzi0" alt="NinjaPOS" height="26" style="display:block;margin:0 auto 10px;height:26px;border:0" /><p style="margin:0 0 20px;font-size:13px;line-height:1.5;color:#6b7280">Vendé, cobrá y controlá tu negocio desde una sola pantalla.</p><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td style="padding:0 8px 0 0;font-size:12px;line-height:18px;color:#9ca3af">Un producto de</td><td><a href="https://soft.ninja" target="_blank" style="text-decoration:none"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_Soft_Dark_h9aklw" alt="Ninja Soft" height="18" style="display:block;height:18px;border:0" /></a></td></tr></table><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:24px 0 18px"><div style="height:1px;line-height:1px;font-size:1px;background:#f0eff5">&nbsp;</div></td></tr></table><p style="margin:0 0 14px;font-size:13px;line-height:1.6"><a href="https://pos.soft.ninja/login" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">pos.soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://soft.ninja" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://www.instagram.com/ninjasoft.latam/" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">Instagram</a></p><p style="margin:0 0 6px;font-size:12px;line-height:1.6;color:#9ca3af">Urquiza 3164 &middot; Rosario, Santa Fe, Argentina</p><p style="margin:0;font-size:11px;line-height:1.6;color:#b0b3ba">Recibiste este email porque sos staff de NinjaSoft y estás en los destinatarios de alertas de operación.</p></td></tr></table></td></tr></table></td></tr></table></body></html>$tpl$)
on conflict (key) do nothing;

-- -----------------------------------------------------------------------------
-- D) Destinatarios vigentes.
-- -----------------------------------------------------------------------------
create or replace function public._ops_alert_recipients()
returns table (user_id uuid, email text)
language sql
stable
security definer
set search_path = ''
as $fn$
  with cfg as (
    select coalesce((select s.recipient_user_ids from public.ops_alert_settings s where s.id = 1), '{}'::uuid[]) as ids
  ),
  staff as (
    select u.id, pg_catalog.lower(pg_catalog.btrim(u.email)) as email, u.internal_level
      from public.users u
      join auth.users au on au.id = u.id
     where u.is_internal
       and coalesce(pg_catalog.btrim(u.email), '') <> ''
       and (au.banned_until is null or au.banned_until < pg_catalog.now())
  ),
  chosen as (
    select s.id, s.email from staff s, cfg where s.id = any (cfg.ids)
  )
  select c.id, c.email from chosen c
  union all
  select s.id, s.email from staff s
   where s.internal_level = 'super_admin'
     and not exists (select 1 from chosen)
$fn$;

comment on function public._ops_alert_recipients() is
  'OPS-36 (ADR-230): emails del staff que recibe las alertas: los elegidos en ops_alert_settings que sigan siendo internos y sin ban; si no queda ninguno, los super_admin.';

revoke all on function public._ops_alert_recipients() from public, anon, authenticated;
grant execute on function public._ops_alert_recipients() to service_role;

-- Escape HTML de las variables (render_system_email no escapa).
create or replace function public._ops_html(p_text text)
returns text
language sql
immutable
set search_path = ''
as $fn$
  select pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(
           coalesce(p_text, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;'), '''', '&#39;')
$fn$;

revoke all on function public._ops_html(text) from public, anon, authenticated;
grant execute on function public._ops_html(text) to service_role;

-- -----------------------------------------------------------------------------
-- E) El job.
-- -----------------------------------------------------------------------------
create or replace function public.ops_alerts_run(p_now timestamptz default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '5s'
set lock_timeout = '2s'
as $fn$
declare
  c_throttle constant interval := interval '60 minutes';
  c_storm    constant integer := 3;    -- más que esto en una pasada → digest
  c_list_max constant integer := 20;   -- filas listadas en un digest
  c_tz       constant text := 'America/Argentina/Buenos_Aires';
  v_now      timestamptz := coalesce(p_now, pg_catalog.now());
  v_local    timestamp := v_now at time zone c_tz;
  v_today9   timestamptz := (pg_catalog.date_trunc('day', v_now at time zone c_tz) + interval '9 hours') at time zone c_tz;
  v_rcpt     text[];
  v_ids      uuid[];
  v_n        integer;
  v_emails   integer := 0;
  v_critical integer := 0;
  v_storm    integer := 0;
  v_daily    integer := 0;
  v_list     text;
  v_more     text;
  v_title    text;
  v_sum      text;
  v_fmt      constant text := 'DD/MM/YYYY HH24:MI';
  r          record;
  e          text;
begin
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('ops36_ops_alerts')) then
    return jsonb_build_object('skipped', 'locked');
  end if;

  -- Retención del registro: 30 días, salvo los de incidentes que siguen
  -- abiertos (si no, un critical viejo sin reconocer volvería a avisar).
  delete from public.ops_incident_alerts a
   where a.created_at < v_now - interval '30 days'
     and not exists (select 1 from public.ops_incidents i
                      where i.id = a.incident_id and i.resolved_at is null and i.deleted_at is null);

  select pg_catalog.array_agg(distinct x.email) into v_rcpt from public._ops_alert_recipients() x;
  if v_rcpt is null or pg_catalog.array_length(v_rcpt, 1) is null then
    return jsonb_build_object('skipped', 'no_recipients', 'at', v_now);
  end if;
  v_n := pg_catalog.array_length(v_rcpt, 1);

  -- 1) Críticos nuevos / reabiertos / escalados, fuera del throttle.
  select pg_catalog.array_agg(i.id order by i.first_seen, i.id) into v_ids
    from public.ops_incidents i
   where i.resolved_at is null and i.deleted_at is null
     and i.severity = 'critical' and i.acknowledged_at is null
     and not exists (select 1 from public.ops_incident_alerts a
                      where a.incident_id = i.id and a.kind in ('critical', 'storm'))
     and not exists (select 1 from public.ops_incident_alerts a
                      where a.source = i.source and a.key = i.key
                        and a.kind in ('critical', 'storm')
                        and a.created_at > v_now - c_throttle);

  if v_ids is not null and pg_catalog.array_length(v_ids, 1) <= c_storm then
    for r in
      select i.* from public.ops_incidents i where i.id = any (v_ids) order by i.first_seen, i.id
    loop
      foreach e in array v_rcpt loop
        perform public.enqueue_system_email(
          null, e, 'ops_incident_alert',
          jsonb_build_object(
            'fuente', public._ops_html(r.source),
            'clave', public._ops_html(r.key),
            'clave_texto', pg_catalog.left(pg_catalog.regexp_replace(r.key, '[<>&"''\r\n]', '', 'g'), 120),
            'severidad', public._ops_html(r.severity),
            'conteo', r.count::text,
            'primer_visto', pg_catalog.to_char(r.first_seen at time zone c_tz, v_fmt),
            'ultimo_visto', pg_catalog.to_char(r.last_seen at time zone c_tz, v_fmt),
            'muestra', coalesce(nullif(public._ops_html(r.sample), ''), 'sin muestra')),
          'Incidente crítico: ' || r.source,
          public._dunning_email_html('NinjaPos', 'Incidente crítico',
            r.source || ' ' || r.key || ': ' || r.count || ' ocurrencias. Revisalo en /internal/ops.'));
        v_emails := v_emails + 1;
      end loop;
      insert into public.ops_incident_alerts (incident_id, source, key, kind, recipients, created_at)
      values (r.id, r.source, r.key, 'critical', v_n, v_now);
      v_critical := v_critical + 1;
    end loop;
  elsif v_ids is not null then
    -- Tormenta: un solo email con la lista.
    select pg_catalog.string_agg(
             '<tr><td style="padding:10px 14px;border-top:1px solid #ecebf3;font-size:13px;line-height:18px;color:#09051C;word-break:break-word"><b>'
             || public._ops_html(i.source) || '</b> ' || public._ops_html(i.key)
             || '</td><td align="right" style="padding:10px 14px;border-top:1px solid #ecebf3;font-size:13px;line-height:18px;color:#6b7280;white-space:nowrap">'
             || i.count || ' &middot; ' || pg_catalog.to_char(i.first_seen at time zone c_tz, v_fmt) || '</td></tr>',
             '' order by i.first_seen, i.id)
      into v_list
      from (select * from public.ops_incidents i2 where i2.id = any (v_ids)
             order by i2.first_seen, i2.id limit c_list_max) i;
    v_more := case when pg_catalog.array_length(v_ids, 1) > c_list_max
                   then '<p style="margin:10px 0 0;font-size:13px;color:#6b7280">Y '
                        || (pg_catalog.array_length(v_ids, 1) - c_list_max) || ' más en el panel.</p>'
                   else '' end;
    v_title := pg_catalog.array_length(v_ids, 1) || ' incidentes críticos sin reconocer';
    v_sum := 'Se abrieron varios incidentes críticos a la vez: van juntos en un solo email.';
    foreach e in array v_rcpt loop
      perform public.enqueue_system_email(
        null, e, 'ops_incident_digest',
        jsonb_build_object(
          'titulo', v_title,
          'resumen', v_sum,
          'lista', '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f7f6fb" style="background:#f7f6fb;border-radius:16px">'
                   || v_list || '</table>' || v_more),
        v_title, public._dunning_email_html('NinjaPos', v_title, v_sum || ' Revisalos en /internal/ops.'));
      v_emails := v_emails + 1;
    end loop;
    insert into public.ops_incident_alerts (incident_id, source, key, kind, recipients, created_at)
    select i.id, i.source, i.key, 'storm', v_n, v_now
      from public.ops_incidents i where i.id = any (v_ids);
    v_storm := pg_catalog.array_length(v_ids, 1);
  end if;

  -- 2) Resumen diario de los high abiertos sin reconocer, de 9:00 a 9:59.
  if extract(hour from v_local) = 9
     and not exists (select 1 from public.ops_incident_alerts a
                      where a.kind = 'daily_high' and a.created_at >= v_today9) then
    select pg_catalog.array_agg(i.id order by i.last_seen desc, i.id) into v_ids
      from public.ops_incidents i
     where i.resolved_at is null and i.deleted_at is null
       and i.severity = 'high' and i.acknowledged_at is null;
    if v_ids is not null then
      select pg_catalog.string_agg(
               '<tr><td style="padding:10px 14px;border-top:1px solid #ecebf3;font-size:13px;line-height:18px;color:#09051C;word-break:break-word"><b>'
               || public._ops_html(i.source) || '</b> ' || public._ops_html(i.key)
               || '</td><td align="right" style="padding:10px 14px;border-top:1px solid #ecebf3;font-size:13px;line-height:18px;color:#6b7280;white-space:nowrap">'
               || i.count || ' &middot; ' || pg_catalog.to_char(i.last_seen at time zone c_tz, v_fmt) || '</td></tr>',
               '' order by i.last_seen desc, i.id)
        into v_list
        from (select * from public.ops_incidents i2 where i2.id = any (v_ids)
               order by i2.last_seen desc, i2.id limit c_list_max) i;
      v_more := case when pg_catalog.array_length(v_ids, 1) > c_list_max
                     then '<p style="margin:10px 0 0;font-size:13px;color:#6b7280">Y '
                          || (pg_catalog.array_length(v_ids, 1) - c_list_max) || ' más en el panel.</p>'
                     else '' end;
      v_title := 'Resumen diario: ' || pg_catalog.array_length(v_ids, 1) || ' incidente(s) de severidad alta';
      v_sum := 'Incidentes de severidad alta abiertos y sin reconocer a las 9:00.';
      foreach e in array v_rcpt loop
        perform public.enqueue_system_email(
          null, e, 'ops_incident_digest',
          jsonb_build_object(
            'titulo', v_title,
            'resumen', v_sum,
            'lista', '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f7f6fb" style="background:#f7f6fb;border-radius:16px">'
                     || v_list || '</table>' || v_more),
          v_title, public._dunning_email_html('NinjaPos', v_title, v_sum || ' Revisalos en /internal/ops.'));
        v_emails := v_emails + 1;
      end loop;
      insert into public.ops_incident_alerts (incident_id, source, key, kind, recipients, created_at)
      select i.id, i.source, i.key, 'daily_high', v_n, v_now
        from public.ops_incidents i where i.id = any (v_ids);
      v_daily := pg_catalog.array_length(v_ids, 1);
    end if;
  end if;

  return jsonb_build_object(
    'recipients', v_n,
    'critical', v_critical,
    'storm', v_storm,
    'daily_high', v_daily,
    'emails', v_emails,
    'at', v_now);
end;
$fn$;

comment on function public.ops_alerts_run(timestamptz) is
  'OPS-36 (ADR-230): encola en system_emails las alertas de ops_incidents al staff (critical nuevos/reabiertos/escalados, 1 por clave cada 60 min, digest con más de 3, resumen diario de high a las 9:00 AR). Lo llama el job ops-alerts. p_now sólo para tests.';

revoke all on function public.ops_alerts_run(timestamptz) from public, anon, authenticated;
grant execute on function public.ops_alerts_run(timestamptz) to service_role;

-- -----------------------------------------------------------------------------
-- F) Reconocer un incidente (panel interno).
-- -----------------------------------------------------------------------------
create or replace function public.ops_incident_ack(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_uid uuid := auth.uid();
  v_row public.ops_incidents%rowtype;
begin
  if v_uid is null or not public.internal_scope() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if coalesce(public.internal_level(), 'admin') = 'support' then
    raise exception 'forbidden: read_only' using errcode = '42501';
  end if;

  select * into v_row from public.ops_incidents i
   where i.id = p_id and i.deleted_at is null
   for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_row.acknowledged_at is not null then
    return jsonb_build_object('id', v_row.id, 'acknowledged_at', v_row.acknowledged_at, 'already', true);
  end if;

  update public.ops_incidents i
     set acknowledged_at = pg_catalog.now(), acknowledged_by = v_uid
   where i.id = p_id
  returning * into v_row;

  -- Acción de plataforma: tenant_id NULL (no aparece en la auditoría del negocio).
  insert into public.audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (null, v_uid, 'ops_incidents', v_row.id, 'ops_incident_acknowledged',
          jsonb_build_object('source', v_row.source, 'key', v_row.key, 'severity', v_row.severity,
                             'count', v_row.count, 'resolved', v_row.resolved_at is not null));

  return jsonb_build_object('id', v_row.id, 'acknowledged_at', v_row.acknowledged_at, 'already', false);
end;
$fn$;

comment on function public.ops_incident_ack(uuid) is
  'OPS-36 (ADR-230): reconoce un incidente (deja de avisar). Staff no support desde el panel interno (internal_scope). Escribe audit_logs. Idempotente.';

revoke all on function public.ops_incident_ack(uuid) from public, anon, authenticated;
grant execute on function public.ops_incident_ack(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- G) Destinatarios: lectura y guardado (panel interno).
-- -----------------------------------------------------------------------------
create or replace function public.ops_alert_settings_get()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_ids uuid[];
begin
  if auth.uid() is null or not public.internal_scope() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select s.recipient_user_ids into v_ids from public.ops_alert_settings s where s.id = 1;
  v_ids := coalesce(v_ids, '{}'::uuid[]);
  return jsonb_build_object(
    'selected', to_jsonb(v_ids),
    'staff', coalesce((
      select jsonb_agg(jsonb_build_object(
               'user_id', u.id,
               'email', u.email,
               'name', coalesce(nullif(pg_catalog.btrim(u.full_name), ''), pg_catalog.split_part(u.email, '@', 1)),
               'level', coalesce(u.internal_level, 'admin'),
               'selected', u.id = any (v_ids))
             order by u.email)
        from public.users u
       where u.is_internal), '[]'::jsonb),
    'effective', coalesce((select jsonb_agg(x.email order by x.email) from public._ops_alert_recipients() x), '[]'::jsonb),
    'fallback', not exists (select 1 from public._ops_alert_recipients() x where x.user_id = any (v_ids)));
end;
$fn$;

comment on function public.ops_alert_settings_get() is
  'OPS-36 (ADR-230): staff interno, quiénes reciben las alertas y si se usa el respaldo (super_admin). Sólo panel interno.';

revoke all on function public.ops_alert_settings_get() from public, anon, authenticated;
grant execute on function public.ops_alert_settings_get() to authenticated;

create or replace function public.ops_alert_settings_save(p_user_ids uuid[])
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_uid    uuid := auth.uid();
  v_before uuid[];
  v_ids    uuid[];
begin
  if v_uid is null or not public.internal_scope() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if coalesce(public.internal_level(), 'admin') = 'support' then
    raise exception 'forbidden: read_only' using errcode = '42501';
  end if;

  select coalesce(pg_catalog.array_agg(distinct x), '{}'::uuid[]) into v_ids
    from pg_catalog.unnest(coalesce(p_user_ids, '{}'::uuid[])) x
   where x is not null;
  if pg_catalog.array_length(v_ids, 1) > 20 then
    raise exception 'too_many_recipients' using errcode = '22023';
  end if;
  -- Sólo staff interno: el guardrail prohíbe mandar estas alertas a negocios.
  if exists (select 1 from pg_catalog.unnest(v_ids) x
              where not exists (select 1 from public.users u where u.id = x and u.is_internal)) then
    raise exception 'not_internal_user' using errcode = '22023';
  end if;

  select s.recipient_user_ids into v_before from public.ops_alert_settings s where s.id = 1 for update;
  insert into public.ops_alert_settings (id, recipient_user_ids, updated_at, updated_by)
  values (1, v_ids, pg_catalog.now(), v_uid)
  on conflict (id) do update
    set recipient_user_ids = excluded.recipient_user_ids,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by;

  insert into public.audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (null, v_uid, 'ops_alert_settings', null, 'ops_alert_recipients_saved',
          jsonb_build_object('recipient_user_ids', to_jsonb(coalesce(v_before, '{}'::uuid[]))),
          jsonb_build_object('recipient_user_ids', to_jsonb(v_ids)));

  return public.ops_alert_settings_get();
end;
$fn$;

comment on function public.ops_alert_settings_save(uuid[]) is
  'OPS-36 (ADR-230): guarda qué staff interno recibe las alertas (hasta 20; vacío = super_admin). Staff no support desde el panel interno. Escribe audit_logs.';

revoke all on function public.ops_alert_settings_save(uuid[]) from public, anon, authenticated;
grant execute on function public.ops_alert_settings_save(uuid[]) to authenticated;

-- -----------------------------------------------------------------------------
-- H) Job (idempotente): cada 5 min, al minuto 2 (:02, :07, …), un minuto
-- después de ops-collector. SQL puro: no hace http. Se omite sin pg_cron.
-- -----------------------------------------------------------------------------
do $cron$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'ops-alerts';
    perform cron.schedule('ops-alerts', '2-57/5 * * * *', 'select public.ops_alerts_run()');
  end if;
end;
$cron$;
