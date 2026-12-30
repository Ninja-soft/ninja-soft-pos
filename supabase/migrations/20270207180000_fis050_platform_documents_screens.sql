-- =============================================================================
-- 20270207180000_fis050_platform_documents_screens  (FIS-050 · ADR-251)
-- Pantallas de comprobantes de plataforma: lecturas, reintento y PDF.
--
-- Sobre el modelo de FIS-048 (20270207160000_fis048_platform_documents, que no
-- cambia). Lo que necesitan las pantallas y la RLS de tablas no alcanza:
--
--   A) Bucket privado platform-documents (<tenant_id>/…pdf). Lo escribe sólo
--      service_role (worker FIS-049). Lee: staff de Cobranzas con el header
--      interno, y el dueño o la encargada sólo el PDF de un comprobante
--      APROBADO de su negocio (pdf_path = nombre del objeto). La URL firmada
--      la arma el front con 10 minutos (§7).
--   B) internal_platform_documents(p_tenant, p_status, p_limit): lista para
--      Cobranzas y la ficha del negocio, con el nombre del negocio, el estado
--      de la emisión (ambiente activo y si está lista) y los comprobantes NO
--      fiscales de FIS-053 (platform_auto_documents) del mismo alcance.
--   C) internal_platform_issuer_checklist(): checklist §16.1 de los dos
--      ambientes para el semáforo (_platform_issuer_checklist es sólo
--      service_role).
--   D) internal_platform_doc_retry(p_doc, p_reason): un rechazado o un
--      "requiere acción" vuelve a pendiente (intentos en 0, sin dead-letter),
--      con motivo, evento y auditoría. No toca el número reservado: si quedó
--      uno incierto (keep_number) el worker lo recupera con FECompConsultar.
--   E) my_platform_documents(): el dueño o la encargada ven sus comprobantes
--      aprobados y si NinjaSoft ya emite, sin datos del emisor.
--
-- Staff siempre por platform_staff_billing_role() (exige internal_scope(),
-- ADR-052); nunca is_internal() pelado. Compatible hacia atrás: bucket,
-- policies y funciones nuevas; no reemplaza nada existente.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Bucket del PDF
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('platform-documents', 'platform-documents', false, 5242880, array['application/pdf'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "platform_documents_pdf_read" on storage.objects;
create policy "platform_documents_pdf_read" on storage.objects for select to authenticated
  using (bucket_id = 'platform-documents'
         and ((select public.platform_staff_billing_role()) in ('cobranzas', 'admin', 'super_admin')
              or ((storage.foldername(name))[1] = (select public.current_tenant_id())::text
                  and (select public.is_tenant_manager())
                  and exists (select 1 from public.platform_documents d
                               where d.tenant_id = (select public.current_tenant_id())
                                 and d.status = 'approved'
                                 and d.environment = 'produccion'
                                 and d.pdf_path = storage.objects.name))));

-- -----------------------------------------------------------------------------
-- Estado de la emisión (sin datos sensibles del emisor)
-- -----------------------------------------------------------------------------
create or replace function public._platform_issuing_state()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_env text;
begin
  select ip.environment into v_env
    from platform_issuer_profile ip
   where ip.is_active
   order by (ip.environment = 'produccion') desc
   limit 1;
  return jsonb_build_object(
    'active_environment', v_env,
    'has_cuit', exists (select 1 from platform_issuer_profile ip where ip.cuit ~ '^\d{11}$'),
    'ready', v_env is not null and coalesce(_platform_issuer_ready(v_env), false));
end;
$$;
revoke all on function public._platform_issuing_state() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- B) Lista del staff
-- -----------------------------------------------------------------------------
create or replace function public.internal_platform_documents(
  p_tenant uuid default null,
  p_status text default null,
  p_limit  integer default 200
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 200), 500));
begin
  if platform_staff_billing_role() is null
     or platform_staff_billing_role() not in ('cobranzas', 'admin', 'super_admin') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_status is not null and p_status not in ('draft', 'scheduled', 'pending', 'sending', 'approved', 'rejected',
                                                'requires_action', 'cancelled') then
    raise exception 'invalid_status' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'issuing', _platform_issuing_state(),
    'counts', coalesce((
      select jsonb_object_agg(c.status, c.n)
        from (select d.status, count(*) as n from platform_documents d
               where p_tenant is null or d.tenant_id = p_tenant
               group by d.status) c), '{}'::jsonb),
    'documents', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', d.id, 'tenant_id', d.tenant_id, 'tenant_name', t.name, 'kind', d.kind, 'letter', d.letter,
               'cbte_tipo', d.cbte_tipo, 'pto_vta', d.pto_vta, 'cbte_nro', d.cbte_nro, 'environment', d.environment,
               'issue_date', d.issue_date, 'service_from', d.service_from, 'service_to', d.service_to,
               'total_cents', d.total_cents, 'status', d.status, 'attempts', d.attempts,
               'last_error_code', d.last_error_code, 'last_error', d.last_error, 'dead_letter_at', d.dead_letter_at,
               'cae', d.cae, 'cae_vto', d.cae_vto, 'approved_at', d.approved_at, 'pdf_path', d.pdf_path,
               'email_status', d.email_status, 'assoc_document_id', d.assoc_document_id, 'reason', d.reason,
               'created_at', d.created_at)
               order by d.created_at desc, d.id)
        from (select * from platform_documents x
               where (p_tenant is null or x.tenant_id = p_tenant)
                 and (p_status is null or x.status = p_status)
               order by x.created_at desc, x.id
               limit v_limit) d
        left join tenants t on t.id = d.tenant_id), '[]'::jsonb),
    'non_fiscal', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', a.id, 'tenant_id', a.tenant_id, 'tenant_name', t.name, 'source', a.source, 'status', a.status,
               'amount_cents', a.amount_cents, 'scheduled_at', a.scheduled_at, 'sent_at', a.sent_at,
               'emails', a.emails, 'last_error', a.last_error)
               order by a.created_at desc, a.id)
        from (select * from platform_auto_documents x
               where p_tenant is null or x.tenant_id = p_tenant
               order by x.created_at desc, x.id
               limit 50) a
        left join tenants t on t.id = a.tenant_id), '[]'::jsonb));
