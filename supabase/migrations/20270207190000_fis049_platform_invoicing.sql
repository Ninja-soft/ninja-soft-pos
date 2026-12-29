-- =============================================================================
-- 20270207190000_fis049_platform_invoicing  (FIS-049 · ADR-252)
-- Worker platform_invoicing: emisión con CAE de los comprobantes de la
-- plataforma y PDF en el servidor (H130 / F20-4).
--
-- Sobre FIS-048 (ADR-250), que no se toca:
--   A) platform_invoicing_context(): estado del emisor activo para el worker
--      (configurado, listo, marcas de las verificaciones, pendientes).
--   B) platform_doc_snapshot(doc): foto del comprobante para armar el pedido
--      (documento congelado, líneas, asociado de la NC / ND y la última fecha
--      de la serie), espejo de arca_snapshot.
--   C) platform_doc_set_pdf(doc, path, sha256): guarda el PDF de un aprobado,
--      sólo dentro de la carpeta del negocio del bucket platform-documents
--      (ADR-251).
--   D) platform_doc_link_auto_documents(limit): puente con FIS-053. Cada
--      documento programado de platform_auto_documents encola la factura de
--      su cargo (o de los cargos que pagó) con platform_doc_enqueue_for_charge
--      y guarda document_id (también los 'failed' de FIS-053: falló el email
--      no fiscal, no el cobro). on_payment: FchVtoPago = fecha del pago (§16.2).
--      Un error queda en fiscal_link_error y no se reintenta solo.
--   E) platform_invoicing_due() y el cron platform-invoicing (cada 5 min):
--      sólo llama a la Edge si el emisor activo está configurado (CUIT,
--      condición, PV y certificado) y hay algo para hacer. Hoy, sin CUIT,
--      nunca llama.
--
-- Todas las funciones son sólo service_role (el cron corre como postgres).
-- Compatible hacia atrás (expand): funciones nuevas y una columna nueva con
-- default null en platform_auto_documents. No reemplaza ninguna función.
-- =============================================================================

alter table public.platform_auto_documents
  add column if not exists fiscal_link_error text check (fiscal_link_error is null or char_length(fiscal_link_error) <= 500);
comment on column public.platform_auto_documents.fiscal_link_error is
  'FIS-049 (ADR-252): por qué no se pudo encolar la factura fiscal (negocio exento, cargo de punitorios, sin cargo facturable). null = sin error.';

-- -----------------------------------------------------------------------------
-- A) Contexto del emisor activo
-- -----------------------------------------------------------------------------
create or replace function public.platform_invoicing_context()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_ip      platform_issuer_profile%rowtype;
  v_cert    boolean;
  v_reason  text;
  v_pending integer;
begin
  select * into v_ip from platform_issuer_profile where is_active limit 1;
  select count(*) into v_pending from platform_documents d where d.status in ('draft', 'scheduled', 'pending');
  if v_ip.environment is null then
    return jsonb_build_object('environment', null, 'configured', false, 'ready', false,
                              'reason', 'issuer_missing', 'pending_documents', v_pending);
  end if;
  v_cert := coalesce(arca_platform_ready(v_ip.environment), false);
  v_reason := case
    when v_ip.cuit is null or v_ip.cuit !~ '^\d{11}$' then 'issuer_cuit_missing'
    when v_ip.iva_condition is null then 'issuer_incomplete'
    when v_ip.pto_vta is null then 'pto_vta_missing'
    when not v_cert then 'certificate_missing'
  end;
  return jsonb_build_object(
    'environment', v_ip.environment,
    'configured', v_reason is null,
    'ready', v_reason is null and _platform_issuer_ready(v_ip.environment),
    'reason', v_reason,
    'cuit', v_ip.cuit,
    'razon_social', v_ip.razon_social,
    'iva_condition', v_ip.iva_condition,
    'domicilio_comercial', v_ip.domicilio_comercial,
    'pto_vta', v_ip.pto_vta,
    'pto_vta_checked_at', v_ip.pto_vta_checked_at,
    'services_checked_at', v_ip.services_checked_at,
    'prod_probe_at', v_ip.prod_probe_at,
    'pending_documents', v_pending);
end;
$$;
revoke all on function public.platform_invoicing_context() from public, anon, authenticated;
grant execute on function public.platform_invoicing_context() to service_role;

