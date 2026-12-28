-- =============================================================================
-- 20270205150000_fis053_platform_auto_invoice  (FIS-053 · ADR-245)
-- Facturación automática de la plataforma: interruptor, demora y cron.
--
-- Cuando un pago se imputa (on_payment) o se genera un cargo (on_charge) queda
-- un documento PROGRAMADO en platform_auto_documents (scheduled_at = ahora +
-- la demora). El cron platform-auto-invoice (Edge platform_auto_invoice, cada
-- 10 min) reclama los vencidos, arma el PDF en el servidor, lo sube al bucket
-- privado system-email-attachments (<tenant_id>/platform-billing/<id>.pdf) y
-- llama a platform_auto_invoice_complete, que encola el email
-- platform_document_issued con el PDF en system_emails.attachments (FIS-052).
-- Un contracargo, un reintegro o la anulación del cargo dentro de la demora
-- cancela el documento programado.
--
-- Interruptor global platform_billing_settings.auto_invoice_enabled (false):
-- apagado, ningún trigger programa nada, el claim no devuelve nada y el cron
-- no llama a la Edge. Se prende sólo por internal_billing_set_auto_invoice_settings
-- (super_admin) con el checklist de producción completo (emisor activo en
-- producción, datos fiscales y certificado vigente).
--
-- Dependencia FIS-048/049 (sin desplegar): no existe platform_documents ni el
-- worker de emisión con CAE. platform_auto_documents.document_id queda nulo
-- (sin FK) hasta que FIS-048 lo enlace; mientras tanto el PDF es el
-- comprobante NO fiscal de la operación y lo dice ("no válido como factura").
--
-- Compatible hacia atrás (expand): columnas nuevas con default, tabla nueva,
-- triggers nuevos que no frenan nunca la operación (excepción → audit_logs).
-- No reescribe ninguna función existente.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Configuración global y override por negocio
-- -----------------------------------------------------------------------------
alter table public.platform_billing_settings
  add column if not exists auto_invoice_enabled boolean not null default false,
  add column if not exists invoice_trigger text not null default 'on_payment',
  add column if not exists invoice_delay_days integer not null default 0;

alter table public.platform_billing_settings drop constraint if exists platform_billing_settings_invoice_trigger_check;
alter table public.platform_billing_settings add constraint platform_billing_settings_invoice_trigger_check
  check (invoice_trigger in ('on_payment', 'on_charge'));
alter table public.platform_billing_settings drop constraint if exists platform_billing_settings_invoice_delay_check;
alter table public.platform_billing_settings add constraint platform_billing_settings_invoice_delay_check
  check (invoice_delay_days between 0 and 60);

-- null = hereda la configuración global.
alter table public.tenant_billing_terms
  add column if not exists auto_invoice_enabled boolean,
  add column if not exists invoice_trigger text,
  add column if not exists invoice_delay_days integer;

alter table public.tenant_billing_terms drop constraint if exists tenant_billing_terms_invoice_trigger_check;
alter table public.tenant_billing_terms add constraint tenant_billing_terms_invoice_trigger_check
  check (invoice_trigger is null or invoice_trigger in ('on_payment', 'on_charge'));
alter table public.tenant_billing_terms drop constraint if exists tenant_billing_terms_invoice_delay_check;
alter table public.tenant_billing_terms add constraint tenant_billing_terms_invoice_delay_check
  check (invoice_delay_days is null or invoice_delay_days between 0 and 60);

comment on column public.platform_billing_settings.auto_invoice_enabled is
  'FIS-053 (ADR-245): facturación automática de la plataforma. false = no se programa ni se manda nada.';
comment on column public.tenant_billing_terms.auto_invoice_enabled is
  'FIS-053 (ADR-245): override por negocio (null hereda; false lo excluye). Nunca prende lo que el global tiene apagado.';

-- -----------------------------------------------------------------------------
-- B) Documentos programados
-- -----------------------------------------------------------------------------
create table if not exists public.platform_auto_documents (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references public.tenants(id) on delete restrict,
  source          text not null check (source in ('payment', 'charge')),
  payment_id      uuid references public.platform_payments(id) on delete restrict,
  charge_id       uuid references public.platform_charges(id) on delete restrict,
  trigger         text not null check (trigger in ('on_payment', 'on_charge')),
  status          text not null default 'scheduled'
                    check (status in ('scheduled', 'processing', 'sent', 'cancelled', 'failed')),
  amount_cents    bigint not null check (amount_cents >= 0),
  scheduled_at    timestamptz not null,
  idempotency_key text not null unique,
  attempts        integer not null default 0,
  last_error      text,
  claimed_at      timestamptz,
  sent_at         timestamptz,
  emails          integer not null default 0,
  attachment      jsonb,
  cancelled_at    timestamptz,
  cancel_reason   text,
  -- FIS-048: el documento fiscal (platform_documents) cuando exista. Sin FK
  -- porque la tabla todavía no está.
  document_id     uuid,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint platform_auto_documents_ref check (
    (source = 'payment' and payment_id is not null) or (source = 'charge' and charge_id is not null))
);
create index if not exists platform_auto_documents_due_idx
  on public.platform_auto_documents (status, scheduled_at);
create index if not exists platform_auto_documents_tenant_idx
  on public.platform_auto_documents (tenant_id, created_at desc);
