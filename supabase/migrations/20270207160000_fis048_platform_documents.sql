-- =============================================================================
-- 20270207160000_fis048_platform_documents  (FIS-048 · ADR-250)
-- Documentos fiscales de la plataforma: modelo y RPC (H130 / F20-4).
--
-- Spec docs/40-cobranza-saas.md §6.4 (modelo), §6.6 (RLS), §7 (comprobantes)
-- y §16 (ARCA). Las facturas, notas de crédito y notas de débito que NinjaSoft
-- emite a sus negocios con SU CUIT y SU punto de venta: la serie de plataforma
-- (environment, pto_vta, cbte_tipo) nunca se comparte con los negocios (§16.5).
--
--   A) platform_issuer_profile: punto de venta exclusivo y marcas de las
--      verificaciones contra ARCA (PV dado de alta, servicios autorizados,
--      prueba de producción) que escribe el worker (FIS-049).
--   B) platform_documents (+ _lines congeladas + _events append-only).
--      Estados: draft | scheduled | pending | sending | approved | rejected |
--      requires_action | cancelled. Idempotencia por idempotency_key única
--      (inv:{charge_id}; NC y ND de punitorios con la clave de
--      platform_fiscal_pending, que ya empieza con nd: / nc:).
--   C) Guardas en el servidor (trigger, valen también para service_role):
--      NC y ND con comprobante asociado del mismo negocio y la misma letra
--      (§16.3); tope Σ NC ≤ total + Σ ND del asociado (§16.3); un aprobado
--      no cambia sus datos fiscales; nada se borra.
--   D) RLS: staff de Cobranzas (cobranzas, admin o super_admin, siempre con
--      internal_scope) lee todo; el dueño o la encargada leen sólo los
--      aprobados de su negocio; los eventos, sólo staff. Escritura: sólo
--      service_role y las RPC security definer.
--   E) RPC del worker (sólo service_role), espejo de arca_claim /
--      arca_mark_sending / arca_apply_result (ADR-072): un documento en vuelo
--      por serie (índice único parcial), número guardado antes de mandar,
--      dead-letter a los 10 intentos.
--   F) platform_doc_enqueue_for_charge y el consumo de platform_fiscal_pending
--      (ADR-128) → ND / NC asociadas.
--   G) _platform_issuer_checklist (§16.1). La emisión queda apagada mientras
--      el emisor del ambiente no esté completo; en producción además exige el
--      checklist entero. _platform_auto_invoice_checklist (FIS-053) no cambia:
--      el corte fiscal está en el claim.
--
-- Hoy NinjaSoft no tiene CUIT (§22 #1): el claim no devuelve nada y nada se
-- emite (no hay worker todavía: FIS-049).
--
-- Compatible hacia atrás (expand): columnas nuevas con default null, tablas,
-- funciones y triggers nuevos, FK NOT VALID sobre columnas que hoy son null.
-- No reemplaza ninguna función existente.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Emisor: punto de venta exclusivo y verificaciones
-- -----------------------------------------------------------------------------
alter table public.platform_issuer_profile
  add column if not exists pto_vta             integer,
  add column if not exists pto_vta_checked_at  timestamptz,
  add column if not exists services_checked_at timestamptz,
  add column if not exists prod_probe_at       timestamptz;

alter table public.platform_issuer_profile drop constraint if exists platform_issuer_profile_pto_vta_check;
alter table public.platform_issuer_profile add constraint platform_issuer_profile_pto_vta_check
  check (pto_vta is null or pto_vta between 1 and 99998);

comment on column public.platform_issuer_profile.pto_vta is
  'FIS-048 (ADR-250): punto de venta RECE Web Services exclusivo de la plataforma (§16.1 #2). Nunca el de un negocio.';
comment on column public.platform_issuer_profile.pto_vta_checked_at is
  'FIS-048: última vez que FEParamGetPtosVenta devolvió el PV (lo marca el worker con platform_issuer_record_check).';
comment on column public.platform_issuer_profile.services_checked_at is
  'FIS-048: wsfe y ws_sr_constancia_inscripcion autorizados al certificado (§16.1 #4).';
comment on column public.platform_issuer_profile.prod_probe_at is
  'FIS-048: última prueba de producción OK (WSAA, FEDummy y FECompUltimoAutorizado del PV, §16.1 #6).';

-- -----------------------------------------------------------------------------
-- B) Tablas
-- -----------------------------------------------------------------------------
create table if not exists public.platform_documents (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references public.tenants(id) on delete restrict,
  kind                text not null check (kind in ('invoice', 'credit_note', 'debit_note')),
  letter              text check (letter is null or letter in ('A', 'B', 'C')),
  cbte_tipo           integer check (cbte_tipo is null or cbte_tipo in (1, 2, 3, 6, 7, 8, 11, 12, 13)),
  pto_vta             integer check (pto_vta is null or pto_vta between 1 and 99998),
  cbte_nro            bigint check (cbte_nro is null or cbte_nro > 0),
  environment         text check (environment is null or environment in ('homologacion', 'produccion')),
  issue_date          date,
  concepto            integer not null default 2 check (concepto in (1, 2, 3)),
  service_from        date,
  service_to          date,
  payment_due         date,
  receptor            jsonb,
  issuer              jsonb,
  net_cents           bigint not null default 0 check (net_cents >= 0),
  iva_cents           bigint not null default 0 check (iva_cents >= 0),
  exempt_cents        bigint not null default 0 check (exempt_cents >= 0),
  total_cents         bigint not null check (total_cents > 0),
  iva_lines           jsonb not null default '[]'::jsonb,
  charge_id           uuid references public.platform_charges(id) on delete restrict,
  ledger_movement_ids uuid[] not null default '{}',
  fiscal_pending_id   uuid references public.platform_fiscal_pending(id) on delete restrict,
  assoc_document_id   uuid references public.platform_documents(id) on delete restrict,
  reason              text check (reason is null or char_length(reason) <= 500),
  status              text not null default 'pending'
                        check (status in ('draft', 'scheduled', 'pending', 'sending', 'approved', 'rejected',
                                          'requires_action', 'cancelled')),
  scheduled_for       timestamptz,
  cae                 text,
  cae_vto             date,
  qr_url              text,
  approved_at         timestamptz,
  attempts            integer not null default 0 check (attempts >= 0),
  next_attempt_at     timestamptz not null default now(),
  claimed_at          timestamptz,
  dead_letter_at      timestamptz,
  last_error_code     text,
  last_error          text,
  pdf_path            text check (pdf_path is null or (pdf_path not like '%..%' and char_length(pdf_path) <= 300)),
  pdf_sha256          text check (pdf_sha256 is null or pdf_sha256 ~ '^[0-9a-f]{64}$'),
  email_status        text not null default 'not_sent' check (email_status in ('not_sent', 'queued', 'sent', 'failed')),
  emailed_at          timestamptz,
  idempotency_key     text not null unique check (char_length(idempotency_key) between 3 and 200),
  created_by          uuid references public.users(id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint platform_documents_amounts check (net_cents + iva_cents + exempt_cents = total_cents),
  constraint platform_documents_kind_ref check (
    (kind = 'invoice' and charge_id is not null and assoc_document_id is null)
    or (kind in ('credit_note', 'debit_note') and assoc_document_id is not null)),
  constraint platform_documents_kind_tipo check (
    cbte_tipo is null
    or (kind = 'invoice' and cbte_tipo in (1, 6, 11))
    or (kind = 'debit_note' and cbte_tipo in (2, 7, 12))
    or (kind = 'credit_note' and cbte_tipo in (3, 8, 13))),
  constraint platform_documents_approved check (
    status <> 'approved' or (cae is not null and cbte_nro is not null and pto_vta is not null
                             and cbte_tipo is not null and environment is not null and issue_date is not null)),
  constraint platform_documents_sending check (
    status <> 'sending' or (pto_vta is not null and cbte_tipo is not null and environment is not null)),
  constraint platform_documents_service_dates check (
    service_to is null or service_from is null or service_to >= service_from),
  constraint platform_documents_not_self check (assoc_document_id is distinct from id)
);
comment on table public.platform_documents is
  'FIS-048 (ADR-250): comprobantes fiscales de NinjaSoft a sus negocios (factura, NC, ND). Serie propia de la plataforma (§16.5). Escribe sólo service_role / RPC.';

-- Número autorizado único por serie y un comprobante en vuelo por serie.
create unique index if not exists platform_documents_number_uidx
  on public.platform_documents (environment, pto_vta, cbte_tipo, cbte_nro) where cbte_nro is not null;
create unique index if not exists platform_documents_one_sending_uidx
  on public.platform_documents (environment, pto_vta, cbte_tipo) where status = 'sending';
create unique index if not exists platform_documents_fiscal_pending_uidx
  on public.platform_documents (fiscal_pending_id) where fiscal_pending_id is not null;
create index if not exists platform_documents_tenant_idx
  on public.platform_documents (tenant_id, created_at desc);
create index if not exists platform_documents_charge_idx
  on public.platform_documents (charge_id) where charge_id is not null;
create index if not exists platform_documents_assoc_idx
  on public.platform_documents (assoc_document_id) where assoc_document_id is not null;
create index if not exists platform_documents_queue_idx
  on public.platform_documents (status, next_attempt_at) where status in ('scheduled', 'pending', 'sending');
create index if not exists platform_documents_created_by_idx
  on public.platform_documents (created_by) where created_by is not null;

create table if not exists public.platform_document_lines (
  id           uuid primary key default gen_random_uuid(),
  document_id  uuid not null references public.platform_documents(id) on delete restrict,
  tenant_id    uuid not null references public.tenants(id) on delete restrict,
  position     integer not null default 0,
  source       text not null,
  description  text not null check (char_length(description) between 1 and 300),
  qty          numeric(12,3) not null default 1,
  unit_cents   bigint not null,
  amount_cents bigint not null,
  created_at   timestamptz not null default now()
);
comment on table public.platform_document_lines is
  'FIS-048 (ADR-250): copia congelada de las líneas del cargo (o del concepto de la NC / ND) al encolar. Append-only.';
create index if not exists platform_document_lines_doc_idx on public.platform_document_lines (document_id, position);
create index if not exists platform_document_lines_tenant_idx on public.platform_document_lines (tenant_id);

create table if not exists public.platform_document_events (
  id           uuid primary key default gen_random_uuid(),
  document_id  uuid not null references public.platform_documents(id) on delete restrict,
  tenant_id    uuid not null references public.tenants(id) on delete restrict,
  environment  text,
  action       text not null,
  outcome      text not null,
  attempt      integer,
  error_code   text,
  error_msg    text,
  duration_ms  integer,
  request_xml  text,
  response_xml text,
  created_at   timestamptz not null default now()
);
comment on table public.platform_document_events is
  'FIS-048 (ADR-250): cada intento contra ARCA de un comprobante de plataforma (sin Token ni Sign). Append-only, mismo patrón que fiscal_document_events.';
create index if not exists platform_document_events_doc_idx on public.platform_document_events (document_id, created_at);
create index if not exists platform_document_events_tenant_idx on public.platform_document_events (tenant_id, created_at desc);

-- FIS-053 dejó platform_auto_documents.document_id sin FK hasta esta tabla; el
-- puente de ADR-128 (platform_fiscal_pending.document_id) también.
do $fk$
begin
  if not exists (select 1 from pg_constraint where conname = 'platform_auto_documents_document_fk') then
    alter table public.platform_auto_documents
      add constraint platform_auto_documents_document_fk
      foreign key (document_id) references public.platform_documents(id) on delete restrict not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'platform_fiscal_pending_document_fk') then
    alter table public.platform_fiscal_pending
      add constraint platform_fiscal_pending_document_fk
      foreign key (document_id) references public.platform_documents(id) on delete restrict not valid;
  end if;
