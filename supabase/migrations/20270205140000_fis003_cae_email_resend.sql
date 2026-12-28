-- =============================================================================
-- FIS-003 · Reenvío automático del comprobante con CAE por email (ADR-244)
-- =============================================================================
-- Un cliente que recibió por email el comprobante de la venta ANTES de que
-- ARCA lo autorizara (ticket provisorio, sin CAE) recibe un segundo email
-- cuando el CAE llega: tipo y número de la factura, fecha, total, CAE, su
-- vencimiento y el enlace de verificación de ARCA (qr_url). El PDF se arma en
-- el navegador (send_receipt_email lo recibe en base64), así que el reenvío
-- automático no lo adjunta: va con los datos de la factura en el cuerpo
-- (adjuntar el PDF queda de seguimiento, ADR-244).
--
--   A) arca_settings.email_on_cae boolean not null default false. FLAG
--      OPERATIVO del dueño (sin feature de plan): apagado por defecto.
--   B) arca_settings_save: la definición de producción (md5
--      88eb5854e06bef0c8504baab89d988dc, igual a la de
--      20261101100100_arca_facturacion.sql) + la clave 'email_on_cae' y su
--      valor en la auditoría. Mismos grants, search_path y SECURITY DEFINER.
--   C) arca_cae_email_enqueue(p_doc): lo llama el worker (arca_wsfe, con
--      service_role) después de que arca_apply_result aprueba el documento.
--      Encola el email (system_emails kind 'receipt', status 'pending') sólo si:
--        · el documento es una factura de venta aprobada con CAE (no CAEA) de
--          PRODUCCIÓN (un CAE de homologación no es una factura real);
--        · el negocio prendió email_on_cae;
--        · la venta no está anulada y tiene receipt_email_to válido (una sola
--          dirección) y receipt_emailed_at ANTERIOR a approved_at (el
--          comprobante que le llegó era provisorio).
--      Idempotencia 'cae:{doc_id}': un evento fiscal_document_events
--      (action 'email_cae', outcome 'encolado', error_code 'cae:{doc}',
--      error_msg = id del email) con índice único parcial por documento +
--      advisory lock de transacción. Aprobar (o recuperar) el mismo documento
--      otra vez no encola otro. Devuelve los datos para armar el email, o
--      { queued:false, reason }. Sólo service_role.
--      El envío (proveedor del negocio, complemento NinjaSoft con su cupo vía
--      sendTenantEmail) y el cierre (system_emails sent/failed + evento
--      'enviado'/'fallido' + audit_logs 'receipt_cae_emailed') los hace la Edge.
--
-- Compatible hacia atrás: columna con default; arca_settings_save acepta las
-- mismas claves de antes; la RPC nueva sólo la llama la Edge nueva (la Edge
-- vieja no la conoce, y la nueva sin la migración registra el error y sigue:
-- el email nunca afecta la factura).
--
-- Rollback:
--   drop function public.arca_cae_email_enqueue(uuid);
--   drop index if exists public.fiscal_document_events_cae_email_uq;
--   recrear arca_settings_save desde 20261101100100_arca_facturacion.sql;
--   alter table public.arca_settings drop column email_on_cae;
-- =============================================================================

-- A) Flag operativo ------------------------------------------------------------
alter table public.arca_settings
  add column if not exists email_on_cae boolean not null default false;

comment on column public.arca_settings.email_on_cae is
  'FIS-003 (ADR-244): reenviar por email el comprobante con CAE a quien recibió el provisorio. Flag operativo, apagado por defecto.';