create index if not exists platform_auto_documents_payment_idx
  on public.platform_auto_documents (payment_id) where payment_id is not null;
create index if not exists platform_auto_documents_charge_idx
  on public.platform_auto_documents (charge_id) where charge_id is not null;

alter table public.platform_auto_documents enable row level security;
drop policy if exists platform_auto_documents_staff on public.platform_auto_documents;
create policy platform_auto_documents_staff on public.platform_auto_documents
  for select to authenticated using ((select internal_scope()));

revoke all on table public.platform_auto_documents from public, anon, authenticated;
grant select on table public.platform_auto_documents to authenticated;
grant all on table public.platform_auto_documents to service_role;

-- -----------------------------------------------------------------------------
-- C) Condiciones efectivas, checklist y programación
-- -----------------------------------------------------------------------------
-- Global AND override (null hereda). Los negocios exentos nunca se facturan.
create or replace function public.platform_auto_invoice_terms(p_tenant uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'enabled', s.auto_invoice_enabled
               and coalesce(bt.auto_invoice_enabled, true)
               and coalesce(platform_effective_billing_mode(p_tenant), '') <> 'exempt',
    'trigger', coalesce(bt.invoice_trigger, s.invoice_trigger),
    'delay_days', coalesce(bt.invoice_delay_days, s.invoice_delay_days))
    from platform_billing_settings s
    left join tenant_billing_terms bt on bt.tenant_id = p_tenant
   where s.id;
$$;
revoke all on function public.platform_auto_invoice_terms(uuid) from public, anon, authenticated;

-- Checklist de producción para prender el interruptor (§16.1 reducido a lo
-- que existe hoy; FIS-048 suma _platform_issuer_checklist).
create or replace function public._platform_auto_invoice_checklist()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_ip    platform_issuer_profile%rowtype;
  v_items jsonb;
begin
  select * into v_ip from platform_issuer_profile where is_active limit 1;
  v_items := jsonb_build_array(
    jsonb_build_object('key', 'issuer_production', 'label', 'Emisor activo en producción',
                       'ok', coalesce(v_ip.environment = 'produccion', false)),
    jsonb_build_object('key', 'issuer_cuit', 'label', 'CUIT de NinjaSoft cargado',
                       'ok', coalesce(regexp_replace(v_ip.cuit, '\D', '', 'g') ~ '^\d{11}$', false)),
    jsonb_build_object('key', 'issuer_data', 'label', 'Razón social, condición de IVA y domicilio',
                       'ok', coalesce(length(btrim(v_ip.razon_social)) > 0 and length(btrim(v_ip.iva_condition)) > 0
                                      and length(btrim(v_ip.domicilio_comercial)) > 0, false)),
    jsonb_build_object('key', 'certificate', 'label', 'Certificado de producción vigente',
                       'ok', arca_platform_ready('produccion')));
  return jsonb_build_object(
    'ok', not exists (select 1 from jsonb_array_elements(v_items) i where not (i ->> 'ok')::boolean),
    'items', v_items);
end;
$$;
revoke all on function public._platform_auto_invoice_checklist() from public, anon, authenticated;

-- Programa un documento (idempotente por pago o por cargo). Devuelve el id o
-- null si no corresponde.
create or replace function public._platform_auto_doc_schedule(
  p_tenant  uuid,
  p_source  text,
  p_payment uuid,
  p_charge  uuid,
  p_amount  bigint,
  p_trigger text
)
returns uuid
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_t  jsonb := platform_auto_invoice_terms(p_tenant);
  v_id uuid;
begin
  if v_t is null or not coalesce((v_t ->> 'enabled')::boolean, false) or (v_t ->> 'trigger') is distinct from p_trigger then
    return null;
  end if;
  insert into platform_auto_documents (tenant_id, source, payment_id, charge_id, trigger, amount_cents,
                                       scheduled_at, idempotency_key)
  values (p_tenant, p_source, p_payment, p_charge, p_trigger, greatest(coalesce(p_amount, 0), 0),
          now() + make_interval(days => coalesce((v_t ->> 'delay_days')::int, 0)),
          case p_source when 'payment' then 'auto:pay:' || p_payment::text else 'auto:chg:' || p_charge::text end)
  on conflict (idempotency_key) do nothing
  returning id into v_id;
  if v_id is not null then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (p_tenant, null, 'platform_auto_document', v_id, 'platform_auto_document_scheduled',
            jsonb_build_object('source', p_source, 'payment_id', p_payment, 'charge_id', p_charge,
                               'trigger', p_trigger, 'delay_days', (v_t ->> 'delay_days')::int));
  end if;
  return v_id;
end;
$$;
revoke all on function public._platform_auto_doc_schedule(uuid, text, uuid, uuid, bigint, text) from public, anon, authenticated;

-- Cancela lo programado (no lo enviado: eso se corrige con NC, FIS-054).
create or replace function public._platform_auto_doc_cancel(p_source text, p_ref uuid, p_reason text)
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  r   record;
  v_n integer := 0;
begin
  for r in
    update platform_auto_documents
       set status = 'cancelled', cancelled_at = now(), cancel_reason = p_reason, updated_at = now()
     where status in ('scheduled', 'processing', 'failed')
       and ((p_source = 'payment' and payment_id = p_ref) or (p_source = 'charge' and charge_id = p_ref))
    returning id, tenant_id
  loop
    v_n := v_n + 1;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (r.tenant_id, null, 'platform_auto_document', r.id, 'platform_auto_document_cancelled',
            jsonb_build_object('reason', p_reason, 'source', p_source, 'ref', p_ref));
  end loop;
  return v_n;