end;
$fk$;
create index if not exists platform_auto_documents_document_idx
  on public.platform_auto_documents (document_id) where document_id is not null;
create index if not exists platform_fiscal_pending_document_idx
  on public.platform_fiscal_pending (document_id) where document_id is not null;

-- -----------------------------------------------------------------------------
-- C) Guardas (triggers): valen para cualquier rol, también service_role
-- -----------------------------------------------------------------------------
create or replace function public.trg_platform_documents_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_assoc   platform_documents%rowtype;
  v_nc      bigint;
  v_nd      bigint;
  v_check   boolean;
  v_frozen  text[] := array['updated_at', 'pdf_path', 'pdf_sha256', 'email_status', 'emailed_at'];
begin
  if tg_op = 'UPDATE' then
    if old.status = 'approved' then
      -- Un comprobante con CAE no cambia: se corrige con NC / ND (§16.3).
      if (to_jsonb(new) - v_frozen) is distinct from (to_jsonb(old) - v_frozen) then
        raise exception 'platform_document_immutable' using errcode = '42501';
      end if;
      new.updated_at := now();
      return new;
    end if;
    if old.status = 'cancelled' and new.status <> 'cancelled' then
      raise exception 'platform_document_cancelled' using errcode = '42501';
    end if;
    new.updated_at := now();
  end if;

  if new.kind in ('credit_note', 'debit_note') then
    -- Bloquea el asociado: serializa el tope entre NC concurrentes.
    select * into v_assoc from platform_documents where id = new.assoc_document_id for update;
    if not found then
      raise exception 'assoc_not_found' using errcode = '23503';
    end if;
    if v_assoc.tenant_id <> new.tenant_id then
      raise exception 'assoc_other_tenant' using errcode = '42501';
    end if;
    if v_assoc.kind = 'credit_note' then
      raise exception 'assoc_is_credit_note' using errcode = '22023';
    end if;
    if new.letter is not null and v_assoc.letter is not null and new.letter <> v_assoc.letter then
      raise exception 'letter_mismatch' using errcode = '22023';
    end if;

    -- §16.3: Σ NC de un comprobante ≤ su total + Σ ND asociadas (las vivas).
    -- Se mide al crearla o si cambia el importe, el asociado o vuelve de un
    -- rechazo; no en cada cambio de estado (el claim no se traba por esto).
    if tg_op = 'INSERT' then
      v_check := true;
    else
      v_check := new.total_cents <> old.total_cents
                 or new.assoc_document_id is distinct from old.assoc_document_id
                 or old.status in ('cancelled', 'rejected');
    end if;
    if new.kind = 'credit_note' and new.status not in ('cancelled', 'rejected') and v_check then
      select coalesce(sum(d.total_cents) filter (where d.kind = 'credit_note'), 0),
             coalesce(sum(d.total_cents) filter (where d.kind = 'debit_note'), 0)
        into v_nc, v_nd
        from platform_documents d
       where d.assoc_document_id = new.assoc_document_id
         and d.id <> new.id
         and d.status not in ('cancelled', 'rejected');
      if v_nc + new.total_cents > v_assoc.total_cents + v_nd then
        raise exception 'credit_note_exceeds_assoc' using errcode = '22023',
          detail = format('room=%s requested=%s', v_assoc.total_cents + v_nd - v_nc, new.total_cents);
      end if;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.trg_platform_documents_guard() from public, anon, authenticated;