-- -----------------------------------------------------------------------------
-- B) Foto del comprobante para el worker
-- -----------------------------------------------------------------------------
-- nro_taken: el índice único del número por serie (FIS-048) impide que otro
-- comprobante tenga el mismo número, así que siempre es false; se devuelve
-- por paridad con arca_snapshot (FIS-008).
create or replace function public.platform_doc_snapshot(p_doc uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  d       platform_documents%rowtype;
  a       platform_documents%rowtype;
  v_last  date;
  v_lines jsonb;
begin
  select * into d from platform_documents where id = p_doc;
  if not found then
    return null;
  end if;
  if d.assoc_document_id is not null then
    select * into a from platform_documents where id = d.assoc_document_id;
  end if;
  select max(o.issue_date) into v_last
    from platform_documents o
   where o.environment = d.environment and o.pto_vta = d.pto_vta and o.cbte_tipo = d.cbte_tipo
     and o.id <> d.id and o.cbte_nro is not null and o.status in ('approved', 'sending', 'pending');
  select coalesce(jsonb_agg(jsonb_build_object('description', l.description, 'qty', l.qty, 'unit_cents', l.unit_cents,
                                               'amount_cents', l.amount_cents, 'source', l.source)
                            order by l.position, l.created_at), '[]'::jsonb)
    into v_lines
    from platform_document_lines l where l.document_id = d.id;

  return jsonb_build_object(
    'document', jsonb_build_object(
      'id', d.id, 'tenant_id', d.tenant_id, 'kind', d.kind, 'letter', d.letter, 'cbte_tipo', d.cbte_tipo,
      'pto_vta', d.pto_vta, 'cbte_nro', d.cbte_nro, 'environment', d.environment, 'issue_date', d.issue_date,
      'concepto', d.concepto, 'service_from', d.service_from, 'service_to', d.service_to, 'payment_due', d.payment_due,
      'receptor', d.receptor, 'issuer', d.issuer, 'net_cents', d.net_cents, 'iva_cents', d.iva_cents,
      'exempt_cents', d.exempt_cents, 'total_cents', d.total_cents, 'iva_lines', d.iva_lines,
      'charge_id', d.charge_id, 'assoc_document_id', d.assoc_document_id, 'reason', d.reason,
      'status', d.status, 'attempts', d.attempts, 'cae', d.cae, 'cae_vto', d.cae_vto, 'qr_url', d.qr_url,
      'approved_at', d.approved_at, 'pdf_path', d.pdf_path),
    'lines', v_lines,
    'assoc', case when a.id is not null then jsonb_build_object(
      'id', a.id, 'kind', a.kind, 'letter', a.letter, 'cbte_tipo', a.cbte_tipo, 'pto_vta', a.pto_vta,
      'cbte_nro', a.cbte_nro, 'issue_date', a.issue_date, 'total_cents', a.total_cents, 'status', a.status) end,
    'last_fch', v_last,
    'nro_taken', false);
end;
$$;
revoke all on function public.platform_doc_snapshot(uuid) from public, anon, authenticated;
grant execute on function public.platform_doc_snapshot(uuid) to service_role;

-- -----------------------------------------------------------------------------
-- C) PDF de un aprobado (bucket platform-documents, ADR-251)
-- -----------------------------------------------------------------------------
create or replace function public.platform_doc_set_pdf(p_doc uuid, p_path text, p_sha256 text)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v platform_documents%rowtype;
begin
  select * into v from platform_documents where id = p_doc for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v.status <> 'approved' then
    raise exception 'not_approved' using errcode = '22023';
  end if;
  -- El objeto vive en la carpeta del negocio: la policy de lectura del dueño
  -- compara pdf_path con storage.objects.name (ADR-251).
  if p_path is null or left(p_path, 37) <> v.tenant_id::text || '/' or p_path like '%..%'
     or p_path !~ '^[0-9a-f-]{36}/[A-Za-z0-9._/-]+\.pdf$' or char_length(p_path) > 300 then
    raise exception 'invalid_pdf_path' using errcode = '22023';
  end if;
  if p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_pdf_sha256' using errcode = '22023';
  end if;
  if v.pdf_path is not distinct from p_path and v.pdf_sha256 is not distinct from p_sha256 then
    return false;
  end if;
  update platform_documents set pdf_path = p_path, pdf_sha256 = p_sha256 where id = p_doc;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v.tenant_id, null, 'platform_document', v.id, 'platform_document_pdf_stored',
          jsonb_build_object('pdf_path', p_path, 'pdf_sha256', p_sha256, 'replaced', v.pdf_path is not null));
  return true;
end;
$$;
revoke all on function public.platform_doc_set_pdf(uuid, text, text) from public, anon, authenticated;
grant execute on function public.platform_doc_set_pdf(uuid, text, text) to service_role;

-- -----------------------------------------------------------------------------
-- D) Puente FIS-053 → factura fiscal
-- -----------------------------------------------------------------------------
-- Cargos facturables de un documento programado: el cargo (on_charge) o los
-- cargos que el pago imputó (on_payment), sin punitorios (van por ND).
create or replace function public.platform_doc_link_auto_documents(p_limit integer default 50)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  r        record;
  c        record;
  v_doc    uuid;
  v_first  uuid;
  v_paid   date;
  v_linked integer := 0;
  v_failed integer := 0;