end;
$$;
revoke all on function public._platform_auto_doc_cancel(text, uuid, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) Disparos (nunca frenan el pago ni el cargo)
-- -----------------------------------------------------------------------------
-- on_payment: un pago aprobado se imputa a una deuda (no a su propia reversa).
create or replace function public.trg_platform_auto_doc_allocation()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ckind  text;
  v_pay    uuid;
  v_dkind  text;
  v_status text;
  v_amount bigint;
begin
  begin
    if not exists (select 1 from platform_billing_settings where id and auto_invoice_enabled) then
      return null;
    end if;
    select c.kind, c.payment_id into v_ckind, v_pay from platform_ledger c where c.id = new.credit_movement_id;
    if v_ckind is distinct from 'payment' or v_pay is null then
      return null;
    end if;
    select d.kind into v_dkind from platform_ledger d where d.id = new.debit_movement_id;
    if v_dkind is null or v_dkind not in ('charge', 'interest', 'adjustment_debit', 'opening_balance') then
      return null;
    end if;
    select p.status, p.amount_cents into v_status, v_amount from platform_payments p where p.id = v_pay;
    if v_status is distinct from 'approved' then
      return null;
    end if;
    perform _platform_auto_doc_schedule(new.tenant_id, 'payment', v_pay, null, v_amount, 'on_payment');
  exception when others then
    begin
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
      values (new.tenant_id, null, 'platform_auto_document', null, 'platform_auto_document_hook_failed',
              jsonb_build_object('error', sqlerrm, 'allocation_id', new.id));
    exception when others then
      null;
    end;
  end;
  return null;
end;
$$;
revoke all on function public.trg_platform_auto_doc_allocation() from public, anon, authenticated;
drop trigger if exists platform_allocations_auto_doc on public.platform_allocations;
create trigger platform_allocations_auto_doc after insert on public.platform_allocations
  for each row execute function public.trg_platform_auto_doc_allocation();

-- on_charge: alta de un cargo (los punitorios van por ND, platform_fiscal_pending)
-- y cancelación si se anula.
create or replace function public.trg_platform_auto_doc_charge()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  begin
    if tg_op = 'INSERT' then
      if new.kind <> 'interest' and new.voided_at is null and new.status <> 'voided' and new.total_cents > 0
         and exists (select 1 from platform_billing_settings where id and auto_invoice_enabled) then
        perform _platform_auto_doc_schedule(new.tenant_id, 'charge', null, new.id, new.total_cents, 'on_charge');
      end if;
    elsif tg_op = 'UPDATE' and (old.voided_at is null and new.voided_at is not null
                                or old.status <> 'voided' and new.status = 'voided') then
      perform _platform_auto_doc_cancel('charge', new.id, 'charge_void');
    end if;
  exception when others then
    begin
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
      values (new.tenant_id, null, 'platform_auto_document', null, 'platform_auto_document_hook_failed',
              jsonb_build_object('error', sqlerrm, 'charge_id', new.id));
    exception when others then
      null;
    end;
  end;
  return null;
end;
$$;
revoke all on function public.trg_platform_auto_doc_charge() from public, anon, authenticated;
drop trigger if exists platform_charges_auto_doc on public.platform_charges;
create trigger platform_charges_auto_doc after insert or update on public.platform_charges
  for each row execute function public.trg_platform_auto_doc_charge();

-- Contracargo o reintegro: por el movimiento compensatorio del ledger y por el
-- estado del pago (las dos vías; la segunda llamada no encuentra nada).
create or replace function public.trg_platform_auto_doc_ledger()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  begin
    if new.kind in ('payment_reversal', 'refund') and new.payment_id is not null then
      perform _platform_auto_doc_cancel('payment', new.payment_id,
                                        case new.kind when 'payment_reversal' then 'chargeback' else 'refund' end);
    end if;
  exception when others then
    begin
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
      values (new.tenant_id, null, 'platform_auto_document', null, 'platform_auto_document_hook_failed',
              jsonb_build_object('error', sqlerrm, 'ledger_id', new.id));
    exception when others then
      null;
    end;
  end;
  return null;
end;
$$;
revoke all on function public.trg_platform_auto_doc_ledger() from public, anon, authenticated;
drop trigger if exists platform_ledger_auto_doc on public.platform_ledger;
create trigger platform_ledger_auto_doc after insert on public.platform_ledger
  for each row execute function public.trg_platform_auto_doc_ledger();

create or replace function public.trg_platform_auto_doc_payment()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  begin
    if new.status is distinct from old.status
       and new.status in ('refunded', 'partially_refunded', 'charged_back') then
      perform _platform_auto_doc_cancel('payment', new.id,
                                        case when new.status = 'charged_back' then 'chargeback' else 'refund' end);
    end if;
  exception when others then
    begin
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
      values (new.tenant_id, null, 'platform_auto_document', null, 'platform_auto_document_hook_failed',
              jsonb_build_object('error', sqlerrm, 'payment_id', new.id));
    exception when others then
      null;
    end;
  end;
  return null;