drop trigger if exists platform_documents_guard on public.platform_documents;
create trigger platform_documents_guard before insert or update on public.platform_documents
  for each row execute function public.trg_platform_documents_guard();

-- Append-only: ni UPDATE ni DELETE (líneas congeladas y eventos).
create or replace function public.trg_platform_documents_append_only()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  raise exception '% es append-only', tg_table_name using errcode = '42501';
end;
$$;
revoke all on function public.trg_platform_documents_append_only() from public, anon, authenticated;

drop trigger if exists platform_documents_no_delete on public.platform_documents;
create trigger platform_documents_no_delete before delete on public.platform_documents
  for each row execute function public.platform_mora_no_delete();
drop trigger if exists platform_document_lines_append_only on public.platform_document_lines;
create trigger platform_document_lines_append_only before update or delete on public.platform_document_lines
  for each row execute function public.trg_platform_documents_append_only();
drop trigger if exists platform_document_events_append_only on public.platform_document_events;
create trigger platform_document_events_append_only before update or delete on public.platform_document_events
  for each row execute function public.trg_platform_documents_append_only();

-- -----------------------------------------------------------------------------
-- D) RLS y grants
-- -----------------------------------------------------------------------------
alter table public.platform_documents       enable row level security;
alter table public.platform_document_lines  enable row level security;
alter table public.platform_document_events enable row level security;

-- Staff de Cobranzas: platform_staff_billing_role() ya exige internal_scope()
-- (header del panel interno, ADR-052) y devuelve 'viewer' a quien no tiene el
-- permiso.
drop policy if exists platform_documents_staff on public.platform_documents;
create policy platform_documents_staff on public.platform_documents
  for select to authenticated
  using ((select platform_staff_billing_role()) in ('cobranzas', 'admin', 'super_admin'));
drop policy if exists platform_documents_owner on public.platform_documents;
create policy platform_documents_owner on public.platform_documents
  for select to authenticated
  using (tenant_id = (select current_tenant_id()) and (select is_tenant_manager()) and status = 'approved');

drop policy if exists platform_document_lines_staff on public.platform_document_lines;
create policy platform_document_lines_staff on public.platform_document_lines
  for select to authenticated
  using ((select platform_staff_billing_role()) in ('cobranzas', 'admin', 'super_admin'));
drop policy if exists platform_document_lines_owner on public.platform_document_lines;
create policy platform_document_lines_owner on public.platform_document_lines
  for select to authenticated
  using (tenant_id = (select current_tenant_id()) and (select is_tenant_manager())
         and exists (select 1 from platform_documents d
                      where d.id = platform_document_lines.document_id and d.status = 'approved'));

drop policy if exists platform_document_events_staff on public.platform_document_events;
create policy platform_document_events_staff on public.platform_document_events
  for select to authenticated
  using ((select platform_staff_billing_role()) in ('cobranzas', 'admin', 'super_admin'));

revoke all on table public.platform_documents from public, anon, authenticated;
revoke all on table public.platform_document_lines from public, anon, authenticated;
revoke all on table public.platform_document_events from public, anon, authenticated;
grant select on table public.platform_documents to authenticated;
grant select on table public.platform_document_lines to authenticated;
grant select on table public.platform_document_events to authenticated;
grant all on table public.platform_documents to service_role;
grant all on table public.platform_document_lines to service_role;
grant all on table public.platform_document_events to service_role;

