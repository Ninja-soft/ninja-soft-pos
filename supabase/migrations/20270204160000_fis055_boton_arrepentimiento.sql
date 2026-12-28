-- =============================================================================
-- FIS-055 · Botón de arrepentimiento (H133 · ADR-237, decidido por agente,
-- revisar con abogado)
-- =============================================================================
-- Res. 424/2020 SCI (arts. 1 y 2) y Ley 24.240 art. 34: quien contrató por
-- internet puede revocar la contratación dentro de los 10 días corridos desde
-- la celebración del contrato o la entrega (lo último), sin registración
-- previa, y recibe un código de identificación dentro de las 24 h por el mismo
-- medio. Default de la tarjeta: aplica a todo cliente dentro del plazo, sin
-- preguntar si es consumidor final.
--
-- Contratación (platform_withdrawal_contract): la fecha más tardía entre el
-- alta de la suscripción y el primer pago (el análogo de "celebración o
-- entrega, lo último que ocurra"). Plazo: hasta la fecha de Argentina de la
-- contratación + 10 días, inclusive. Vitalicios: no aplica (no hay cobro).
--
-- Objetos:
--   · platform_withdrawal_requests  pedido con código ARR-AAMMDD-XXXXXX,
--     origen (web pública o panel del dueño), negocio (opcional en la web
--     pública: se vincula si el email es del dueño de un solo negocio; si no,
--     lo vincula el staff, que verifica la identidad antes de aprobar),
--     estado received → approved → refunded, o
--     rejected_out_of_term / rejected_no_contract. Sin baja física: es un
--     registro legal. RLS: SELECT sólo operadores de cobranza
--     (internal_scope() y rol cobranzas / admin / super_admin); nadie
--     escribe por el Data API (anon no tiene ningún privilegio).
--   · public_withdrawal_request(...)  anon. Honeypot, validación, rate limit
--     _public_rate_hit (5 por IP cf-connecting-ip, 3 por email cada 10 min y
--     300 global cada 10 min), dedupe 24 h por email + documento. Devuelve el
--     código en la respuesta y lo encola por email (withdrawal_received).
--   · my_withdrawal_status() / owner_withdraw_subscription(p_reason)  dueño.
--     Dentro del plazo: pedido received + cancel_at_period_end (frena el
--     próximo cobro; la UI pausa el preapproval). Fuera de plazo: queda
--     rejected_out_of_term con el motivo y también recibe código.
--   · internal_withdrawal_requests / internal_withdrawal_resolve /
--     internal_withdrawal_refund_plan / internal_withdrawal_mark_refunded
--     bandeja de Cobranzas (operador de cobranza: cobranzas, admin o
--     super_admin). Aprobar cancela la suscripción YA (subscriptions y tenants
--     en 'cancelled', como internal_set_subscription_status) y congela el plan
--     de reintegro (pagos desde la contratación + cargos que pagaron + cargos
--     abiertos desde la contratación). Reintegrar (Edge
--     platform_withdrawal_refund por Mercado Pago, o registrado por el staff)
--     anula los cargos (charge_void), revierte los pagos (refund), deja la NC
--     en platform_fiscal_pending (concept 'withdrawal', HOOK H130) y marca el
--     pedido refunded. Idempotente: claves wdr-void / wdr-rev / wdr-nc; un
--     segundo reintegro devuelve el pedido sin tocar nada. No aplica el tope
--     de condonación de ADR-128: es una obligación legal, no plata que se
--     resigna.
--   · Plantillas withdrawal_received / withdrawal_resolved (catálogo
--     lib/email/templates.ts; las variables del usuario van escapadas).
--   · platform_fiscal_pending.concept suma 'withdrawal' (expand: el check
--     sólo se amplía).
--
-- audit_logs en cada paso: withdrawal_requested, withdrawal_cancel_scheduled,
-- withdrawal_rejected, withdrawal_approved, withdrawal_refunded.
--
-- Compatible hacia atrás: tabla y funciones nuevas, un check ampliado y dos
-- plantillas nuevas. El código de main no usa nada de esto.
-- Locks: ALTER del check de platform_fiscal_pending (ACCESS EXCLUSIVE breve,
-- tabla chica); lo demás es nuevo.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Tabla
-- -----------------------------------------------------------------------------
create table if not exists public.platform_withdrawal_requests (
  id                  uuid primary key default gen_random_uuid(),
  code                text not null unique check (code ~ '^ARR-[0-9]{6}-[0-9A-F]{6}$'),
  tenant_id           uuid references tenants(id) on delete restrict,
  subscription_id     uuid references subscriptions(id) on delete set null,
  source              text not null check (source in ('public', 'owner')),
  requested_by        uuid references users(id) on delete set null,
  email               text not null check (char_length(email) between 3 and 254),
  doc_number          text check (doc_number ~ '^[0-9]{7,11}$'),
  full_name           text check (char_length(full_name) <= 120),
  reason              text check (char_length(reason) <= 1000),
  status              text not null default 'received'
                        check (status in ('received', 'approved', 'refunded', 'rejected_out_of_term', 'rejected_no_contract')),
  contracted_at       timestamptz,
  deadline_date       date,
  refund_plan         jsonb,
  refund_amount_cents bigint check (refund_amount_cents >= 0),
  refund_method       text check (refund_method in ('mp', 'transfer', 'cash', 'other', 'none')),
  refund_reference    text check (char_length(refund_reference) <= 500),
  refund_detail       jsonb,
  resolution_note     text check (char_length(resolution_note) <= 1000),
  approved_at         timestamptz,
  approved_by         uuid references users(id) on delete set null,
  refunded_at         timestamptz,
  refunded_by         uuid references users(id) on delete set null,
  resolved_at         timestamptz,
  resolved_by         uuid references users(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

comment on table public.platform_withdrawal_requests is
  'FIS-055 (ADR-237): pedidos del botón de arrepentimiento (Res. 424/2020 SCI, Ley 24.240 art. 34). Registro legal: sin baja. Lectura sólo staff (internal_scope); escritura sólo por RPC.';

create index if not exists platform_withdrawal_requests_status_idx on public.platform_withdrawal_requests (status, created_at desc);
create index if not exists platform_withdrawal_requests_tenant_idx on public.platform_withdrawal_requests (tenant_id, created_at desc);
create index if not exists platform_withdrawal_requests_email_idx on public.platform_withdrawal_requests (lower(email), created_at desc);
create index if not exists platform_withdrawal_requests_subscription_idx on public.platform_withdrawal_requests (subscription_id);
create index if not exists platform_withdrawal_requests_requested_by_idx on public.platform_withdrawal_requests (requested_by);
create index if not exists platform_withdrawal_requests_approved_by_idx on public.platform_withdrawal_requests (approved_by);
create index if not exists platform_withdrawal_requests_refunded_by_idx on public.platform_withdrawal_requests (refunded_by);
create index if not exists platform_withdrawal_requests_resolved_by_idx on public.platform_withdrawal_requests (resolved_by);

drop trigger if exists set_updated_at_platform_withdrawal_requests on public.platform_withdrawal_requests;
create trigger set_updated_at_platform_withdrawal_requests
  before update on public.platform_withdrawal_requests
  for each row execute function set_updated_at();

alter table public.platform_withdrawal_requests enable row level security;
drop policy if exists platform_withdrawal_requests_staff on public.platform_withdrawal_requests;
create policy platform_withdrawal_requests_staff on public.platform_withdrawal_requests
  for select to authenticated
  using ((select internal_scope()) and (select platform_staff_billing_role()) in ('cobranzas', 'admin', 'super_admin'));
revoke all on table public.platform_withdrawal_requests from public, anon, authenticated;
grant select on table public.platform_withdrawal_requests to authenticated;
grant all on table public.platform_withdrawal_requests to service_role;

-- NC del arrepentimiento en la cola fiscal de H130 (sólo se amplía el check).
alter table public.platform_fiscal_pending drop constraint if exists platform_fiscal_pending_concept_check;
alter table public.platform_fiscal_pending add constraint platform_fiscal_pending_concept_check
  check (concept in ('interest_collected', 'interest_month', 'interest_waiver', 'withdrawal'));

-- -----------------------------------------------------------------------------
-- B) Plantillas de email (generadas desde lib/email/templates.ts)
-- -----------------------------------------------------------------------------
insert into system_email_templates (key, subject, html) values
  ('withdrawal_received',
   $tpl$Recibimos tu pedido de arrepentimiento ({{codigo}})$tpl$,
   $tpl$<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>NinjaPos</title></head><body style="margin:0;padding:0;background:#f3f2f8;-webkit-font-smoothing:antialiased"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all">Guardá el código de identificación de tu pedido.</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f2f8" style="background:#f3f2f8"><tr><td align="center" style="padding:28px 12px 40px"><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"><tr><td align="center" bgcolor="#09051C" style="background:#09051C;background-image:radial-gradient(120% 90% at 50% 0%,#3a1708 0%,#09051C 60%);border-radius:20px 20px 0 0;padding:40px 40px 36px;text-align:center"><a href="https://pos.soft.ninja" target="_blank" style="text-decoration:none"><img src="https://pos.soft.ninja/brand/ninja-isotipo-flame.png" alt="" width="40" height="52" style="display:block;margin:0 auto 16px;width:40px;height:52px;border:0" /><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Light_glckmm" alt="NinjaPOS" height="34" style="display:block;margin:0 auto;height:34px;border:0" /></a></td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:40px 40px 0;text-align:center"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 22px"><tr><td width="72" height="72" align="center" valign="middle" bgcolor="#fff1ea" style="width:72px;height:72px;border-radius:50%;background:#fff1ea;font-size:32px;line-height:72px;text-align:center">📝</td></tr></table><p style="margin:0 0 8px;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#ff5a1f">Botón de arrepentimiento</p><h1 style="margin:0 0 12px;font-size:28px;line-height:1.2;font-weight:800;letter-spacing:-0.4px;color:#09051C">Recibimos tu pedido</h1><p style="margin:0 auto;max-width:420px;font-size:16px;line-height:1.6;color:#6b7280">Registramos tu pedido de revocación de la contratación de <b>NinjaPOS</b>. Este es tu código de identificación.</p></td></tr><tr><td bgcolor="#ffffff" style="background:#ffffff;padding:28px 40px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f7f6fb" style="background:#f7f6fb;border-radius:16px"><tr><td style="padding:14px 20px;font-size:14px;line-height:20px;color:#6b7280">Código</td><td align="right" style="padding:14px 20px;font-size:15px;line-height:20px;font-weight:700;color:#09051C"><b>{{codigo}}</b></td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Fecha del pedido</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{fecha}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Plazo legal</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{plazo}}</td></tr></table></td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:32px 40px 44px;text-align:center;border-radius:0 0 20px 20px"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td align="center" bgcolor="#ff5a1f" style="border-radius:999px;background:#ff5a1f;background-image:linear-gradient(135deg,#ff4b22,#ff8a1f)"><a href="{{link}}" target="_blank" style="display:inline-block;padding:16px 36px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;font-weight:700;line-height:20px;color:#ffffff;text-decoration:none;border-radius:999px">Ver el botón de arrepentimiento</a></td></tr></table><p style="margin:16px auto 0;max-width:400px;font-size:13px;line-height:1.5;color:#9ca3af">Lo revisamos y te avisamos por este medio cuando quede resuelto. Si corresponde, te devolvemos todo lo pagado.</p></td></tr><tr><td style="padding:16px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;border-radius:20px"><tr><td align="center" style="padding:32px 32px 28px;text-align:center"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Dark_majzi0" alt="NinjaPOS" height="26" style="display:block;margin:0 auto 10px;height:26px;border:0" /><p style="margin:0 0 20px;font-size:13px;line-height:1.5;color:#6b7280">Vendé, cobrá y controlá tu negocio desde una sola pantalla.</p><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td style="padding:0 8px 0 0;font-size:12px;line-height:18px;color:#9ca3af">Un producto de</td><td><a href="https://soft.ninja" target="_blank" style="text-decoration:none"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_Soft_Dark_h9aklw" alt="Ninja Soft" height="18" style="display:block;height:18px;border:0" /></a></td></tr></table><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:24px 0 18px"><div style="height:1px;line-height:1px;font-size:1px;background:#f0eff5">&nbsp;</div></td></tr></table><p style="margin:0 0 14px;font-size:13px;line-height:1.6"><a href="https://pos.soft.ninja/login" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">pos.soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://soft.ninja" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://www.instagram.com/ninjasoft.latam/" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">Instagram</a></p><p style="margin:0 0 6px;font-size:12px;line-height:1.6;color:#9ca3af">Urquiza 3164 &middot; Rosario, Santa Fe, Argentina</p><p style="margin:0;font-size:11px;line-height:1.6;color:#b0b3ba">Recibiste este email porque se pidió la revocación de una contratación de NinjaPOS con esta dirección.</p></td></tr></table></td></tr></table></td></tr></table></body></html>$tpl$),
  ('withdrawal_resolved',
   $tpl$Tu pedido de arrepentimiento {{codigo}}: {{estado}}$tpl$,
   $tpl$<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>NinjaPos</title></head><body style="margin:0;padding:0;background:#f3f2f8;-webkit-font-smoothing:antialiased"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all">Hay novedades sobre tu pedido de arrepentimiento.</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f2f8" style="background:#f3f2f8"><tr><td align="center" style="padding:28px 12px 40px"><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"><tr><td align="center" bgcolor="#09051C" style="background:#09051C;background-image:radial-gradient(120% 90% at 50% 0%,#3a1708 0%,#09051C 60%);border-radius:20px 20px 0 0;padding:40px 40px 36px;text-align:center"><a href="https://pos.soft.ninja" target="_blank" style="text-decoration:none"><img src="https://pos.soft.ninja/brand/ninja-isotipo-flame.png" alt="" width="40" height="52" style="display:block;margin:0 auto 16px;width:40px;height:52px;border:0" /><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Light_glckmm" alt="NinjaPOS" height="34" style="display:block;margin:0 auto;height:34px;border:0" /></a></td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:40px 40px 0;text-align:center"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 22px"><tr><td width="72" height="72" align="center" valign="middle" bgcolor="#fff1ea" style="width:72px;height:72px;border-radius:50%;background:#fff1ea;font-size:32px;line-height:72px;text-align:center">📬</td></tr></table><p style="margin:0 0 8px;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#ff5a1f">Botón de arrepentimiento</p><h1 style="margin:0 0 12px;font-size:28px;line-height:1.2;font-weight:800;letter-spacing:-0.4px;color:#09051C">Tu pedido: {{estado}}</h1><p style="margin:0 auto;max-width:420px;font-size:16px;line-height:1.6;color:#6b7280">Actualizamos el estado de tu pedido de revocación de la contratación de <b>NinjaPOS</b>.</p></td></tr><tr><td bgcolor="#ffffff" style="background:#ffffff;padding:28px 40px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f7f6fb" style="background:#f7f6fb;border-radius:16px"><tr><td style="padding:14px 20px;font-size:14px;line-height:20px;color:#6b7280">Código</td><td align="right" style="padding:14px 20px;font-size:15px;line-height:20px;font-weight:700;color:#09051C"><b>{{codigo}}</b></td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Estado</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{estado}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Detalle</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{motivo}}</td></tr></table></td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:32px 40px 44px;text-align:center;border-radius:0 0 20px 20px"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td align="center" bgcolor="#ff5a1f" style="border-radius:999px;background:#ff5a1f;background-image:linear-gradient(135deg,#ff4b22,#ff8a1f)"><a href="{{link}}" target="_blank" style="display:inline-block;padding:16px 36px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;font-weight:700;line-height:20px;color:#ffffff;text-decoration:none;border-radius:999px">Ver el botón de arrepentimiento</a></td></tr></table></td></tr><tr><td style="padding:16px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;border-radius:20px"><tr><td align="center" style="padding:32px 32px 28px;text-align:center"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Dark_majzi0" alt="NinjaPOS" height="26" style="display:block;margin:0 auto 10px;height:26px;border:0" /><p style="margin:0 0 20px;font-size:13px;line-height:1.5;color:#6b7280">Vendé, cobrá y controlá tu negocio desde una sola pantalla.</p><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td style="padding:0 8px 0 0;font-size:12px;line-height:18px;color:#9ca3af">Un producto de</td><td><a href="https://soft.ninja" target="_blank" style="text-decoration:none"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_Soft_Dark_h9aklw" alt="Ninja Soft" height="18" style="display:block;height:18px;border:0" /></a></td></tr></table><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:24px 0 18px"><div style="height:1px;line-height:1px;font-size:1px;background:#f0eff5">&nbsp;</div></td></tr></table><p style="margin:0 0 14px;font-size:13px;line-height:1.6"><a href="https://pos.soft.ninja/login" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">pos.soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://soft.ninja" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://www.instagram.com/ninjasoft.latam/" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">Instagram</a></p><p style="margin:0 0 6px;font-size:12px;line-height:1.6;color:#9ca3af">Urquiza 3164 &middot; Rosario, Santa Fe, Argentina</p><p style="margin:0;font-size:11px;line-height:1.6;color:#b0b3ba">Recibiste este email porque pediste la revocación de una contratación de NinjaPOS con esta dirección.</p></td></tr></table></td></tr></table></td></tr></table></body></html>$tpl$)
on conflict (key) do nothing;

-- -----------------------------------------------------------------------------
-- C) Helpers (sin EXECUTE para anon ni authenticated)
-- -----------------------------------------------------------------------------

-- Escape HTML de lo que va dentro de un email.
create or replace function public._withdrawal_html(p text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select replace(replace(replace(replace(replace(coalesce(p, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;'), '''', '&#39;')
$$;
revoke all on function public._withdrawal_html(text) from public, anon, authenticated;

-- Código de identificación: ARR-AAMMDD-XXXXXX (hex), único.
create or replace function public._withdrawal_new_code()
returns text
language plpgsql
volatile
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text;
begin
  loop
    v_code := 'ARR-' || to_char(now() at time zone 'America/Argentina/Buenos_Aires', 'YYMMDD') || '-'
              || upper(encode(extensions.gen_random_bytes(3), 'hex'));
    exit when not exists (select 1 from platform_withdrawal_requests where code = v_code);
  end loop;
  return v_code;
end;
$$;
revoke all on function public._withdrawal_new_code() from public, anon, authenticated;

-- Contratación y plazo del negocio.
create or replace function public.platform_withdrawal_contract(p_tenant uuid)
returns table (subscription_id uuid, contracted_at timestamptz, deadline_date date, is_lifetime boolean, in_term_today boolean)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub   subscriptions%rowtype;
  v_first timestamptz;
begin
  select * into v_sub from subscriptions s where s.tenant_id = p_tenant;
  if not found then
    return;
  end if;
  select min(p.paid_at) into v_first
    from platform_payments p
   where p.tenant_id = p_tenant
     and p.status not in ('rejected', 'pending_verification');
  subscription_id := v_sub.id;
  contracted_at   := greatest(v_sub.created_at, coalesce(v_first, v_sub.created_at));
  deadline_date   := platform_ar_date(contracted_at) + 10;
  is_lifetime     := coalesce(v_sub.is_lifetime, false);
  in_term_today   := not is_lifetime and platform_ar_date(now()) <= deadline_date;
  return next;
end;
$$;
revoke all on function public.platform_withdrawal_contract(uuid) from public, anon, authenticated;

-- Email de resolución (aprobado, reintegrado o rechazado).
create or replace function public._withdrawal_notify_resolved(p_req platform_withdrawal_requests)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_estado text := case p_req.status
                     when 'approved' then 'Aprobado'
                     when 'refunded' then 'Reintegrado'
                     when 'rejected_out_of_term' then 'Rechazado por fuera de término'
                     when 'rejected_no_contract' then 'Rechazado'
                     else 'Recibido'
                   end;
  v_detalle text := case p_req.status
                      when 'approved' then 'Cancelamos la suscripción y estamos procesando el reintegro de todo lo pagado.'
                      when 'refunded' then
                        case when coalesce(p_req.refund_amount_cents, 0) > 0
                             then 'Reintegramos $ ' || replace(to_char(p_req.refund_amount_cents / 100.0, 'FM999999990.00'), '.', ',') || ' por el medio de pago original.'
                             else 'La suscripción quedó cancelada; no había pagos para reintegrar.'
                        end
                      else coalesce(p_req.resolution_note, '')
                    end;
begin
  perform enqueue_system_email(
    p_req.tenant_id, p_req.email, 'withdrawal_resolved',
    jsonb_build_object('codigo', p_req.code, 'estado', v_estado, 'motivo', _withdrawal_html(v_detalle),
                       'link', 'https://pos.soft.ninja/arrepentimiento'),
    'Tu pedido de arrepentimiento ' || p_req.code || ': ' || v_estado,
    '<p>Tu pedido de arrepentimiento <b>' || p_req.code || '</b> quedó: ' || v_estado || '.</p><p>' || _withdrawal_html(v_detalle) || '</p>');
end;
$$;
revoke all on function public._withdrawal_notify_resolved(platform_withdrawal_requests) from public, anon, authenticated;

-- Email con el código (al recibir el pedido).
create or replace function public._withdrawal_notify_received(p_req platform_withdrawal_requests)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_fecha text := to_char(p_req.created_at at time zone 'America/Argentina/Buenos_Aires', 'DD/MM/YYYY HH24:MI');
  v_plazo text := case when p_req.deadline_date is null
                       then '10 días corridos desde la contratación'
                       else 'Hasta el ' || to_char(p_req.deadline_date, 'DD/MM/YYYY') || ' (10 días corridos)'
                  end;
begin
  perform enqueue_system_email(
    p_req.tenant_id, p_req.email, 'withdrawal_received',
    jsonb_build_object('codigo', p_req.code, 'fecha', v_fecha, 'plazo', v_plazo,
                       'link', 'https://pos.soft.ninja/arrepentimiento'),
    'Recibimos tu pedido de arrepentimiento (' || p_req.code || ')',
    '<p>Recibimos tu pedido de arrepentimiento. Código de identificación: <b>' || p_req.code || '</b>.</p>');
end;
$$;
revoke all on function public._withdrawal_notify_received(platform_withdrawal_requests) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) Web pública (anon): /arrepentimiento
-- -----------------------------------------------------------------------------
create or replace function public.public_withdrawal_request(
  p_email   text,
  p_doc     text,
  p_name    text default null,
  p_reason  text default null,
  p_website text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_email   text := lower(btrim(coalesce(p_email, '')));
  v_doc     text := regexp_replace(coalesce(p_doc, ''), '[^0-9]', '', 'g');
  v_name    text := nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
  v_reason  text := nullif(btrim(coalesce(p_reason, '')), '');
  v_ip      text;
  v_tenants uuid[];
  v_tenant  uuid;
  v_sub     uuid;
  v_contr   timestamptz;
  v_dead    date;
  v_req     platform_withdrawal_requests%rowtype;
begin
  -- Honeypot: un bot que completa el campo oculto recibe un "ok" sin pedido.
  if nullif(btrim(coalesce(p_website, '')), '') is not null then
    return jsonb_build_object('ok', true, 'code', null);
  end if;
  if char_length(v_email) > 254 or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'invalid_email' using errcode = '22023';
  end if;
  if char_length(v_doc) not between 7 and 11 then
    raise exception 'invalid_doc' using errcode = '22023';
  end if;
  if char_length(coalesce(v_name, '')) > 120 then
    raise exception 'name_too_long' using errcode = '22023';
  end if;
  if char_length(coalesce(v_reason, '')) > 1000 then
    raise exception 'reason_too_long' using errcode = '22023';
  end if;

  v_ip := _public_request_ip();
  if not _public_rate_hit('public_withdrawal_request:ip', v_ip, 5, interval '10 minutes')
     or not _public_rate_hit('public_withdrawal_request:email', v_email, 3, interval '10 minutes')
     or not _public_rate_hit('public_withdrawal_request:all', 'all', 300, interval '10 minutes') then
    raise exception 'rate_limited';
  end if;

  -- Mismo email y documento en las últimas 24 h: el mismo pedido.
  select * into v_req
    from platform_withdrawal_requests r
   where lower(r.email) = v_email and r.doc_number = v_doc
     and r.created_at > now() - interval '24 hours'
   order by r.created_at desc
   limit 1;
  if found then
    return jsonb_build_object('ok', true, 'code', v_req.code, 'created_at', v_req.created_at, 'duplicate', true);
  end if;

  -- Vinculación: el email es del dueño activo de exactamente un negocio.
  select array_agg(distinct tu.tenant_id) into v_tenants
    from tenant_users tu
    join users u on u.id = tu.user_id
   where lower(u.email) = v_email and tu.role = 'owner' and tu.status = 'active';
  if coalesce(array_length(v_tenants, 1), 0) = 1 then
    v_tenant := v_tenants[1];
    select c.subscription_id, c.contracted_at, c.deadline_date into v_sub, v_contr, v_dead
      from platform_withdrawal_contract(v_tenant) c;
  end if;

  insert into platform_withdrawal_requests (code, tenant_id, subscription_id, source, email, doc_number, full_name, reason,
                                            contracted_at, deadline_date)
  values (_withdrawal_new_code(), v_tenant, v_sub, 'public', v_email, v_doc, v_name, v_reason,
          v_contr, v_dead)
  returning * into v_req;

  perform _withdrawal_notify_received(v_req);

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'platform_withdrawal_request', v_req.id, 'withdrawal_requested',
          jsonb_build_object('code', v_req.code, 'source', 'public', 'matched_tenant', v_tenant is not null,
                             'deadline_date', v_req.deadline_date));

  return jsonb_build_object('ok', true, 'code', v_req.code, 'created_at', v_req.created_at);
end;
$$;

comment on function public.public_withdrawal_request(text, text, text, text, text) is
  'FIS-055 (ADR-237): botón de arrepentimiento público (sin registro). Rate limit 5/10 min por IP, 3/10 min por email, 300/10 min global; dedupe 24 h. Devuelve el código y lo manda por email.';

revoke all on function public.public_withdrawal_request(text, text, text, text, text) from public;
grant execute on function public.public_withdrawal_request(text, text, text, text, text) to anon, authenticated;

-- -----------------------------------------------------------------------------
-- E) Panel del dueño
-- -----------------------------------------------------------------------------
create or replace function public.my_withdrawal_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tid uuid := current_tenant_id();
  v_c   record;
  v_req platform_withdrawal_requests%rowtype;
begin
  if v_tid is null or not is_tenant_owner() then
    return null;
  end if;
  select * into v_c from platform_withdrawal_contract(v_tid);
  if v_c.subscription_id is null then
    return jsonb_build_object('eligible', false, 'request', null);
  end if;
  select * into v_req from platform_withdrawal_requests r
   where r.tenant_id = v_tid
     and (r.status in ('approved', 'refunded')
          or (r.source = 'owner' and r.status in ('received', 'rejected_out_of_term')))
   order by r.created_at desc limit 1;
  return jsonb_build_object(
    'eligible', v_c.in_term_today and v_req.id is null,
    'in_term', v_c.in_term_today,
    'is_lifetime', v_c.is_lifetime,
    'contracted_at', v_c.contracted_at,
    'deadline_date', v_c.deadline_date,
    'request', case when v_req.id is null then null else jsonb_build_object(
      'code', v_req.code, 'status', v_req.status, 'created_at', v_req.created_at,
      'resolution_note', v_req.resolution_note, 'refund_amount_cents', v_req.refund_amount_cents) end);
end;
$$;
revoke all on function public.my_withdrawal_status() from public, anon;
grant execute on function public.my_withdrawal_status() to authenticated;

create or replace function public.owner_withdraw_subscription(p_reason text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_tid    uuid := current_tenant_id();
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_email  text;
  v_c      record;
  v_req    platform_withdrawal_requests%rowtype;
  v_old    boolean;
begin
  if v_tid is null or not is_tenant_owner() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if char_length(coalesce(v_reason, '')) > 1000 then
    raise exception 'reason_too_long' using errcode = '22023';
  end if;
  -- Dos clics a la vez: un solo pedido.
  perform pg_advisory_xact_lock(hashtextextended('platform_withdrawal:' || v_tid::text, 0));

  -- Un pedido vigente o ya rechazado por plazo: se devuelve el mismo. Un
  -- pedido de la web pública todavía sin resolver no cuenta (lo puede haber
  -- hecho un tercero con el email del dueño).
  select * into v_req from platform_withdrawal_requests r
   where r.tenant_id = v_tid
     and (r.status in ('approved', 'refunded')
          or (r.source = 'owner' and r.status in ('received', 'rejected_out_of_term')))
   order by r.created_at desc limit 1;
  if found then
    return jsonb_build_object('code', v_req.code, 'status', v_req.status, 'deadline_date', v_req.deadline_date,
                              'resolution_note', v_req.resolution_note, 'existing', true);
  end if;

  select * into v_c from platform_withdrawal_contract(v_tid);
  if v_c.subscription_id is null then
    raise exception 'subscription_not_found' using errcode = 'P0002';
  end if;
  if v_c.is_lifetime then
    raise exception 'not_applicable' using errcode = '22023';
  end if;
  select lower(u.email) into v_email from users u where u.id = auth.uid();
  if v_email is null then
    raise exception 'email_not_found' using errcode = 'P0002';
  end if;

  if v_c.in_term_today then
    insert into platform_withdrawal_requests (code, tenant_id, subscription_id, source, requested_by, email, reason,
                                              contracted_at, deadline_date)
    values (_withdrawal_new_code(), v_tid, v_c.subscription_id, 'owner', auth.uid(), v_email, v_reason,
            v_c.contracted_at, v_c.deadline_date)
    returning * into v_req;

    -- Frena el próximo cobro mientras el staff lo resuelve.
    select cancel_at_period_end into v_old from subscriptions where tenant_id = v_tid;
    update subscriptions set cancel_at_period_end = true, updated_at = now() where tenant_id = v_tid;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
    values (v_tid, auth.uid(), 'subscriptions', v_tid, 'withdrawal_cancel_scheduled',
            jsonb_build_object('cancel_at_period_end', coalesce(v_old, false)),
            jsonb_build_object('cancel_at_period_end', true, 'code', v_req.code));

    perform _withdrawal_notify_received(v_req);
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tid, auth.uid(), 'platform_withdrawal_request', v_req.id, 'withdrawal_requested',
            jsonb_build_object('code', v_req.code, 'source', 'owner', 'deadline_date', v_req.deadline_date));
  else
    insert into platform_withdrawal_requests (code, tenant_id, subscription_id, source, requested_by, email, reason, status,
                                              contracted_at, deadline_date, resolution_note, resolved_at)
    values (_withdrawal_new_code(), v_tid, v_c.subscription_id, 'owner', auth.uid(), v_email, v_reason, 'rejected_out_of_term',
            v_c.contracted_at, v_c.deadline_date,
            'Fuera de término: el plazo de 10 días corridos venció el ' || to_char(v_c.deadline_date, 'DD/MM/YYYY') || '.',
            now())
    returning * into v_req;

    perform _withdrawal_notify_resolved(v_req);
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, reason)
    values (v_tid, auth.uid(), 'platform_withdrawal_request', v_req.id, 'withdrawal_rejected',
            jsonb_build_object('code', v_req.code, 'source', 'owner', 'status', v_req.status, 'deadline_date', v_req.deadline_date),
            v_req.resolution_note);
  end if;

  return jsonb_build_object('code', v_req.code, 'status', v_req.status, 'deadline_date', v_req.deadline_date,
                            'resolution_note', v_req.resolution_note, 'existing', false);
end;
$$;
revoke all on function public.owner_withdraw_subscription(text) from public, anon;
grant execute on function public.owner_withdraw_subscription(text) to authenticated;

-- -----------------------------------------------------------------------------
-- F) Bandeja de Cobranzas (staff)
-- -----------------------------------------------------------------------------
create or replace function public.internal_withdrawal_requests(p_status text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_out jsonb;
begin
  -- Datos personales (email, documento): sólo operadores de cobranza.
  perform platform_assert_billing_operator();
  select coalesce(jsonb_agg(x order by x.created_at desc), '[]'::jsonb) into v_out
    from (
      select r.id, r.code, r.tenant_id, t.name as tenant_name, r.source, r.email, r.doc_number, r.full_name, r.reason,
             r.status, r.contracted_at, r.deadline_date,
             (r.deadline_date is null or platform_ar_date(r.created_at) <= r.deadline_date) as in_term,
             r.refund_plan, r.refund_amount_cents, r.refund_method, r.refund_reference, r.resolution_note,
             r.approved_at, r.refunded_at, r.resolved_at, r.created_at
        from platform_withdrawal_requests r
        left join tenants t on t.id = r.tenant_id
       where p_status is null or r.status = p_status
       order by r.created_at desc
       limit 200
    ) x;
  return v_out;
end;
$$;
revoke all on function public.internal_withdrawal_requests(text) from public, anon;
grant execute on function public.internal_withdrawal_requests(text) to authenticated;

-- Para la Edge platform_withdrawal_refund: pagos a reintegrar del pedido.
create or replace function public.internal_withdrawal_refund_plan(p_request uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_role text := platform_assert_billing_operator();
  v_req  platform_withdrawal_requests%rowtype;
begin
  select * into v_req from platform_withdrawal_requests where id = p_request;
  if not found then
    raise exception 'request_not_found' using errcode = 'P0002';
  end if;
  return jsonb_build_object('id', v_req.id, 'code', v_req.code, 'status', v_req.status, 'tenant_id', v_req.tenant_id,
                            'role', v_role, 'plan', coalesce(v_req.refund_plan, '{}'::jsonb));
end;
$$;
revoke all on function public.internal_withdrawal_refund_plan(uuid) from public, anon;
grant execute on function public.internal_withdrawal_refund_plan(uuid) to authenticated;

-- Plan de reintegro del negocio desde la contratación: pagos aprobados, los
-- cargos que pagaron y los cargos abiertos (sin cobrar) desde la contratación.
create or replace function public._withdrawal_build_plan(p_tenant uuid, p_contracted timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_pays    jsonb;
  v_charges jsonb;
  v_total   bigint;
begin
  select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'method', p.method, 'provider', p.provider,
                                               'external_id', p.external_id, 'amount_cents', p.amount_cents,
                                               'paid_at', p.paid_at) order by p.paid_at, p.id), '[]'::jsonb),
         coalesce(sum(p.amount_cents), 0)
    into v_pays, v_total
    from platform_payments p
   where p.tenant_id = p_tenant and p.status = 'approved' and p.paid_at >= p_contracted;

  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'description', c.description, 'total_cents', c.total_cents)
                            order by c.created_at, c.id), '[]'::jsonb)
    into v_charges
    from platform_charges c
   where c.tenant_id = p_tenant
     and c.voided_at is null and c.status not in ('voided', 'written_off')
     and (
       (c.created_at >= p_contracted and c.status in ('open', 'partially_paid'))
       or c.id in (
         select l2.charge_id
           from platform_payments p
           join platform_ledger l on l.payment_id = p.id and l.kind = 'payment'
           join platform_allocations a on a.credit_movement_id = l.id and a.released_at is null
           join platform_ledger l2 on l2.id = a.debit_movement_id
          where p.tenant_id = p_tenant and p.status = 'approved' and p.paid_at >= p_contracted
            and l2.charge_id is not null)
     );
  return jsonb_build_object('payments', v_pays, 'charges', v_charges, 'total_cents', v_total);
end;
$$;
revoke all on function public._withdrawal_build_plan(uuid, timestamptz) from public, anon, authenticated;

-- Núcleo del reintegro (idempotente). Lo llaman internal_withdrawal_resolve
-- (sin nada para reintegrar) e internal_withdrawal_mark_refunded.
create or replace function public._withdrawal_apply_refund(
  p_request   uuid,
  p_method    text,
  p_reference text,
  p_detail    jsonb,
  p_actor     uuid
)
returns platform_withdrawal_requests
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_req     platform_withdrawal_requests%rowtype;
  v_reason  text;
  v_item    jsonb;
  v_charge  platform_charges%rowtype;
  v_pay     platform_payments%rowtype;
  v_debit   platform_ledger%rowtype;
  v_credit  platform_ledger%rowtype;
  v_mov     uuid;
  v_before  bigint;
begin
  select * into v_req from platform_withdrawal_requests where id = p_request for update;
  if not found then
    raise exception 'request_not_found' using errcode = 'P0002';
  end if;
  if v_req.status = 'refunded' then
    return v_req;
  end if;
  if v_req.status <> 'approved' then
    raise exception 'request_not_approved' using errcode = '22023';
  end if;

  perform platform_lock_tenant(v_req.tenant_id);
  -- Un pago que entró después de aprobar no está en el plan congelado: hay
  -- que volver a aprobar (recongela el plan) antes de reintegrar.
  if exists (
    select 1
      from jsonb_array_elements(_withdrawal_build_plan(v_req.tenant_id, v_req.contracted_at) -> 'payments') f
     where not exists (select 1 from jsonb_array_elements(coalesce(v_req.refund_plan -> 'payments', '[]'::jsonb)) o
                        where o ->> 'id' = f ->> 'id')
  ) then
    raise exception 'plan_outdated' using errcode = '22023';
  end if;
  v_before := platform_tenant_balance(v_req.tenant_id);
  v_reason := 'Arrepentimiento ' || v_req.code || ' (Ley 24.240 art. 34)';

  -- 1) Cargos: anulación (charge_void) y NC pendiente de H130.
  for v_item in select * from jsonb_array_elements(coalesce(v_req.refund_plan -> 'charges', '[]'::jsonb)) loop
    select * into v_charge from platform_charges where id = (v_item ->> 'id')::uuid for update;
    continue when not found or v_charge.voided_at is not null or v_charge.status in ('voided', 'written_off');
    select * into v_debit from platform_ledger where charge_id = v_charge.id and kind in ('charge', 'interest');
    v_mov := null;
    if v_debit.id is not null then
      update platform_allocations
         set released_at = now(), released_by = p_actor, release_reason = v_reason
       where debit_movement_id = v_debit.id and released_at is null;
      v_mov := platform_post_movement(v_req.tenant_id, 'charge_void', -v_debit.amount_cents, platform_ar_date(now()), null,
                                      'Anulación por arrepentimiento: ' || v_charge.description, v_reason, v_charge.id, null,
                                      v_debit.id, 'wdr-void:' || v_charge.id::text, p_actor);
      insert into platform_allocations (tenant_id, credit_movement_id, debit_movement_id, amount_cents, created_by)
      select v_req.tenant_id, v_mov, v_debit.id, v_debit.amount_cents, p_actor
       where not exists (select 1 from platform_allocations a
                          where a.credit_movement_id = v_mov and a.debit_movement_id = v_debit.id and a.released_at is null);
    end if;
    update platform_charges
       set status = 'voided', voided_at = now(), voided_by = p_actor, void_reason = v_reason
     where id = v_charge.id;
    -- NC sólo de lo que se cobró (lo abierto nunca se facturó).
    if v_charge.total_cents > 0 and v_charge.status in ('paid', 'partially_paid') then
      insert into platform_fiscal_pending (tenant_id, kind, concept, amount_cents, ledger_movement_id, charge_id, idempotency_key, note)
      values (v_req.tenant_id, 'credit_note', 'withdrawal', v_charge.total_cents, v_mov, v_charge.id,
              'wdr-nc:' || v_charge.id::text, v_reason)
      on conflict (idempotency_key) do nothing;
    end if;
  end loop;

  -- 2) Pagos: reintegro (refund al debe, compensa el pago).
  for v_item in select * from jsonb_array_elements(coalesce(v_req.refund_plan -> 'payments', '[]'::jsonb)) loop
    select * into v_pay from platform_payments where id = (v_item ->> 'id')::uuid for update;
    continue when not found or v_pay.status <> 'approved';
    select * into v_credit from platform_ledger where payment_id = v_pay.id and kind = 'payment';
    if v_credit.id is not null then
      update platform_allocations
         set released_at = now(), released_by = p_actor, release_reason = v_reason
       where credit_movement_id = v_credit.id and released_at is null;
      v_mov := platform_post_movement(v_req.tenant_id, 'refund', v_pay.amount_cents, platform_ar_date(now()), platform_ar_date(now()),
                                      'Reintegro por arrepentimiento', v_reason, null, v_pay.id, v_credit.id,
                                      'wdr-rev:' || v_pay.id::text, p_actor);
      insert into platform_allocations (tenant_id, credit_movement_id, debit_movement_id, amount_cents, created_by)
      select v_req.tenant_id, v_credit.id, v_mov, v_pay.amount_cents, p_actor
       where not exists (select 1 from platform_allocations a
                          where a.credit_movement_id = v_credit.id and a.debit_movement_id = v_mov and a.released_at is null);
    end if;
    update platform_payments set status = 'refunded' where id = v_pay.id;
  end loop;

  perform platform_auto_allocate(v_req.tenant_id, p_actor);

  update platform_withdrawal_requests
     set status = 'refunded', refund_method = p_method, refund_reference = nullif(btrim(coalesce(p_reference, '')), ''),
         refund_detail = p_detail, refunded_at = now(), refunded_by = p_actor,
         resolved_at = now(), resolved_by = p_actor
   where id = p_request
  returning * into v_req;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data, reason)
  values (v_req.tenant_id, p_actor, 'platform_withdrawal_request', v_req.id, 'withdrawal_refunded',
          jsonb_build_object('balance_cents', v_before, 'status', 'approved'),
          jsonb_build_object('balance_cents', platform_tenant_balance(v_req.tenant_id), 'status', 'refunded',
                             'code', v_req.code, 'method', p_method, 'amount_cents', v_req.refund_amount_cents),
          v_reason);
  perform _withdrawal_notify_resolved(v_req);
  return v_req;
end;
$$;
revoke all on function public._withdrawal_apply_refund(uuid, text, text, jsonb, uuid) from public, anon, authenticated;

create or replace function public.internal_withdrawal_resolve(
  p_request uuid,
  p_action  text,
  p_tenant  uuid default null,
  p_note    text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_role    text := platform_assert_billing_operator();
  v_note    text := nullif(btrim(coalesce(p_note, '')), '');
  v_req     platform_withdrawal_requests%rowtype;
  v_tenant  uuid;
  v_c       record;
  v_in_term boolean;
  v_plan    jsonb;
  v_total   bigint;
  v_target  text := case p_action when 'approve' then 'approved'
                                  when 'reject_out_of_term' then 'rejected_out_of_term'
                                  when 'reject_no_contract' then 'rejected_no_contract' end;
begin
  if v_target is null then
    raise exception 'invalid_action' using errcode = '22023';
  end if;
  if char_length(coalesce(v_note, '')) > 1000 then
    raise exception 'reason_too_long' using errcode = '22023';
  end if;
  select * into v_req from platform_withdrawal_requests where id = p_request for update;
  if not found then
    raise exception 'request_not_found' using errcode = 'P0002';
  end if;
  if v_req.status <> 'received' then
    -- Aprobar de nuevo un pedido aprobado (sin reintegrar) vuelve a congelar
    -- el plan: suma un pago que haya entrado después de la aprobación.
    if v_target = 'approved' and v_req.status = 'approved' then
      perform platform_lock_tenant(v_req.tenant_id);
      v_plan := _withdrawal_build_plan(v_req.tenant_id, v_req.contracted_at);
      if v_plan is distinct from v_req.refund_plan then
        update platform_withdrawal_requests
           set refund_plan = v_plan, refund_amount_cents = (v_plan ->> 'total_cents')::bigint
         where id = p_request
        returning * into v_req;
        insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
        values (v_req.tenant_id, auth.uid(), 'platform_withdrawal_request', v_req.id, 'withdrawal_plan_refreshed',
                jsonb_build_object('code', v_req.code, 'refund_cents', v_req.refund_amount_cents, 'role', v_role));
      end if;
      return to_jsonb(v_req);
    end if;
    -- Idempotente: repetir la misma resolución devuelve el pedido.
    if v_req.status = v_target or (v_target = 'approved' and v_req.status = 'refunded') then
      return to_jsonb(v_req);
    end if;
    raise exception 'already_resolved' using errcode = '22023';
  end if;
  if p_tenant is not null and v_req.tenant_id is not null and p_tenant <> v_req.tenant_id then
    raise exception 'tenant_mismatch' using errcode = '22023';
  end if;
  v_tenant := coalesce(v_req.tenant_id, p_tenant);

  if p_action = 'reject_no_contract' then
    -- El pedido del dueño siempre tiene contratación (y ya programó la baja).
    if v_req.source = 'owner' then
      raise exception 'owner_request_has_contract' using errcode = '22023';
    end if;
    v_note := platform_assert_reason(v_note);
    update platform_withdrawal_requests
       set status = 'rejected_no_contract', tenant_id = v_tenant, resolution_note = v_note,
           resolved_at = now(), resolved_by = auth.uid()
     where id = p_request
    returning * into v_req;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, reason)
    values (v_tenant, auth.uid(), 'platform_withdrawal_request', v_req.id, 'withdrawal_rejected',
            jsonb_build_object('code', v_req.code, 'status', v_req.status, 'role', v_role), v_note);
    perform _withdrawal_notify_resolved(v_req);
    return to_jsonb(v_req);
  end if;

  if v_tenant is null then
    raise exception 'tenant_required' using errcode = '22023';
  end if;
  if not exists (select 1 from tenants where id = v_tenant) then
    raise exception 'tenant_not_found' using errcode = 'P0002';
  end if;
  select * into v_c from platform_withdrawal_contract(v_tenant);
  if v_c.subscription_id is null then
    raise exception 'subscription_not_found' using errcode = 'P0002';
  end if;
  -- El plazo se mide a la fecha del PEDIDO, no a la de la resolución.
  v_in_term := not v_c.is_lifetime and platform_ar_date(v_req.created_at) <= v_c.deadline_date;

  if p_action = 'reject_out_of_term' then
    if v_in_term then
      raise exception 'in_term' using errcode = '22023';
    end if;
    update platform_withdrawal_requests
       set status = 'rejected_out_of_term', tenant_id = v_tenant, subscription_id = v_c.subscription_id,
           contracted_at = v_c.contracted_at, deadline_date = v_c.deadline_date,
           resolution_note = coalesce(v_note, 'Fuera de término: el plazo de 10 días corridos venció el '
                                              || to_char(v_c.deadline_date, 'DD/MM/YYYY') || '.'),
           resolved_at = now(), resolved_by = auth.uid()
     where id = p_request
    returning * into v_req;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, reason)
    values (v_tenant, auth.uid(), 'platform_withdrawal_request', v_req.id, 'withdrawal_rejected',
            jsonb_build_object('code', v_req.code, 'status', v_req.status, 'deadline_date', v_req.deadline_date, 'role', v_role),
            v_req.resolution_note);
    perform _withdrawal_notify_resolved(v_req);
    return to_jsonb(v_req);
  end if;

  -- approve
  if not v_in_term then
    raise exception 'out_of_term' using errcode = '22023',
      detail = format('Plazo vencido el %s', to_char(v_c.deadline_date, 'DD/MM/YYYY'));
  end if;
  perform platform_lock_tenant(v_tenant);

  -- Plan de reintegro: pagos aprobados desde la contratación, los cargos que
  -- pagaron y los cargos abiertos desde la contratación.
  v_plan  := _withdrawal_build_plan(v_tenant, v_c.contracted_at);
  v_total := (v_plan ->> 'total_cents')::bigint;

  -- Cancelación inmediata (mismo criterio que internal_set_subscription_status).
  update subscriptions
     set status = 'cancelled', cancel_at_period_end = true,
         current_period_end = least(coalesce(current_period_end, now()), now()), updated_at = now()
   where tenant_id = v_tenant;
  update tenants set status = 'cancelled', updated_at = now() where id = v_tenant;

  update platform_withdrawal_requests
     set status = 'approved', tenant_id = v_tenant, subscription_id = v_c.subscription_id,
         contracted_at = v_c.contracted_at, deadline_date = v_c.deadline_date,
         refund_plan = v_plan,
         refund_amount_cents = v_total, resolution_note = v_note,
         approved_at = now(), approved_by = auth.uid()
   where id = p_request
  returning * into v_req;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, reason)
  values (v_tenant, auth.uid(), 'platform_withdrawal_request', v_req.id, 'withdrawal_approved',
          jsonb_build_object('code', v_req.code, 'refund_cents', v_total, 'payments', jsonb_array_length(v_plan -> 'payments'),
                             'charges', jsonb_array_length(v_plan -> 'charges'), 'subscription_status', 'cancelled', 'role', v_role),
          v_note);

  if v_total = 0 then
    -- Nada que devolver: anula los cargos abiertos y cierra el pedido.
    v_req := _withdrawal_apply_refund(p_request, 'none', null, null, auth.uid());
  else
    perform _withdrawal_notify_resolved(v_req);
  end if;
  return to_jsonb(v_req);
end;
$$;
revoke all on function public.internal_withdrawal_resolve(uuid, text, uuid, text) from public, anon;
grant execute on function public.internal_withdrawal_resolve(uuid, text, uuid, text) to authenticated;

create or replace function public.internal_withdrawal_mark_refunded(
  p_request   uuid,
  p_method    text,
  p_reference text default null,
  p_detail    jsonb default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_role text := platform_assert_billing_operator();
  v_req  platform_withdrawal_requests%rowtype;
begin
  if p_method is null or p_method not in ('mp', 'transfer', 'cash', 'other') then
    raise exception 'invalid_method' using errcode = '22023';
  end if;
  if char_length(coalesce(p_reference, '')) > 500 then
    raise exception 'reference_too_long' using errcode = '22023';
  end if;
  if p_method in ('transfer', 'other') and char_length(btrim(coalesce(p_reference, ''))) < 3 then
    raise exception 'reference_required' using errcode = '22023';
  end if;
  v_req := _withdrawal_apply_refund(p_request, p_method, p_reference,
                                    coalesce(p_detail, '{}'::jsonb) || jsonb_build_object('role', v_role), auth.uid());
  return to_jsonb(v_req);
end;
$$;
revoke all on function public.internal_withdrawal_mark_refunded(uuid, text, text, jsonb) from public, anon;
grant execute on function public.internal_withdrawal_mark_refunded(uuid, text, text, jsonb) to authenticated;