-- B) arca_settings_save (+ email_on_cae) -------------------------------------
create or replace function public.arca_settings_save(p jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_tenant uuid := arca_assert(true);
  v_before arca_settings%rowtype;
  v_row    arca_settings%rowtype;
  v_tax    jsonb;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'invalid_settings';
  end if;
  insert into arca_settings (tenant_id) values (v_tenant) on conflict (tenant_id) do nothing;
  select * into v_before from arca_settings where tenant_id = v_tenant for update;
  v_row := v_before;
  if p ? 'enabled' then v_row.enabled := coalesce((p ->> 'enabled')::boolean, false); end if;
  if p ? 'auth_mode' then
    if p ->> 'auth_mode' not in ('delegado', 'propio') then raise exception 'invalid_auth_mode'; end if;
    -- Cambiar de camino en producción no se hace en caliente.
    if p ->> 'auth_mode' <> v_before.auth_mode and v_before.environment = 'produccion' then
      raise exception 'auth_mode_locked_in_production';
    end if;
    if p ->> 'auth_mode' = 'delegado' and not arca_platform_ready(v_before.environment) then
      raise exception 'platform_not_configured';
    end if;
    v_row.auth_mode := p ->> 'auth_mode';
  end if;
  if p ? 'max_attempts' then v_row.max_attempts := (p ->> 'max_attempts')::integer; end if;
  if p ? 'homo_min_approved' then v_row.homo_min_approved := (p ->> 'homo_min_approved')::integer; end if;
  if p ? 'caea_enabled' then v_row.caea_enabled := coalesce((p ->> 'caea_enabled')::boolean, false); end if;
  if p ? 'caea_pto_vta' then v_row.caea_pto_vta := nullif(p ->> 'caea_pto_vta', '')::integer; end if;
  if p ? 'caea_timeout_seconds' then v_row.caea_timeout_seconds := (p ->> 'caea_timeout_seconds')::integer; end if;
  -- FIS-003: reenvío del comprobante con CAE (flag operativo).
  if p ? 'email_on_cae' then v_row.email_on_cae := coalesce((p ->> 'email_on_cae')::boolean, false); end if;
  if v_row.caea_enabled then
    if v_row.caea_pto_vta is null then
      raise exception 'caea_pto_vta_missing';
    end if;
    -- ARCA exige un punto de venta exclusivo para CAEA.
    if exists (select 1 from stores s where s.tenant_id = v_tenant and s.deleted_at is null
                  and s.afip_pos_number = v_row.caea_pto_vta)
       or exists (select 1 from cash_registers r join stores s on s.id = r.store_id
                   where s.tenant_id = v_tenant and r.deleted_at is null and r.afip_pos_number = v_row.caea_pto_vta) then
      raise exception 'caea_pto_vta_in_use';
    end if;
    if not v_before.caea_enabled or v_before.caea_pto_vta is distinct from v_row.caea_pto_vta then
      v_row.caea_next_check_at := now();
    end if;
  end if;
  if v_row.enabled then
    v_tax := _tax_settings_eff(v_tenant);
    if (v_tax ->> 'cuit') is null or (v_tax ->> 'iva_condition') is null then
      raise exception 'fiscal_data_missing';
    end if;
    if v_row.auth_mode = 'propio' and not exists (
         select 1 from arca_certificates c
          where c.tenant_id = v_tenant and c.environment = v_row.environment
            and c.status = 'active' and c.deleted_at is null) then
      raise exception 'certificate_missing';
    end if;
    if v_row.auth_mode = 'delegado' and not arca_platform_ready(v_row.environment) then
      raise exception 'platform_not_configured';
    end if;
    -- Al prender: desde ahora (nunca una avalancha de ventas viejas).
    if not v_before.enabled then
      v_row.start_at := now();
    end if;
  end if;
  update arca_settings set
    enabled = v_row.enabled, auth_mode = v_row.auth_mode, start_at = v_row.start_at, max_attempts = v_row.max_attempts,
    homo_min_approved = v_row.homo_min_approved, caea_enabled = v_row.caea_enabled,
    caea_pto_vta = v_row.caea_pto_vta, caea_timeout_seconds = v_row.caea_timeout_seconds,
    caea_next_check_at = v_row.caea_next_check_at, email_on_cae = v_row.email_on_cae, updated_by = auth.uid()
  where tenant_id = v_tenant
  returning * into v_row;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'arca_settings', null, 'arca_settings_updated',
          jsonb_build_object('enabled', v_before.enabled, 'auth_mode', v_before.auth_mode,
                             'max_attempts', v_before.max_attempts, 'homo_min_approved', v_before.homo_min_approved,
                             'email_on_cae', v_before.email_on_cae),
          jsonb_build_object('enabled', v_row.enabled, 'auth_mode', v_row.auth_mode, 'max_attempts', v_row.max_attempts,
                             'homo_min_approved', v_row.homo_min_approved, 'caea_enabled', v_row.caea_enabled,
                             'caea_pto_vta', v_row.caea_pto_vta, 'caea_timeout_seconds', v_row.caea_timeout_seconds,
                             'email_on_cae', v_row.email_on_cae));
  return to_jsonb(v_row);
end;
$function$;

-- C) Cola del reenvío con CAE ------------------------------------------------
-- Una sola fila 'encolado' por documento: la idempotencia no depende sólo del lock.
create unique index if not exists fiscal_document_events_cae_email_uq
  on public.fiscal_document_events (document_id)
  where action = 'email_cae' and outcome = 'encolado';