-- -----------------------------------------------------------------------------
-- E) Checklist del emisor (§16.1) y disponibilidad por ambiente
-- -----------------------------------------------------------------------------
create or replace function public._platform_issuer_checklist(p_env text default 'produccion')
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_ip    platform_issuer_profile%rowtype;
  v_cert  timestamptz;
  v_fc    integer;
  v_nc    integer;
  v_nd    integer;
  v_items jsonb;
begin
  select * into v_ip from platform_issuer_profile where environment = p_env;
  select ap.not_after into v_cert from arca_platform ap where ap.environment = p_env;
  select count(*) filter (where d.kind = 'invoice'),
         count(*) filter (where d.kind = 'credit_note'),
         count(*) filter (where d.kind = 'debit_note')
    into v_fc, v_nc, v_nd
    from platform_documents d
   where d.environment = 'homologacion' and d.status = 'approved';

  v_items := jsonb_build_array(
    jsonb_build_object('key', 'issuer_active', 'label', 'Emisor activo en ' || p_env,
                       'ok', coalesce(v_ip.is_active, false)),
    jsonb_build_object('key', 'issuer_cuit', 'label', 'CUIT de NinjaSoft cargado',
                       'ok', coalesce(v_ip.cuit ~ '^\d{11}$', false)),
    jsonb_build_object('key', 'issuer_data', 'label', 'Razón social, condición de IVA y domicilio',
                       'ok', coalesce(length(btrim(v_ip.razon_social)) > 0 and length(btrim(v_ip.iva_condition)) > 0
                                      and length(btrim(v_ip.domicilio_comercial)) > 0, false)),
    jsonb_build_object('key', 'pto_vta', 'label', 'Punto de venta exclusivo dado de alta en ARCA',
                       'ok', v_ip.pto_vta is not null and v_ip.pto_vta_checked_at is not null),
    jsonb_build_object('key', 'certificate', 'label', 'Certificado vigente',
                       'ok', coalesce(arca_platform_ready(p_env) and (v_cert is null or v_cert > now()), false),
                       'expires_at', v_cert,
                       'warning', v_cert is not null and v_cert <= now() + interval '30 days'),
    jsonb_build_object('key', 'services', 'label', 'wsfe y ws_sr_constancia_inscripcion autorizados',
                       'ok', v_ip.services_checked_at is not null));
  if p_env = 'produccion' then
    v_items := v_items || jsonb_build_array(
      jsonb_build_object('key', 'homologation', 'label', 'Homologación: 3 facturas, 1 NC y 1 ND aprobadas',
                         'ok', v_fc >= 3 and v_nc >= 1 and v_nd >= 1,
                         'counts', jsonb_build_object('invoice', v_fc, 'credit_note', v_nc, 'debit_note', v_nd)),
      jsonb_build_object('key', 'prod_probe', 'label', 'Prueba de producción de los últimos 7 días',
                         'ok', coalesce(v_ip.prod_probe_at > now() - interval '7 days', false)));
  end if;
  return jsonb_build_object(
    'environment', p_env,
    'ok', not exists (select 1 from jsonb_array_elements(v_items) i where not (i ->> 'ok')::boolean),
    'items', v_items);
end;
$$;
revoke all on function public._platform_issuer_checklist(text) from public, anon, authenticated;
grant execute on function public._platform_issuer_checklist(text) to service_role;