begin
  for r in
    select a.* from platform_auto_documents a
     where a.document_id is null and a.fiscal_link_error is null
       and a.status in ('scheduled', 'processing', 'sent', 'failed')
     order by a.created_at
     limit greatest(1, least(coalesce(p_limit, 50), 500))
     for update skip locked
  loop
    begin
      v_first := null;
      v_paid := null;
      if r.source = 'payment' then
        select platform_ar_date(p.paid_at) into v_paid from platform_payments p where p.id = r.payment_id;
      end if;
      for c in
        select ch.id
          from platform_charges ch
         where r.source = 'charge' and ch.id = r.charge_id
        union
        select ch.id
          from platform_ledger cr
          join platform_allocations al on al.credit_movement_id = cr.id and al.released_at is null
          join platform_ledger dl on dl.id = al.debit_movement_id
          join platform_charges ch on ch.id = dl.charge_id
         where r.source = 'payment' and cr.payment_id = r.payment_id and cr.kind = 'payment'
           and dl.kind = 'charge' and ch.kind <> 'interest'
         order by 1
      loop
        -- Lo programado sale cuando vence la demora (§7.3); lo ya enviado, ya.
        v_doc := platform_doc_enqueue_for_charge(c.id, case when r.status = 'scheduled' then r.scheduled_at end);
        v_first := coalesce(v_first, v_doc);
        if v_paid is not null then
          update platform_documents
             set payment_due = v_paid
           where id = v_doc and cbte_nro is null and status in ('draft', 'scheduled', 'pending');
        end if;
      end loop;
      if v_first is null then
        raise exception 'no_billable_charge' using errcode = '22023';
      end if;
      update platform_auto_documents set document_id = v_first, updated_at = now() where id = r.id;
      v_linked := v_linked + 1;
    exception when others then
      v_failed := v_failed + 1;
      update platform_auto_documents set fiscal_link_error = left(sqlerrm, 500), updated_at = now() where id = r.id;
      insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
      values (r.tenant_id, null, 'platform_auto_document', r.id, 'platform_document_link_failed',
              jsonb_build_object('error', sqlerrm, 'code', sqlstate));
    end;
  end loop;
  return jsonb_build_object('linked', v_linked, 'failed', v_failed);
end;
$$;
revoke all on function public.platform_doc_link_auto_documents(integer) from public, anon, authenticated;
grant execute on function public.platform_doc_link_auto_documents(integer) to service_role;

-- -----------------------------------------------------------------------------
-- E) ¿Hay algo para hacer? y cron platform-invoicing
-- -----------------------------------------------------------------------------
-- Emisor configurado y: cola vencida o en vuelo vencido, pendientes fiscales o
-- programados sin enlazar, aprobados sin PDF, o (producción) verificaciones de
-- más de un día.
create or replace function public.platform_invoicing_due()
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_ctx jsonb := platform_invoicing_context();
begin
  if not coalesce((v_ctx ->> 'configured')::boolean, false) then
    return false;
  end if;
  -- Las verificaciones sólo disparan la corrida en producción (las exige su
  -- checklist); en homologación FEParamGetPtosVenta suele volver vacío y
  -- llamaría cada 5 minutos para nada. Igual se repiten en cualquier corrida.
  return (v_ctx ->> 'environment' = 'produccion'
          and ((v_ctx ->> 'pto_vta_checked_at') is null
               or (v_ctx ->> 'pto_vta_checked_at')::timestamptz < now() - interval '1 day'
               or (v_ctx ->> 'services_checked_at') is null
               or (v_ctx ->> 'services_checked_at')::timestamptz < now() - interval '1 day'
               or (v_ctx ->> 'prod_probe_at') is null
               or (v_ctx ->> 'prod_probe_at')::timestamptz < now() - interval '1 day'))
      or exists (select 1 from platform_documents d
                  where (d.status = 'pending' and d.next_attempt_at <= now())
                     or (d.status = 'scheduled' and d.scheduled_for <= now())
                     or (d.status = 'sending' and d.claimed_at < now() - interval '3 minutes')
                     or (d.status = 'approved' and d.pdf_path is null))
      or exists (select 1 from platform_fiscal_pending f where f.status = 'pending_h130' and f.document_id is null)
      or exists (select 1 from platform_auto_documents a
                  where a.document_id is null and a.fiscal_link_error is null
                    and a.status in ('scheduled', 'processing', 'sent', 'failed'));
end;
$$;
revoke all on function public.platform_invoicing_due() from public, anon, authenticated;
grant execute on function public.platform_invoicing_due() to service_role;

-- URL desde platform_secrets (ADR-208/242). No llama a la Edge si no hay emisor
-- configurado o nada para hacer.
do $cron$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron no disponible; se omite platform-invoicing.';
    return;
  end if;
  perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'platform-invoicing';
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    raise notice 'pg_net no disponible; se omite platform-invoicing.';
    return;
  end if;
  perform cron.schedule('platform-invoicing', '1-56/5 * * * *', $job$
    select net.http_post(
      url := (select secrets ->> 'url' from platform_secrets where key = 'internal_cron') || '/functions/v1/platform_invoicing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'apikey', (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'X-Cron-Secret', (select secrets ->> 'token' from platform_secrets where key = 'internal_cron')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 55000
    )
    where platform_invoicing_due();
  $job$);
end;
$cron$;