end;
$$;
revoke all on function public.internal_platform_documents(uuid, text, integer) from public, anon;
grant execute on function public.internal_platform_documents(uuid, text, integer) to authenticated;

-- -----------------------------------------------------------------------------
-- C) Checklist del emisor para el semáforo
-- -----------------------------------------------------------------------------
create or replace function public.internal_platform_issuer_checklist()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if platform_staff_billing_role() is null
     or platform_staff_billing_role() not in ('cobranzas', 'admin', 'super_admin') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'issuing', _platform_issuing_state(),
    'environments', jsonb_build_array(_platform_issuer_checklist('homologacion'),
                                      _platform_issuer_checklist('produccion')));
end;
$$;
revoke all on function public.internal_platform_issuer_checklist() from public, anon;
grant execute on function public.internal_platform_issuer_checklist() to authenticated;

-- -----------------------------------------------------------------------------
-- D) Reintentar
-- -----------------------------------------------------------------------------
create or replace function public.internal_platform_doc_retry(p_doc uuid, p_reason text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_reason text;
  v_before platform_documents%rowtype;
  v_after  platform_documents%rowtype;
begin
  perform platform_assert_billing_operator();
  v_reason := platform_assert_reason(p_reason);
  select * into v_before from platform_documents where id = p_doc for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_before.status not in ('rejected', 'requires_action') then
    raise exception 'not_retryable' using errcode = '55000';
  end if;

  update platform_documents
     set status = 'pending',
         attempts = 0,
         next_attempt_at = now(),
         claimed_at = null,
         dead_letter_at = null
   where id = p_doc
  returning * into v_after;

  insert into platform_document_events (document_id, tenant_id, environment, action, outcome, attempt, error_code, error_msg)
  values (v_after.id, v_after.tenant_id, v_after.environment, 'manual_retry', 'queued', v_before.attempts,
          v_before.last_error_code, left(v_reason, 500));
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data, reason)
  values (v_after.tenant_id, auth.uid(), 'platform_document', v_after.id, 'platform_document_retry',
          jsonb_build_object('status', v_before.status, 'attempts', v_before.attempts,
                             'last_error_code', v_before.last_error_code, 'dead_letter', v_before.dead_letter_at is not null),
          jsonb_build_object('status', v_after.status), v_reason);
  return jsonb_build_object('id', v_after.id, 'status', v_after.status);
end;
$$;
revoke all on function public.internal_platform_doc_retry(uuid, text) from public, anon;
grant execute on function public.internal_platform_doc_retry(uuid, text) to authenticated;

-- -----------------------------------------------------------------------------
-- E) Lo que ve el negocio
-- -----------------------------------------------------------------------------
create or replace function public.my_platform_documents()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tid uuid := current_tenant_id();
  v_st  jsonb;
begin
  if v_tid is null or not is_tenant_manager() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  v_st := _platform_issuing_state();
  return jsonb_build_object(
    'issuing', (v_st ->> 'ready')::boolean and v_st ->> 'active_environment' = 'produccion',
    'documents', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', d.id, 'kind', d.kind, 'letter', d.letter, 'pto_vta', d.pto_vta, 'cbte_nro', d.cbte_nro,
               'issue_date', d.issue_date, 'service_from', d.service_from, 'service_to', d.service_to,
               'total_cents', d.total_cents, 'cae', d.cae, 'cae_vto', d.cae_vto, 'pdf_path', d.pdf_path)
               order by d.issue_date desc nulls last, d.cbte_nro desc nulls last, d.id)
        from (select * from platform_documents x
               where x.tenant_id = v_tid and x.status = 'approved' and x.environment = 'produccion'
               order by x.issue_date desc nulls last, x.cbte_nro desc nulls last
               limit 100) d), '[]'::jsonb));
end;
$$;
revoke all on function public.my_platform_documents() from public, anon;
grant execute on function public.my_platform_documents() to authenticated;