end;
$$;
revoke all on function public.trg_platform_auto_doc_payment() from public, anon, authenticated;
drop trigger if exists platform_payments_auto_doc on public.platform_payments;
create trigger platform_payments_auto_doc after update of status on public.platform_payments
  for each row execute function public.trg_platform_auto_doc_payment();

-- -----------------------------------------------------------------------------
-- E) Worker (sólo service_role: la Edge platform_auto_invoice)
-- -----------------------------------------------------------------------------
-- Datos para el PDF y el email de un documento.
create or replace function public._platform_auto_doc_payload(p_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v       platform_auto_documents%rowtype;
  v_t     tenants%rowtype;
  v_bp    tenant_billing_profiles%rowtype;
  v_ip    platform_issuer_profile%rowtype;
  v_pay   jsonb;
  v_chg   jsonb;
  v_to    text[];
begin
  select * into v from platform_auto_documents where id = p_id;
  if not found then
    return null;
  end if;
  select * into v_t from tenants where id = v.tenant_id;
  select * into v_bp from tenant_billing_profiles
   where tenant_id = v.tenant_id and deleted_at is null and valid_to is null
   order by valid_from desc nulls last, created_at desc limit 1;
  select * into v_ip from platform_issuer_profile where is_active limit 1;

  if v.source = 'payment' then
    select jsonb_build_object('id', p.id, 'method', p.method, 'provider', p.provider, 'amount_cents', p.amount_cents,
                              'paid_at', p.paid_at, 'reference', coalesce(p.payer_reference, p.external_id))
      into v_pay from platform_payments p where p.id = v.payment_id;
    select coalesce(jsonb_agg(x order by x ->> 'due_date', x ->> 'description'), '[]'::jsonb) into v_chg
      from (
        select jsonb_build_object(
                 'id', c.id, 'description', coalesce(c.description, d.description), 'kind', coalesce(c.kind, d.kind),
                 'period_start', c.period_start, 'period_end', c.period_end,
                 'due_date', coalesce(c.due_date, d.due_date), 'total_cents', coalesce(c.total_cents, d.amount_cents),
                 'applied_cents', sum(a.amount_cents),
                 'lines', coalesce((select jsonb_agg(jsonb_build_object('description', cl.description, 'qty', cl.qty,
                                                                        'unit_cents', cl.unit_cents, 'amount_cents', cl.amount_cents)
                                                     order by cl.position)
                                      from platform_charge_lines cl where cl.charge_id = c.id), '[]'::jsonb)) as x
          from platform_ledger cr
          join platform_allocations a on a.credit_movement_id = cr.id and a.released_at is null
          join platform_ledger d on d.id = a.debit_movement_id
          left join platform_charges c on c.id = d.charge_id
         where cr.payment_id = v.payment_id and cr.kind = 'payment'
           and d.kind in ('charge', 'interest', 'adjustment_debit', 'opening_balance')
         group by c.id, d.id
      ) s;
  else
    select jsonb_build_array(jsonb_build_object(
             'id', c.id, 'description', c.description, 'kind', c.kind,
             'period_start', c.period_start, 'period_end', c.period_end, 'due_date', c.due_date,
             'total_cents', c.total_cents, 'applied_cents', null,
             'lines', coalesce((select jsonb_agg(jsonb_build_object('description', cl.description, 'qty', cl.qty,
                                                                    'unit_cents', cl.unit_cents, 'amount_cents', cl.amount_cents)
                                                 order by cl.position)
                                  from platform_charge_lines cl where cl.charge_id = c.id), '[]'::jsonb)))
      into v_chg from platform_charges c where c.id = v.charge_id;
  end if;

  select coalesce(array_agg(distinct e) filter (where e ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'), '{}') into v_to
    from unnest(platform_notice_recipients(v.tenant_id)
                || case when coalesce(btrim(v_bp.email_facturacion), '') <> '' then array[lower(btrim(v_bp.email_facturacion))]
                        else '{}'::text[] end) e;

  return jsonb_build_object(
    'id', v.id,
    'tenant_id', v.tenant_id,
    'source', v.source,
    'trigger', v.trigger,
    'amount_cents', v.amount_cents,
    'number', 'NS-' || upper(substr(replace(v.id::text, '-', ''), 1, 10)),
    'issued_on', to_char(platform_ar_date(now()), 'YYYY-MM-DD'),
    'document_id', v.document_id,
    'tenant', jsonb_build_object('name', v_t.name, 'slug', v_t.slug),
    'recipient', jsonb_build_object(
      'razon_social', coalesce(nullif(btrim(v_bp.razon_social), ''), v_t.name),
      'doc_tipo', v_bp.doc_tipo, 'doc_nro', v_bp.doc_nro,
      'iva_condition', v_bp.iva_condition, 'domicilio', v_bp.domicilio),
    'issuer', jsonb_build_object(
      'razon_social', coalesce(nullif(btrim(v_ip.razon_social), ''), 'NinjaSoft'),
      'cuit', v_ip.cuit, 'iva_condition', v_ip.iva_condition,
      'domicilio', v_ip.domicilio_comercial, 'environment', v_ip.environment),
    'payment', v_pay,
    'charges', coalesce(v_chg, '[]'::jsonb),
    'recipients', to_jsonb(v_to));
end;
$$;
revoke all on function public._platform_auto_doc_payload(uuid) from public, anon, authenticated;

-- Reclama hasta p_limit documentos vencidos (y los que quedaron colgados en
-- processing más de 15 minutos). Apagado el interruptor, no devuelve nada.
create or replace function public.platform_auto_invoice_claim(p_limit integer default 20)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_ids   uuid[];
  v_id    uuid;
  v_items jsonb := '[]'::jsonb;
  v_t     jsonb;
  v_tid   uuid;
begin
  if not exists (select 1 from platform_billing_settings where id and auto_invoice_enabled) then
    return jsonb_build_object('skipped', 'disabled', 'items', '[]'::jsonb);
  end if;
  -- Colgados en processing que ya agotaron los intentos (la Edge murió antes
  -- de llamar a fail): quedan failed, no se reintentan para siempre.
  update platform_auto_documents
     set status = 'failed', last_error = coalesce(last_error, 'stale_processing'), updated_at = now()
   where status = 'processing' and claimed_at < now() - interval '15 minutes' and attempts >= 5;
  with c as (
    select d.id
      from platform_auto_documents d
     where (d.status = 'scheduled' and d.scheduled_at <= now())
        or (d.status = 'processing' and d.claimed_at < now() - interval '15 minutes')
     order by d.scheduled_at
     limit greatest(1, least(coalesce(p_limit, 20), 100))
     for update skip locked
  ), u as (
    update platform_auto_documents d
       set status = 'processing', claimed_at = now(), attempts = d.attempts + 1, updated_at = now()
      from c
     where d.id = c.id
    returning d.id
  )
  select coalesce(array_agg(id), '{}') into v_ids from u;

  foreach v_id in array v_ids loop
    select tenant_id into v_tid from platform_auto_documents where id = v_id;
    v_t := platform_auto_invoice_terms(v_tid);
    -- El negocio se excluyó (override) o pasó a exento después de programarlo.
    if not coalesce((v_t ->> 'enabled')::boolean, false) then
      perform _platform_auto_doc_cancel('payment', (select payment_id from platform_auto_documents where id = v_id), 'disabled');
      perform _platform_auto_doc_cancel('charge', (select charge_id from platform_auto_documents where id = v_id), 'disabled');
      continue;
    end if;
    -- Pago en disputa (u otro estado no aprobado): se retiene un día, sin
    -- gastar intentos. Si se pierde, el contracargo lo cancela.
    if exists (select 1 from platform_auto_documents d join platform_payments p on p.id = d.payment_id
                where d.id = v_id and p.status <> 'approved') then
      update platform_auto_documents
         set status = 'scheduled', scheduled_at = now() + interval '1 day', attempts = greatest(attempts - 1, 0),
             last_error = 'payment_not_approved', updated_at = now()
       where id = v_id;
      continue;
    end if;
    v_items := v_items || jsonb_build_array(_platform_auto_doc_payload(v_id));
  end loop;
  return jsonb_build_object('items', v_items);
end;
$$;
revoke all on function public.platform_auto_invoice_claim(integer) from public, anon, authenticated;
grant execute on function public.platform_auto_invoice_claim(integer) to service_role;

-- Encola el email con el PDF ya subido. Si el documento se canceló mientras
-- se armaba el PDF, no manda nada.
create or replace function public.platform_auto_invoice_complete(p_id uuid, p_attachment jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v        platform_auto_documents%rowtype;
  v_pl     jsonb;
  v_to     text;
  v_vars   jsonb;
  v_doc    text;
  v_detail text;
  v_subj   text;
  v_html   text;
  v_n      integer := 0;
begin
  select * into v from platform_auto_documents where id = p_id for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v.status <> 'processing' then
    return jsonb_build_object('status', v.status, 'emails', 0);
  end if;
  if p_attachment is null or jsonb_typeof(p_attachment) <> 'object'
     or p_attachment ->> 'bucket' is distinct from 'system-email-attachments'
     or coalesce(p_attachment ->> 'path', '') not like v.tenant_id::text || '/platform-billing/%'
     or coalesce(p_attachment ->> 'path', '') like '%..%'
     or coalesce(btrim(p_attachment ->> 'filename'), '') = ''
     or p_attachment ->> 'content_type' is distinct from 'application/pdf' then
    raise exception 'invalid_attachment' using errcode = '22023';
  end if;

  v_pl := _platform_auto_doc_payload(p_id);
  v_doc := case v.source when 'payment' then 'Comprobante de pago' else 'Comprobante de cargo' end;
  v_detail := coalesce((select string_agg(c ->> 'description', ', ') from jsonb_array_elements(v_pl -> 'charges') c), v_doc);
  v_vars := jsonb_build_object(
    'negocio', platform_html_escape(v_pl #>> '{tenant,name}'),
    'logo_url', '',
    'documento', v_doc,
    'numero', v_pl ->> 'number',
    'monto', platform_format_ars(v.amount_cents),
    'fecha', to_char(platform_ar_date(now()), 'DD/MM/YYYY'),
    'detalle', platform_html_escape(left(v_detail, 200)),
    'link', 'https://pos.soft.ninja/dashboard-team#estado-de-cuenta');

  for v_to in select jsonb_array_elements_text(coalesce(v_pl -> 'recipients', '[]'::jsonb)) loop
    v_subj := null;
    select r.subject, r.html into v_subj, v_html from render_system_email('platform_document_issued', v_vars) r;
    if v_subj is null then
      v_subj := v_doc || ' ' || (v_pl ->> 'number') || ' de NinjaPos';
      v_html := _dunning_email_html(v_pl #>> '{tenant,name}', v_doc,
                  'Te mandamos el comprobante de ' || platform_format_ars(v.amount_cents) || '. Va adjunto en PDF a este email.');
    end if;
    insert into system_emails (tenant_id, recipient, subject, kind, status, html_content, attachments)
    values (v.tenant_id, v_to, v_subj, 'system', 'pending', v_html, jsonb_build_array(p_attachment));
    v_n := v_n + 1;
  end loop;

  update platform_auto_documents
     set status = case when v_n > 0 then 'sent' else 'failed' end,
         last_error = case when v_n > 0 then null else 'no_recipients' end,
         sent_at = case when v_n > 0 then now() end,
         emails = v_n,
         attachment = p_attachment,
         updated_at = now()
   where id = p_id;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v.tenant_id, null, 'platform_auto_document', p_id,
          case when v_n > 0 then 'platform_auto_document_sent' else 'platform_auto_document_failed' end,
          jsonb_build_object('emails', v_n, 'source', v.source, 'amount_cents', v.amount_cents,
                             'path', p_attachment ->> 'path', 'error', case when v_n = 0 then 'no_recipients' end));
  return jsonb_build_object('status', case when v_n > 0 then 'sent' else 'failed' end, 'emails', v_n);
end;
$$;
revoke all on function public.platform_auto_invoice_complete(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.platform_auto_invoice_complete(uuid, jsonb) to service_role;

-- Falla al armar o subir el PDF: reintenta con espera creciente (15 min por
-- intento); al 5º intento queda failed.
create or replace function public.platform_auto_invoice_fail(p_id uuid, p_error text)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v platform_auto_documents%rowtype;
  v_status text;
begin
  select * into v from platform_auto_documents where id = p_id for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v.status <> 'processing' then
    return v.status;
  end if;
  v_status := case when v.attempts >= 5 then 'failed' else 'scheduled' end;
  update platform_auto_documents
     set status = v_status,
         last_error = left(coalesce(p_error, 'error'), 500),
         scheduled_at = case when v_status = 'scheduled' then now() + make_interval(mins => 15 * v.attempts) else scheduled_at end,
         updated_at = now()
   where id = p_id;
  if v_status = 'failed' then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v.tenant_id, null, 'platform_auto_document', p_id, 'platform_auto_document_failed',
            jsonb_build_object('error', left(coalesce(p_error, 'error'), 500), 'attempts', v.attempts));
  end if;
  return v_status;
end;
$$;
revoke all on function public.platform_auto_invoice_fail(uuid, text) from public, anon, authenticated;
grant execute on function public.platform_auto_invoice_fail(uuid, text) to service_role;

-- -----------------------------------------------------------------------------
-- F) Configuración de cobranza (panel interno)
-- -----------------------------------------------------------------------------
create or replace function public.internal_billing_auto_invoice_config(p_tenant uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_role text := platform_staff_billing_role();
  v_set  platform_billing_settings%rowtype;
  v_bt   tenant_billing_terms%rowtype;
begin
  if v_role is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select * into v_set from platform_billing_settings where id;
  if p_tenant is not null then
    select * into v_bt from tenant_billing_terms where tenant_id = p_tenant;
  end if;
  return jsonb_build_object(
    'can_configure', v_role = 'super_admin',
    'can_set_terms', v_role in ('admin', 'super_admin'),
    'settings', jsonb_build_object(
      'auto_invoice_enabled', v_set.auto_invoice_enabled,
      'invoice_trigger', v_set.invoice_trigger,
      'invoice_delay_days', v_set.invoice_delay_days),
    'checklist', _platform_auto_invoice_checklist(),
    'counts', coalesce((select jsonb_object_agg(status, n)
                          from (select status, count(*) as n from platform_auto_documents
                                 where p_tenant is null or tenant_id = p_tenant group by status) s), '{}'::jsonb),
    'tenant', case when p_tenant is null then null else jsonb_build_object(
      'auto_invoice_enabled', v_bt.auto_invoice_enabled,
      'invoice_trigger', v_bt.invoice_trigger,
      'invoice_delay_days', v_bt.invoice_delay_days,
      'effective', platform_auto_invoice_terms(p_tenant)) end);
end;
$$;
revoke all on function public.internal_billing_auto_invoice_config(uuid) from public, anon;
grant execute on function public.internal_billing_auto_invoice_config(uuid) to authenticated;

create or replace function public.internal_billing_set_auto_invoice_settings(p_data jsonb, p_reason text)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_reason text := platform_assert_reason(p_reason);
  v_before platform_billing_settings%rowtype;
  v_on     boolean;
  v_check  jsonb;
begin
  perform platform_assert_super_admin();
  select * into v_before from platform_billing_settings where id for update;
  v_on := coalesce((p_data ->> 'auto_invoice_enabled')::boolean, v_before.auto_invoice_enabled);
  if v_on and not v_before.auto_invoice_enabled then
    v_check := _platform_auto_invoice_checklist();
    if not coalesce((v_check ->> 'ok')::boolean, false) then
      raise exception 'checklist_incomplete' using errcode = '22023';
    end if;
  end if;
  begin
    update platform_billing_settings
       set auto_invoice_enabled = v_on,
           invoice_trigger = coalesce(nullif(p_data ->> 'invoice_trigger', ''), invoice_trigger),
           invoice_delay_days = coalesce((p_data ->> 'invoice_delay_days')::int, invoice_delay_days),
           updated_at = now(),
           updated_by = auth.uid()
     where id;
  exception when check_violation or invalid_text_representation or numeric_value_out_of_range then
    raise exception 'invalid_auto_invoice_settings' using errcode = '22023';
  end;
  -- Apagar cancela lo programado: al prender de nuevo no sale el atraso.
  if v_before.auto_invoice_enabled and not v_on then
    update platform_auto_documents
       set status = 'cancelled', cancelled_at = now(), cancel_reason = 'disabled', updated_at = now()
     where status in ('scheduled', 'failed');
  end if;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data, reason)
  select null, auth.uid(), 'platform_billing_settings', null, 'platform_auto_invoice_settings_set',
         jsonb_build_object('auto_invoice_enabled', v_before.auto_invoice_enabled,
                            'invoice_trigger', v_before.invoice_trigger, 'invoice_delay_days', v_before.invoice_delay_days),
         jsonb_build_object('auto_invoice_enabled', s.auto_invoice_enabled,
                            'invoice_trigger', s.invoice_trigger, 'invoice_delay_days', s.invoice_delay_days),
         v_reason
    from platform_billing_settings s where s.id;
end;
$$;
revoke all on function public.internal_billing_set_auto_invoice_settings(jsonb, text) from public, anon;
grant execute on function public.internal_billing_set_auto_invoice_settings(jsonb, text) to authenticated;

-- Override por negocio: admin o super_admin. Clave presente con null = hereda.
create or replace function public.internal_billing_set_auto_invoice_terms(p_tenant uuid, p_data jsonb, p_reason text)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_role   text := platform_staff_billing_role();
  v_reason text := platform_assert_reason(p_reason);
  v_before jsonb;
begin
  if coalesce(v_role, '') not in ('admin', 'super_admin') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not exists (select 1 from tenants where id = p_tenant) then
    raise exception 'tenant_not_found' using errcode = 'P0002';
  end if;
  insert into tenant_billing_terms (tenant_id, created_by, updated_by) values (p_tenant, auth.uid(), auth.uid())
  on conflict (tenant_id) do nothing;
  select jsonb_build_object('auto_invoice_enabled', auto_invoice_enabled, 'invoice_trigger', invoice_trigger,
                            'invoice_delay_days', invoice_delay_days)
    into v_before from tenant_billing_terms where tenant_id = p_tenant;
  begin
    update tenant_billing_terms
       set auto_invoice_enabled = case when p_data ? 'auto_invoice_enabled'
                                       then (p_data ->> 'auto_invoice_enabled')::boolean else auto_invoice_enabled end,
           invoice_trigger = case when p_data ? 'invoice_trigger'
                                  then nullif(p_data ->> 'invoice_trigger', '') else invoice_trigger end,
           invoice_delay_days = case when p_data ? 'invoice_delay_days'
                                     then (p_data ->> 'invoice_delay_days')::int else invoice_delay_days end,
           updated_by = auth.uid()
     where tenant_id = p_tenant;
  exception when check_violation or invalid_text_representation or numeric_value_out_of_range then
    raise exception 'invalid_auto_invoice_terms' using errcode = '22023';
  end;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data, reason)
  select p_tenant, auth.uid(), 'tenant_billing_terms', bt.id, 'tenant_auto_invoice_terms_set', v_before,
         jsonb_build_object('auto_invoice_enabled', bt.auto_invoice_enabled, 'invoice_trigger', bt.invoice_trigger,
                            'invoice_delay_days', bt.invoice_delay_days, 'role', v_role),
         v_reason
    from tenant_billing_terms bt where bt.tenant_id = p_tenant;
end;
$$;
revoke all on function public.internal_billing_set_auto_invoice_terms(uuid, jsonb, text) from public, anon;
grant execute on function public.internal_billing_set_auto_invoice_terms(uuid, jsonb, text) to authenticated;

-- -----------------------------------------------------------------------------
-- G) Cron platform-auto-invoice (cada 10 min). URL desde platform_secrets
--    (ADR-208/242); no llama a la Edge con el interruptor apagado.
-- -----------------------------------------------------------------------------
do $cron$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron no disponible; se omite platform-auto-invoice.';
    return;
  end if;
  perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'platform-auto-invoice';
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    raise notice 'pg_net no disponible; se omite platform-auto-invoice.';
    return;
  end if;
  perform cron.schedule('platform-auto-invoice', '3-53/10 * * * *', $job$
    select net.http_post(
      url := (select secrets ->> 'url' from platform_secrets where key = 'internal_cron') || '/functions/v1/platform_auto_invoice',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'apikey', (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'X-Cron-Secret', (select secrets ->> 'token' from platform_secrets where key = 'internal_cron')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 55000
    )
    where exists (select 1 from platform_billing_settings where id and auto_invoice_enabled)
      and exists (select 1 from platform_auto_documents where status in ('scheduled', 'processing') and scheduled_at <= now());
  $job$);
end;
$cron$;

-- -----------------------------------------------------------------------------
-- H) Plantilla de email (generada desde lib/email/templates.ts)
-- -----------------------------------------------------------------------------
insert into system_email_templates (key, subject, html) values
  ('platform_document_issued',
   $tpl${{documento}} {{numero}} de NinjaPos$tpl$,
   $tpl$<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>NinjaPos</title></head><body style="margin:0;padding:0;background:#f3f2f8;-webkit-font-smoothing:antialiased"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all">Tu comprobante va adjunto en PDF.</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f2f8" style="background:#f3f2f8"><tr><td align="center" style="padding:28px 12px 40px"><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"><tr><td align="center" bgcolor="#09051C" style="background:#09051C;background-image:radial-gradient(120% 90% at 50% 0%,#3a1708 0%,#09051C 60%);border-radius:20px 20px 0 0;padding:40px 40px 36px;text-align:center"><a href="https://pos.soft.ninja" target="_blank" style="text-decoration:none"><img src="https://pos.soft.ninja/brand/ninja-isotipo-flame.png" alt="" width="40" height="52" style="display:block;margin:0 auto 16px;width:40px;height:52px;border:0" /><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Light_glckmm" alt="NinjaPOS" height="34" style="display:block;margin:0 auto;height:34px;border:0" /></a></td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:40px 40px 0;text-align:center"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 22px"><tr><td width="72" height="72" align="center" valign="middle" bgcolor="#fff1ea" style="width:72px;height:72px;border-radius:50%;background:#fff1ea;font-size:32px;line-height:72px;text-align:center">🧾</td></tr></table><p style="margin:0 0 8px;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#ff5a1f">{{documento}}</p><h1 style="margin:0 0 12px;font-size:28px;line-height:1.2;font-weight:800;letter-spacing:-0.4px;color:#09051C">Tu comprobante de {{monto}}</h1><p style="margin:0 auto;max-width:420px;font-size:16px;line-height:1.6;color:#6b7280">Te mandamos el comprobante de <b>{{negocio}}</b>. Va adjunto en PDF a este email.</p></td></tr><tr><td bgcolor="#ffffff" style="background:#ffffff;padding:28px 40px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f7f6fb" style="background:#f7f6fb;border-radius:16px"><tr><td style="padding:14px 20px;font-size:14px;line-height:20px;color:#6b7280">Comprobante</td><td align="right" style="padding:14px 20px;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{numero}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Importe</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{monto}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Fecha</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{fecha}}</td></tr><tr><td style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:14px;line-height:20px;color:#6b7280">Detalle</td><td align="right" style="padding:14px 20px;border-top:1px solid #ecebf3;font-size:15px;line-height:20px;font-weight:700;color:#09051C">{{detalle}}</td></tr></table></td></tr><tr><td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:32px 40px 44px;text-align:center;border-radius:0 0 20px 20px"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td align="center" bgcolor="#ff5a1f" style="border-radius:999px;background:#ff5a1f;background-image:linear-gradient(135deg,#ff4b22,#ff8a1f)"><a href="{{link}}" target="_blank" style="display:inline-block;padding:16px 36px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;font-weight:700;line-height:20px;color:#ffffff;text-decoration:none;border-radius:999px">Ver mi estado de cuenta</a></td></tr></table><p style="margin:16px auto 0;max-width:400px;font-size:13px;line-height:1.5;color:#9ca3af">Guardalo para tu contabilidad. Si algo no coincide, respondé este email.</p></td></tr><tr><td style="padding:16px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;border-radius:20px"><tr><td align="center" style="padding:32px 32px 28px;text-align:center"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_POS_Dark_majzi0" alt="NinjaPOS" height="26" style="display:block;margin:0 auto 10px;height:26px;border:0" /><p style="margin:0 0 20px;font-size:13px;line-height:1.5;color:#6b7280">Vendé, cobrá y controlá tu negocio desde una sola pantalla.</p><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td style="padding:0 8px 0 0;font-size:12px;line-height:18px;color:#9ca3af">Un producto de</td><td><a href="https://soft.ninja" target="_blank" style="text-decoration:none"><img src="https://res.cloudinary.com/dl6yhrcx0/image/upload/f_png,h_120/Ninja_Soft_Dark_h9aklw" alt="Ninja Soft" height="18" style="display:block;height:18px;border:0" /></a></td></tr></table><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:24px 0 18px"><div style="height:1px;line-height:1px;font-size:1px;background:#f0eff5">&nbsp;</div></td></tr></table><p style="margin:0 0 14px;font-size:13px;line-height:1.6"><a href="https://pos.soft.ninja/login" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">pos.soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://soft.ninja" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">soft.ninja</a> &nbsp;&middot;&nbsp; <a href="https://www.instagram.com/ninjasoft.latam/" target="_blank" style="color:#09051C;text-decoration:none;font-weight:600">Instagram</a></p><p style="margin:0 0 6px;font-size:12px;line-height:1.6;color:#9ca3af">Urquiza 3164 &middot; Rosario, Santa Fe, Argentina</p><p style="margin:0;font-size:11px;line-height:1.6;color:#b0b3ba">Recibiste este email porque es la dirección de facturación de tu negocio en NinjaPos.</p></td></tr></table></td></tr></table></td></tr></table></body></html>$tpl$)
on conflict (key) do nothing;