create or replace function public.arca_cae_email_enqueue(p_doc uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_doc   fiscal_documents%rowtype;
  v_on    boolean;
  v_sale  record;
  v_to    text;
  v_key   text;
  v_email uuid;
  v_ev    uuid;
begin
  if p_doc is null then
    raise exception 'invalid_document' using errcode = '22023';
  end if;
  select * into v_doc from fiscal_documents where id = p_doc;
  if not found then
    return jsonb_build_object('queued', false, 'reason', 'no_encontrado');
  end if;
  if v_doc.status <> 'aprobado' or v_doc.origin <> 'sale' or v_doc.cae is null
     or coalesce(v_doc.emission_type, 'CAE') <> 'CAE' then
    return jsonb_build_object('queued', false, 'reason', 'no_aprobado');
  end if;
  -- Un CAE de homologación no es una factura real: nunca se le manda al cliente.
  if v_doc.environment <> 'produccion' then
    return jsonb_build_object('queued', false, 'reason', 'homologacion');
  end if;
  select s.email_on_cae into v_on from arca_settings s where s.tenant_id = v_doc.tenant_id;
  if not coalesce(v_on, false) then
    return jsonb_build_object('queued', false, 'reason', 'flag_apagado');
  end if;
  select sa.id, sa.number, sa.receipt_email_to, sa.receipt_emailed_at, sa.voided_at
    into v_sale
    from sales sa
   where sa.id = v_doc.sale_id and sa.tenant_id = v_doc.tenant_id;
  if not found then
    return jsonb_build_object('queued', false, 'reason', 'sin_venta');
  end if;
  -- Una venta anulada no recibe "tu factura ya tiene CAE".
  if v_sale.voided_at is not null then
    return jsonb_build_object('queued', false, 'reason', 'venta_anulada');
  end if;
  v_to := lower(btrim(coalesce(v_sale.receipt_email_to, '')));
  if v_sale.receipt_emailed_at is null or v_to !~ '^[^][:space:]@,;:<>()"''[]+@[^][:space:]@,;:<>()"''[]+\.[^][:space:]@,;:<>()"''[]+$' then
    return jsonb_build_object('queued', false, 'reason', 'sin_envio_previo');
  end if;
  -- El comprobante que recibió ya tenía el CAE: no hace falta reenviarlo.
  if v_sale.receipt_emailed_at >= coalesce(v_doc.approved_at, now()) then
    return jsonb_build_object('queued', false, 'reason', 'enviado_con_cae');
  end if;

  v_key := 'cae:' || v_doc.id::text;
  perform pg_advisory_xact_lock(hashtext('fis003|' || v_key));
  if exists (select 1 from fiscal_document_events e
              where e.document_id = v_doc.id and e.action = 'email_cae' and e.outcome = 'encolado') then
    return jsonb_build_object('queued', false, 'reason', 'duplicado');
  end if;

  -- Primero el evento (índice único parcial): si otra transacción ya lo dejó,
  -- no se crea ningún email.
  insert into fiscal_document_events (tenant_id, document_id, environment, action, outcome, attempt, error_code)
  values (v_doc.tenant_id, v_doc.id, v_doc.environment, 'email_cae', 'encolado', v_doc.attempts, v_key)
  on conflict (document_id) where action = 'email_cae' and outcome = 'encolado' do nothing
  returning id into v_ev;
  if v_ev is null then
    return jsonb_build_object('queued', false, 'reason', 'duplicado');
  end if;

  insert into system_emails (tenant_id, recipient, subject, kind, status)
  values (v_doc.tenant_id, v_to,
          left('Factura con CAE · venta #' || coalesce(v_sale.number::text, ''), 200),
          'receipt', 'pending')
  returning id into v_email;
  update fiscal_document_events set error_msg = v_email::text where id = v_ev;

  return jsonb_build_object(
    'queued', true,
    'email_id', v_email,
    'idempotency_key', v_key,
    'document_id', v_doc.id,
    'tenant_id', v_doc.tenant_id,
    'store_id', v_doc.store_id,
    'sale_id', v_sale.id,
    'sale_number', v_sale.number,
    'to', v_to,
    'cbte_letter', v_doc.cbte_letter,
    'cbte_tipo', v_doc.cbte_tipo,
    'pto_vta', v_doc.pto_vta,
    'cbte_nro', v_doc.cbte_nro,
    'cbte_fch', v_doc.cbte_fch,
    'imp_total', v_doc.imp_total,
    'cae', v_doc.cae,
    'cae_vto', v_doc.cae_vto,
    'qr_url', v_doc.qr_url
  );
end;
$function$;

revoke all on function public.arca_cae_email_enqueue(uuid) from public, anon, authenticated;
grant execute on function public.arca_cae_email_enqueue(uuid) to service_role;
comment on function public.arca_cae_email_enqueue(uuid) is
  'FIS-003 (ADR-244): encola el reenvío del comprobante con CAE (idempotencia cae:{doc_id}). Sólo service_role (worker arca_wsfe).';