-- ¿Se puede emitir en este ambiente? Homologación: emisor con CUIT, condición
-- y PV, y certificado. Producción: el checklist entero (§16.5: emisión
-- apagada hasta completarlo).
create or replace function public._platform_issuer_ready(p_env text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_ip platform_issuer_profile%rowtype;
begin
  select * into v_ip from platform_issuer_profile where environment = p_env;
  if not found or not v_ip.is_active or v_ip.cuit is null or v_ip.iva_condition is null or v_ip.pto_vta is null
     or not coalesce(arca_platform_ready(p_env), false) then
    return false;
  end if;
  if p_env = 'produccion' then
    return coalesce((_platform_issuer_checklist('produccion') ->> 'ok')::boolean, false);
  end if;
  return true;
end;
$$;
revoke all on function public._platform_issuer_ready(text) from public, anon, authenticated;

-- PV de la plataforma: super_admin, con motivo. Cambiarlo invalida la
-- verificación del PV y no se permite con un comprobante en vuelo.
create or replace function public.internal_set_platform_issuer_pos(p_env text, p_pto_vta integer, p_reason text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_reason text;
  v_before platform_issuer_profile%rowtype;
  v_after  platform_issuer_profile%rowtype;
begin
  perform platform_assert_super_admin();
  v_reason := platform_assert_reason(p_reason);
  if p_env is null or p_env not in ('homologacion', 'produccion') then
    raise exception 'invalid_environment' using errcode = '22023';
  end if;
  if p_pto_vta is not null and (p_pto_vta < 1 or p_pto_vta > 99998) then
    raise exception 'invalid_pto_vta' using errcode = '22023';
  end if;
  select * into v_before from platform_issuer_profile where environment = p_env for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_before.pto_vta is distinct from p_pto_vta
     and exists (select 1 from platform_documents d where d.environment = p_env and d.status = 'sending') then
    raise exception 'document_in_flight' using errcode = '55006';
  end if;
  -- §16.5: el PV de la plataforma nunca es el de un negocio con la misma CUIT.
  if p_pto_vta is not null and v_before.cuit is not null and exists (
       select 1 from tax_settings ts
        where ts.cuit = v_before.cuit
          and (exists (select 1 from stores s where s.tenant_id = ts.tenant_id and s.afip_pos_number = p_pto_vta)
               or exists (select 1 from cash_registers cr where cr.tenant_id = ts.tenant_id and cr.afip_pos_number = p_pto_vta))) then
    raise exception 'pto_vta_used_by_tenant' using errcode = '22023';
  end if;
  update platform_issuer_profile
     set pto_vta = p_pto_vta,
         pto_vta_checked_at = case when pto_vta is distinct from p_pto_vta then null else pto_vta_checked_at end,
         updated_at = now(),
         updated_by = auth.uid()
   where environment = p_env
  returning * into v_after;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data, reason)
  values (null, auth.uid(), 'platform_issuer_profile', null, 'platform_issuer_pos_set',
          jsonb_build_object('environment', p_env, 'pto_vta', v_before.pto_vta),
          jsonb_build_object('environment', p_env, 'pto_vta', v_after.pto_vta), v_reason);
  return _platform_issuer_checklist(p_env);
end;
$$;
revoke all on function public.internal_set_platform_issuer_pos(text, integer, text) from public, anon;
grant execute on function public.internal_set_platform_issuer_pos(text, integer, text) to authenticated;

-- Marca de una verificación contra ARCA hecha por el worker (FIS-049).
create or replace function public.platform_issuer_record_check(p_env text, p_check text, p_pto_vta integer default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_ip platform_issuer_profile%rowtype;
begin
  if p_check not in ('pto_vta', 'services', 'prod_probe') then
    raise exception 'invalid_check' using errcode = '22023';
  end if;
  if p_check = 'prod_probe' and p_env is distinct from 'produccion' then
    raise exception 'invalid_environment' using errcode = '22023';
  end if;
  select * into v_ip from platform_issuer_profile where environment = p_env for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  -- El PV verificado tiene que ser el configurado (no uno que cambió en el medio).
  if p_check = 'pto_vta' and (v_ip.pto_vta is null or v_ip.pto_vta is distinct from p_pto_vta) then
    raise exception 'pto_vta_mismatch' using errcode = '22023';
  end if;
  update platform_issuer_profile
     set pto_vta_checked_at = case when p_check = 'pto_vta' then now() else pto_vta_checked_at end,
         services_checked_at = case when p_check = 'services' then now() else services_checked_at end,
         prod_probe_at = case when p_check = 'prod_probe' then now() else prod_probe_at end
   where environment = p_env;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (null, null, 'platform_issuer_profile', null, 'platform_issuer_check_recorded',
          jsonb_build_object('environment', p_env, 'check', p_check, 'pto_vta', p_pto_vta));
  return _platform_issuer_checklist(p_env);
end;
$$;
revoke all on function public.platform_issuer_record_check(text, text, integer) from public, anon, authenticated;
grant execute on function public.platform_issuer_record_check(text, text, integer) to service_role;

-- -----------------------------------------------------------------------------
-- F) Snapshot (receptor, emisor, letra, serie e IVA) y encolado
-- -----------------------------------------------------------------------------
-- Congela el comprobante con el emisor activo y el perfil vigente del negocio.
-- Sólo mientras no tenga número (§7.3: después, la corrección es por NC). La
-- NC / ND toma la letra del asociado (§16.3). IVA incluido en el total (§7.4):
-- A y B discriminan neto = total / 1,21 redondeado y el IVA es el resto; la C
-- lleva el total como neto.
create or replace function public._platform_doc_freeze(p_doc uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v       platform_documents%rowtype;
  v_ip    platform_issuer_profile%rowtype;
  v_rec   jsonb;
  v_let   text;
  v_tipo  integer;
  v_net   bigint;
  v_iva   bigint;
begin
  select * into v from platform_documents where id = p_doc for update;
  if not found or v.cbte_nro is not null or v.status not in ('draft', 'scheduled', 'pending') then
    return;
  end if;
  select * into v_ip from platform_issuer_profile where is_active limit 1;
  v_rec := _tenant_billing_profile_eff(v.tenant_id);
  if v.kind = 'invoice' then
    v_let := v_rec ->> 'letter';
  else
    select a.letter into v_let from platform_documents a where a.id = v.assoc_document_id;
  end if;
  v_tipo := case when v_let is null then null
                 else arca_cbte_tipo(v_let, case v.kind when 'invoice' then 'factura' when 'debit_note' then 'nd' else 'nc' end) end;
  if v_let in ('A', 'B') then
    v_net := round(v.total_cents * 100 / 121.0)::bigint;
    v_iva := v.total_cents - v_net;
  else
    v_net := v.total_cents;
    v_iva := 0;
  end if;
  update platform_documents
     set letter = v_let,
         cbte_tipo = v_tipo,
         environment = v_ip.environment,
         pto_vta = v_ip.pto_vta,
         receptor = v_rec,
         issuer = jsonb_build_object('environment', v_ip.environment, 'cuit', v_ip.cuit,
                                     'razon_social', v_ip.razon_social, 'iva_condition', v_ip.iva_condition,
                                     'domicilio_comercial', v_ip.domicilio_comercial, 'pto_vta', v_ip.pto_vta),
         net_cents = v_net,
         iva_cents = v_iva,
         exempt_cents = 0,
         iva_lines = case when v_iva > 0 or v_let in ('A', 'B')
                          then jsonb_build_array(jsonb_build_object('id', 5, 'rate', 21,
                                                                    'base_cents', v_net, 'amount_cents', v_iva))
                          else '[]'::jsonb end
   where id = p_doc;
end;
$$;
revoke all on function public._platform_doc_freeze(uuid) from public, anon, authenticated;

-- Factura de un cargo, idempotente por inv:{charge_id} (5 encolados = 1
-- documento). Devuelve el id (el existente si ya estaba). Los punitorios no se
-- facturan acá: van por ND (platform_fiscal_pending). Exentos: no se factura.
create or replace function public.platform_doc_enqueue_for_charge(p_charge uuid, p_scheduled_for timestamptz default null)
returns uuid
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  c      platform_charges%rowtype;
  v_key  text;
  v_id   uuid;
  v_sched boolean := p_scheduled_for is not null and p_scheduled_for > now();
begin
  select * into c from platform_charges where id = p_charge;
  if not found then
    raise exception 'charge_not_found' using errcode = 'P0002';
  end if;
  v_key := 'inv:' || c.id::text;
  select d.id into v_id from platform_documents d where d.idempotency_key = v_key;
  if v_id is not null then
    return v_id;
  end if;
  if c.voided_at is not null or c.status in ('voided', 'written_off') then
    raise exception 'charge_not_billable' using errcode = '22023';
  end if;
  if c.kind = 'interest' then
    raise exception 'charge_is_interest' using errcode = '22023';
  end if;
  if c.total_cents <= 0 then
    raise exception 'charge_zero' using errcode = '22023';
  end if;
  if coalesce(platform_effective_billing_mode(c.tenant_id), '') = 'exempt' then
    raise exception 'tenant_exempt' using errcode = '22023';
  end if;

  insert into platform_documents (tenant_id, kind, charge_id, total_cents, net_cents, status, scheduled_for,
                                  next_attempt_at, service_from, service_to, payment_due, ledger_movement_ids,
                                  idempotency_key)
  values (c.tenant_id, 'invoice', c.id, c.total_cents, c.total_cents,
          case when v_sched then 'scheduled' else 'pending' end,
          case when v_sched then p_scheduled_for end,
          coalesce(case when v_sched then p_scheduled_for end, now()),
          coalesce(c.period_start, c.period_end, c.due_date), coalesce(c.period_end, c.period_start, c.due_date), c.due_date,
          coalesce((select array_agg(l.id order by l.created_at) from platform_ledger l
                     where l.charge_id = c.id and l.kind = 'charge'), '{}'),
          v_key)
  on conflict (idempotency_key) do nothing
  returning id into v_id;
  if v_id is null then
    select d.id into v_id from platform_documents d where d.idempotency_key = v_key;
    return v_id;
  end if;

  insert into platform_document_lines (document_id, tenant_id, position, source, description, qty, unit_cents, amount_cents)
  select v_id, c.tenant_id, cl.position, cl.source, left(cl.description, 300), cl.qty, cl.unit_cents, cl.amount_cents
    from platform_charge_lines cl where cl.charge_id = c.id;
  if not found then
    insert into platform_document_lines (document_id, tenant_id, position, source, description, qty, unit_cents, amount_cents)
    values (v_id, c.tenant_id, 0, 'charge', left(c.description, 300), 1, c.total_cents, c.total_cents);
  end if;
  if not v_sched then
    perform _platform_doc_freeze(v_id);
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (c.tenant_id, null, 'platform_document', v_id, 'platform_document_enqueued',
          jsonb_build_object('kind', 'invoice', 'charge_id', c.id, 'total_cents', c.total_cents,
                             'scheduled_for', case when v_sched then p_scheduled_for end));
  return v_id;
end;
$$;
revoke all on function public.platform_doc_enqueue_for_charge(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.platform_doc_enqueue_for_charge(uuid, timestamptz) to service_role;

-- ND / NC desde platform_fiscal_pending (ADR-128). Devuelve el id, o null si
-- todavía no se puede (no hay factura del cargo para la ND, o la ND de la
-- condonación todavía no es documento). Idempotente por la clave del pendiente.
create or replace function public._platform_doc_from_fiscal_pending(p_id uuid)
returns uuid
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  f        platform_fiscal_pending%rowtype;
  v_assoc  platform_documents%rowtype;
  v_id     uuid;
  v_kind   text;
  v_desc   text;
begin
  select * into f from platform_fiscal_pending where id = p_id for update;
  if not found or f.status <> 'pending_h130' then
    return null;
  end if;
  if f.document_id is not null then
    return f.document_id;
  end if;
  select d.id into v_id from platform_documents d where d.idempotency_key = f.idempotency_key;
  if v_id is not null then
    update platform_fiscal_pending set document_id = v_id, updated_at = now() where id = f.id;
    return v_id;
  end if;

  if f.kind = 'debit_note' then
    v_kind := 'debit_note';
    -- CbtesAsoc → la factura del cargo vencido (§7.1).
    select * into v_assoc from platform_documents d
     where d.idempotency_key = 'inv:' || f.charge_id::text and d.status not in ('cancelled', 'rejected');
  else
    v_kind := 'credit_note';
    -- La condonación corrige la ND que facturó el punitorio.
    select * into v_assoc from platform_documents d
     where d.fiscal_pending_id = f.assoc_id and d.status not in ('cancelled', 'rejected');
  end if;
  if v_assoc.id is null then
    return null;
  end if;

  v_desc := case f.concept
              when 'interest_collected' then 'Punitorios por pago fuera de término'
              when 'interest_month' then 'Punitorios del mes ' || coalesce(to_char(f.period_month, 'MM/YYYY'), '')
              else 'Condonación de punitorios' end;

  insert into platform_documents (tenant_id, kind, assoc_document_id, fiscal_pending_id, charge_id, total_cents,
                                  net_cents, status, service_from, service_to, payment_due, ledger_movement_ids,
                                  reason, idempotency_key)
  values (f.tenant_id, v_kind, v_assoc.id, f.id, f.charge_id, f.amount_cents, f.amount_cents, 'pending',
          v_assoc.service_from, v_assoc.service_to, v_assoc.payment_due,
          case when f.ledger_movement_id is null then '{}'::uuid[] else array[f.ledger_movement_id] end,
          left(coalesce(f.note, v_desc), 500), f.idempotency_key)
  returning id into v_id;
  insert into platform_document_lines (document_id, tenant_id, position, source, description, qty, unit_cents, amount_cents)
  values (v_id, f.tenant_id, 0, case when v_kind = 'debit_note' then 'interest' else 'interest_waiver' end,
          v_desc, 1, f.amount_cents, f.amount_cents);
  perform _platform_doc_freeze(v_id);
  update platform_fiscal_pending set document_id = v_id, updated_at = now() where id = f.id;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (f.tenant_id, null, 'platform_document', v_id, 'platform_document_enqueued',
          jsonb_build_object('kind', v_kind, 'fiscal_pending_id', f.id, 'assoc_document_id', v_assoc.id,
                             'total_cents', f.amount_cents, 'concept', f.concept));
  return v_id;
end;
$$;
revoke all on function public._platform_doc_from_fiscal_pending(uuid) from public, anon, authenticated;

-- Lote: convierte los pendientes que ya tienen asociado. Una falla (p. ej. el
-- tope de NC) no frena el resto: queda en audit_logs y el pendiente sigue.
create or replace function public.platform_doc_consume_fiscal_pending(p_limit integer default 50)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  r         record;
  v_id      uuid;
  v_created integer := 0;
  v_waiting integer := 0;
  v_failed  integer := 0;
begin
  for r in
    select f.id, f.tenant_id from platform_fiscal_pending f
     where f.status = 'pending_h130' and f.document_id is null
     order by f.kind desc, f.created_at  -- ND antes que NC: la NC de condonación necesita su ND
     limit greatest(1, least(coalesce(p_limit, 50), 500))
  loop
    begin
      v_id := _platform_doc_from_fiscal_pending(r.id);
      if v_id is null then
        v_waiting := v_waiting + 1;
      else
        v_created := v_created + 1;
      end if;
    exception when others then
      v_failed := v_failed + 1;
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
      values (r.tenant_id, null, 'platform_fiscal_pending', r.id, 'platform_document_enqueue_failed',
              jsonb_build_object('error', sqlerrm, 'code', sqlstate));
    end;
  end loop;
  return jsonb_build_object('created', v_created, 'waiting', v_waiting, 'failed', v_failed);
end;
$$;
revoke all on function public.platform_doc_consume_fiscal_pending(integer) from public, anon, authenticated;
grant execute on function public.platform_doc_consume_fiscal_pending(integer) to service_role;

-- -----------------------------------------------------------------------------
-- G) Worker: claim → mark_sending → apply_result (sólo service_role)
-- -----------------------------------------------------------------------------
-- Toma con lease (3 min) en el ambiente del emisor activo, un comprobante en
-- vuelo por serie. Un "sending" con el lease vencido vuelve como recuperación
-- (resultado incierto: el worker consulta FECompConsultar antes de reenviar).
-- La NC / ND espera a que su asociado esté aprobado. Emisor incompleto →
-- {skipped: 'issuer_not_ready'} y nada cambia.
create or replace function public.platform_doc_claim(p_limit integer default 5)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_env    text;
  r        record;
  v_taken  text[] := '{}';
  v_key    text;
  v_items  jsonb := '[]'::jsonb;
  v_n      integer := 0;
  v_max    integer := greatest(1, least(coalesce(p_limit, 5), 50));
begin
  select ip.environment into v_env from platform_issuer_profile ip where ip.is_active limit 1;
  if v_env is null or not _platform_issuer_ready(v_env) then
    return jsonb_build_object('skipped', 'issuer_not_ready', 'environment', v_env, 'items', '[]'::jsonb);
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('platform_doc_claim', 0)) then
    return jsonb_build_object('skipped', 'running', 'environment', v_env, 'items', '[]'::jsonb);
  end if;

  -- Sin número y con el origen caído (cargo anulado, pendiente fiscal
  -- cancelado): se cancelan antes de emitir.
  update platform_documents d
     set status = 'cancelled', last_error_code = 'source_cancelled',
         last_error = 'El cargo o el pendiente fiscal se anuló antes de emitir.'
   where d.status in ('scheduled', 'pending', 'requires_action') and d.cbte_nro is null
     and ((d.kind = 'invoice' and exists (select 1 from platform_charges c where c.id = d.charge_id
                                           and (c.voided_at is not null or c.status = 'voided')))
          or exists (select 1 from platform_fiscal_pending f where f.id = d.fiscal_pending_id and f.status = 'cancelled'));

  -- Programados vencidos → pendientes (se congelan ahora, §7.3).
  for r in
    select d.id from platform_documents d
     where d.status = 'scheduled' and d.scheduled_for <= now()
     order by d.scheduled_for limit 200
  loop
    update platform_documents set status = 'pending', next_attempt_at = now() where id = r.id;
    perform _platform_doc_freeze(r.id);
  end loop;

  -- Sin número y con la foto incompleta o de otro ambiente: se vuelve a
  -- congelar con el emisor activo.
  for r in
    select d.id from platform_documents d
     where d.status = 'pending' and d.cbte_nro is null
       and (d.letter is null or d.cbte_tipo is null or d.pto_vta is null or d.environment is distinct from v_env)
     limit 200
  loop
    perform _platform_doc_freeze(r.id);
  end loop;

  -- Bloqueos antes de mandar (§7.3.5): sin condición del receptor o A sin
  -- CUIT verificado → requires_action, con el motivo.
  update platform_documents d
     set status = 'requires_action',
         last_error_code = case when d.letter is null then 'receptor_incomplete' else 'receptor_unverified' end,
         last_error = case when d.letter is null
                           then 'Falta la condición frente al IVA del receptor (RG 5616).'
                           else 'Factura A sin CUIT verificado del receptor.' end
   where d.status = 'pending' and d.cbte_nro is null and d.environment = v_env
     and d.kind = 'invoice'
     and (d.letter is null or (d.letter = 'A' and coalesce((d.receptor ->> 'blocked_a_unverified')::boolean, false)));

  for r in
    select d.id, d.status, d.environment, d.pto_vta, d.cbte_tipo
      from platform_documents d
     where d.environment = v_env
       and ((d.status = 'pending' and d.next_attempt_at <= now()
             and d.letter is not null and d.cbte_tipo is not null and d.pto_vta is not null)
            or (d.status = 'sending' and d.claimed_at < now() - interval '3 minutes'))
       and (d.assoc_document_id is null
            or exists (select 1 from platform_documents a where a.id = d.assoc_document_id and a.status = 'approved'))
     order by (d.status = 'sending') desc, d.created_at, d.id
     limit 200
  loop
    v_key := r.environment || ':' || r.pto_vta || ':' || r.cbte_tipo;
    continue when v_key = any (v_taken);
    continue when r.status = 'pending' and exists (
      select 1 from platform_documents o
       where o.environment = r.environment and o.pto_vta = r.pto_vta and o.cbte_tipo = r.cbte_tipo
         and o.status = 'sending' and o.id <> r.id);
    v_taken := v_taken || v_key;
    update platform_documents
       set status = 'sending', claimed_at = now(), attempts = attempts + 1
     where id = r.id;
    v_items := v_items || jsonb_build_array(jsonb_build_object('id', r.id, 'recovering', r.status = 'sending'));
    v_n := v_n + 1;
    exit when v_n >= v_max;
  end loop;
  return jsonb_build_object('environment', v_env, 'items', v_items);
end;
$$;
revoke all on function public.platform_doc_claim(integer) from public, anon, authenticated;
grant execute on function public.platform_doc_claim(integer) to service_role;

-- Número asignado, guardado ANTES de mandar: si el proceso muere, la
-- recuperación sabe qué número consultar.
create or replace function public.platform_doc_mark_sending(p_doc uuid, p jsonb)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_nro bigint := (p ->> 'cbte_nro')::bigint;
begin
  if v_nro is null or v_nro <= 0 then
    raise exception 'invalid_cbte_nro' using errcode = '22023';
  end if;
  update platform_documents
     set cbte_nro = v_nro,
         issue_date = coalesce((p ->> 'issue_date')::date, issue_date),
         concepto = coalesce((p ->> 'concepto')::integer, concepto),
         service_from = coalesce((p ->> 'service_from')::date, service_from),
         service_to = coalesce((p ->> 'service_to')::date, service_to),
         payment_due = coalesce((p ->> 'payment_due')::date, payment_due),
         claimed_at = now()
   where id = p_doc and status = 'sending';
  return found;
end;
$$;
revoke all on function public.platform_doc_mark_sending(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.platform_doc_mark_sending(uuid, jsonb) to service_role;

-- Resultado de un intento. outcome:
--   approved         CAE recibido (o recuperado con FECompConsultar).
--   rejected         ARCA lo rechazó: el número no se consumió.
--   retry            error transitorio: vuelve a la cola; a los 10 intentos
--                    pasa a dead-letter (requires_action).
--   requires_action  falta algo (certificado, PV, datos): no se reintenta solo.
-- El request y el response se guardan sin Token ni Sign.
create or replace function public.platform_doc_apply_result(p_doc uuid, p jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v         platform_documents%rowtype;
  v_outcome text := p ->> 'outcome';
  v_status  text;
  v_dead    boolean := false;
  v_keep    boolean := coalesce((p ->> 'keep_number')::boolean, false);
  v_req     text := regexp_replace(regexp_replace(p ->> 'request_xml', '<(\w+:)?Token>[^<]*</(\w+:)?Token>', '<Token>***</Token>', 'g'),
                                   '<(\w+:)?Sign>[^<]*</(\w+:)?Sign>', '<Sign>***</Sign>', 'g');
  v_res     text := regexp_replace(regexp_replace(p ->> 'response_xml', '<(\w+:)?Token>[^<]*</(\w+:)?Token>', '<Token>***</Token>', 'g'),
                                   '<(\w+:)?Sign>[^<]*</(\w+:)?Sign>', '<Sign>***</Sign>', 'g');
begin
  if v_outcome is null or v_outcome not in ('approved', 'rejected', 'retry', 'requires_action') then
    raise exception 'invalid_outcome' using errcode = '22023';
  end if;
  select * into v from platform_documents where id = p_doc for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v.status <> 'sending' then
    return jsonb_build_object('status', v.status, 'ignored', true);
  end if;
  if v_outcome = 'approved' and (coalesce(p ->> 'cae', '') = '' or coalesce((p ->> 'cbte_nro')::bigint, v.cbte_nro) is null) then
    raise exception 'cae_required' using errcode = '22023';
  end if;

  v_status := v_outcome;
  if v_outcome = 'retry' then
    if v.attempts >= 10 then
      v_status := 'requires_action';
      v_dead := true;
    else
      v_status := 'pending';
    end if;
  end if;

  update platform_documents set
    status = v_status,
    claimed_at = null,
    cbte_nro = case when v_outcome = 'approved' then coalesce((p ->> 'cbte_nro')::bigint, cbte_nro)
                    when v_keep then cbte_nro else null end,
    issue_date = case when v_outcome = 'approved' then coalesce((p ->> 'issue_date')::date, issue_date)
                      when v_keep then issue_date else null end,
    cae = case when v_outcome = 'approved' then p ->> 'cae' else cae end,
    cae_vto = case when v_outcome = 'approved' then (p ->> 'cae_vto')::date else cae_vto end,
    qr_url = case when v_outcome = 'approved' then p ->> 'qr_url' else qr_url end,
    approved_at = case when v_outcome = 'approved' then now() else approved_at end,
    next_attempt_at = case when v_status = 'pending'
                           then coalesce((p ->> 'next_attempt_at')::timestamptz, now() + interval '1 minute')
                           else next_attempt_at end,
    dead_letter_at = case when v_dead then now() else dead_letter_at end,
    last_error_code = case when v_outcome = 'approved' then null
                           when v_dead then coalesce(p ->> 'error_code', 'retries_exhausted')
                           else p ->> 'error_code' end,
    last_error = case when v_outcome = 'approved' then null
                      when v_dead then 'Reintentos agotados: ' || coalesce(p ->> 'error_msg', 'sin respuesta de ARCA')
                      else left(p ->> 'error_msg', 1000) end
  where id = p_doc
  returning * into v;

  insert into platform_document_events (document_id, tenant_id, environment, action, outcome, attempt, error_code,
                                        error_msg, duration_ms, request_xml, response_xml)
  values (v.id, v.tenant_id, v.environment, coalesce(p ->> 'action', 'FECAESolicitar'),
          case when v_dead then 'dead_letter' else v_outcome end, v.attempts,
          p ->> 'error_code', left(p ->> 'error_msg', 1000), (p ->> 'duration_ms')::integer, v_req, v_res);

  if v_status = 'approved' then
    update platform_fiscal_pending set status = 'issued', updated_at = now()
     where id = v.fiscal_pending_id and status = 'pending_h130';
  end if;
  if v_status in ('approved', 'rejected', 'requires_action') then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v.tenant_id, null, 'platform_document', v.id, 'platform_document_' || v_status,
            jsonb_build_object('kind', v.kind, 'environment', v.environment, 'pto_vta', v.pto_vta,
                               'cbte_tipo', v.cbte_tipo, 'cbte_nro', v.cbte_nro, 'total_cents', v.total_cents,
                               'dead_letter', v_dead, 'error_code', v.last_error_code));
  end if;
  return jsonb_build_object('status', v.status, 'dead_letter', v_dead);
end;
$$;
revoke all on function public.platform_doc_apply_result(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.platform_doc_apply_result(uuid, jsonb) to service_role;
