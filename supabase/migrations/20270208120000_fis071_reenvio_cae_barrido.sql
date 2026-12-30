-- =============================================================================
-- FIS-071 · Barrido del reenvío del comprobante con CAE (ADR-256)
-- =============================================================================
-- FIS-003 (ADR-244, 20270205140000) encola el reenvío al aprobar y la Edge lo
-- manda en el mismo tick. Quedaban cinco huecos:
--   1. un envío fallido nunca se reintentaba (la idempotencia lo bloqueaba);
--   2. si la Edge moría entre el encolado y el cierre, el email quedaba
--      'pending' para siempre;
--   3. carrera con send_receipt_email: si el CAE llegaba mientras se mandaba el
--      provisorio, el reenvío no salía; si el cajero mandaba el comprobante
--      con CAE mientras el reenvío estaba en la cola, salían los dos;
--   4. un comprobante CAEA (contingencia) no disparaba el reenvío;
--   5. un SMTP colgado se comía hasta 25 s del tick de arca_wsfe.
--
--   A) arca_cae_email_enqueue: la de 20270205140000 + CAEA (emission_type 'CAE'
--      o 'CAEA') y 'emission_type' en lo que devuelve. Líneas marcadas FIS-071.
--   B) _arca_cae_email_missing(p_limit): aprobados de producción (CAE o CAEA)
--      de negocios con email_on_cae cuyo envío provisorio es anterior a
--      approved_at y que no tienen evento 'encolado' (la Edge murió antes de
--      encolar, o send_receipt_email grabó el provisorio después del CAE).
--      Ventana de 3 días.
--   C) arca_cae_email_claim(p_limit, p_lease_seconds): el barrido. Encola lo
--      que faltó (B, misma idempotencia cae:{doc}), cierra como 'failed' los
--      leases vencidos que ya agotaron los intentos y toma con LEASE
--      (status 'pending', next_attempt_at = now() + lease, attempts + 1; FOR
--      UPDATE SKIP LOCKED) los vencidos: 'pending' nuevo o con lease vencido
--      (la Edge murió) y 'failed' con el backoff cumplido. Antes de tomar uno
--      revalida (guarda contra send_receipt_email): si la venta se anuló, el
--      flag se apagó o el cliente ya recibió un comprobante enviado DESPUÉS
--      del CAE, lo cierra como omitido; si hay un send_receipt_email en curso
--      al mismo destinatario (system_emails 'receipt' pending de los últimos
--      2 min que no es un reenvío), lo corre 1 minuto sin gastar intento.
--   D) arca_cae_email_finish(p_email, p_attempt, p_ok, p_error, p_subject):
--      cierra el intento que reservó el claim (si el lease se perdió, no
--      pisa). OK → 'sent'. Falla → 'failed' con backoff 2, 10, 30, 120 min, o
--      definitivo al 5.º intento. Evento email_cae 'enviado' / 'fallido' por
--      intento; audit_logs 'receipt_cae_emailed' / 'receipt_cae_email_failed'
--      (éste sólo el definitivo). Todo en una transacción.
--   E) arca_any_due(): la de 20270205130000 (FIS-009) + despierta el cron si
--      hay un reenvío vencido o un aprobado sin encolar (_arca_cae_email_due).
--      Sin cron nuevo: el job 'arca-wsfe' ya corre cada minuto si es true.
--   F) Índice parcial de los eventos 'encolado' por fecha (el barrido y
--      arca_any_due los recorren cada minuto) y backfill: los 'failed' de
--      FIS-003 de los últimos 3 días quedan para reintentar.
--
-- Constantes en las funciones (c_max = 5, ventana 3 días, lease 120 s); el
-- espejo TS es CAE_EMAIL_MAX_ATTEMPTS / caeEmailBackoffMinutes en
-- supabase/functions/_shared/arca/caeEmail.ts.
--
-- Compatible hacia atrás: la Edge vieja sigue encolando y mandando en el tick
-- (no llama al claim). La Edge nueva sin esta migración registra el error del
-- claim y sigue: el email nunca afecta la factura.
--
-- Rollback:
--   drop function public.arca_cae_email_claim(integer, integer);
--   drop function public.arca_cae_email_finish(uuid, integer, boolean, text, text);
--   recrear arca_any_due desde 20270205130000_fis009_arca_series_checks.sql;
--   drop function public._arca_cae_email_due();
--   drop function public._arca_cae_email_missing(integer);
--   recrear arca_cae_email_enqueue desde 20270205140000_fis003_cae_email_resend.sql;
--   drop index if exists public.fiscal_document_events_cae_email_recent_idx;
-- =============================================================================

-- F) Índice -----------------------------------------------------------------
create index if not exists fiscal_document_events_cae_email_recent_idx
  on public.fiscal_document_events (created_at)
  where action = 'email_cae' and outcome = 'encolado';

-- A) arca_cae_email_enqueue (+ CAEA) -----------------------------------------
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
  -- FIS-071: también un comprobante emitido en contingencia (CAEA; el código va en cae).
  if v_doc.status <> 'aprobado' or v_doc.origin <> 'sale' or v_doc.cae is null
     or coalesce(v_doc.emission_type, 'CAE') not in ('CAE', 'CAEA') then -- FIS-071 era:      or coalesce(v_doc.emission_type, 'CAE') <> 'CAE' then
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
    'emission_type', v_doc.emission_type, -- FIS-071
    'qr_url', v_doc.qr_url
  );
end;
$function$;

revoke all on function public.arca_cae_email_enqueue(uuid) from public, anon, authenticated;
grant execute on function public.arca_cae_email_enqueue(uuid) to service_role;
comment on function public.arca_cae_email_enqueue(uuid) is
  'FIS-003 (ADR-244) + FIS-071 (ADR-256): encola el reenvío del comprobante con CAE o CAEA (idempotencia cae:{doc_id}). Sólo service_role (worker arca_wsfe).';

-- B) Aprobados que no llegaron a encolarse -----------------------------------
create or replace function public._arca_cae_email_missing(p_limit integer default 20)
 returns table (id uuid)
 language sql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select d.id
    from arca_settings s
    join fiscal_documents d on d.tenant_id = s.tenant_id
    join sales sa on sa.id = d.sale_id and sa.tenant_id = d.tenant_id
   where s.email_on_cae
     and d.created_at > now() - interval '10 days'
     and d.approved_at > now() - interval '3 days'
     and d.status = 'aprobado' and d.origin = 'sale' and d.environment = 'produccion'
     and d.cae is not null and coalesce(d.emission_type, 'CAE') in ('CAE', 'CAEA')
     and sa.voided_at is null
     and sa.receipt_emailed_at is not null and sa.receipt_emailed_at < d.approved_at
     and lower(btrim(coalesce(sa.receipt_email_to, ''))) ~ '^[^][:space:]@,;:<>()"''[]+@[^][:space:]@,;:<>()"''[]+\.[^][:space:]@,;:<>()"''[]+$'
     and not exists (select 1 from fiscal_document_events e
                      where e.document_id = d.id and e.action = 'email_cae' and e.outcome = 'encolado')
   order by d.approved_at
   limit least(greatest(coalesce(p_limit, 20), 1), 100);
$function$;

revoke all on function public._arca_cae_email_missing(integer) from public, anon, authenticated;
grant execute on function public._arca_cae_email_missing(integer) to service_role;
comment on function public._arca_cae_email_missing(integer) is
  'FIS-071 (ADR-256): aprobados (CAE o CAEA) de producción con envío provisorio previo y sin reenvío encolado (últimos 3 días). Interna del barrido.';

-- ¿Hay algo para el barrido? (lo usa arca_any_due cada minuto)
create or replace function public._arca_cae_email_due()
 returns boolean
 language sql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select exists (
           select 1
             from fiscal_document_events ev
             join system_emails e
               on e.id = (case when ev.error_msg ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                               then ev.error_msg::uuid end)
            where ev.action = 'email_cae' and ev.outcome = 'encolado'
              and ev.created_at > now() - interval '3 days'
              and e.kind = 'receipt'
              and ((e.status = 'pending' and coalesce(e.next_attempt_at, '-infinity'::timestamptz) <= now())
                or (e.status = 'failed' and e.next_attempt_at <= now())))
      or exists (select 1 from public._arca_cae_email_missing(1));
$function$;

revoke all on function public._arca_cae_email_due() from public, anon, authenticated;
grant execute on function public._arca_cae_email_due() to service_role;
comment on function public._arca_cae_email_due() is
  'FIS-071 (ADR-256): true si hay un reenvío con CAE vencido (pending, lease vencido o backoff cumplido) o un aprobado sin encolar.';

-- C) Barrido con lease ---------------------------------------------------------
create or replace function public.arca_cae_email_claim(p_limit integer default 5, p_lease_seconds integer default 120)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  c_max    constant integer := 5;
  v_lease  interval := make_interval(secs => least(greatest(coalesce(p_lease_seconds, 120), 30), 600));
  v_limit  integer := least(greatest(coalesce(p_limit, 5), 1), 20);
  v_id     uuid;
  r        record;
  v_doc    fiscal_documents%rowtype;
  v_sale   record;
  v_on     boolean;
  v_reason text;
  v_att    integer;
  v_out    jsonb := '[]'::jsonb;
begin
  -- 1) Aprobados que no llegaron a encolarse (misma idempotencia cae:{doc}).
  for v_id in select m.id from _arca_cae_email_missing(20) m loop
    perform arca_cae_email_enqueue(v_id);
  end loop;

  -- 2) Leases vencidos que ya gastaron todos los intentos: fallo definitivo.
  for r in
    select e.id, e.attempts, ev.document_id, ev.tenant_id, ev.environment, ev.error_code
      from fiscal_document_events ev
      join system_emails e
        on e.id = (case when ev.error_msg ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                        then ev.error_msg::uuid end)
     where ev.action = 'email_cae' and ev.outcome = 'encolado'
       and ev.created_at > now() - interval '3 days'
       and e.kind = 'receipt' and e.status = 'pending'
       and e.attempts >= c_max and e.next_attempt_at <= now()
     for update of e skip locked
  loop
    update system_emails
       set status = 'failed', next_attempt_at = null, error_message = 'lease_vencido'
     where id = r.id;
    insert into fiscal_document_events (tenant_id, document_id, environment, action, outcome, attempt, error_code, error_msg)
    values (r.tenant_id, r.document_id, r.environment, 'email_cae', 'fallido', r.attempts, r.error_code, 'lease_vencido');
    select * into v_doc from fiscal_documents where id = r.document_id;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
    values (r.tenant_id, null, 'sale', v_doc.sale_id, 'receipt_cae_email_failed',
            jsonb_build_object('document_id', r.document_id, 'email_id', r.id, 'idempotency_key', r.error_code,
                               'attempt', r.attempts, 'error', 'lease_vencido'),
            v_doc.store_id);
  end loop;

  -- 3) Vencidos: 'pending' nuevo o con lease vencido (la Edge murió) y
  --    'failed' con el backoff cumplido, bajo el tope de intentos.
  for r in
    select e.id, e.attempts, e.recipient, ev.document_id, ev.tenant_id, ev.environment, ev.error_code
      from fiscal_document_events ev
      join system_emails e
        on e.id = (case when ev.error_msg ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                        then ev.error_msg::uuid end)
     where ev.action = 'email_cae' and ev.outcome = 'encolado'
       and ev.created_at > now() - interval '3 days'
       and e.kind = 'receipt' and e.attempts < c_max
       and ((e.status = 'pending' and coalesce(e.next_attempt_at, '-infinity'::timestamptz) <= now())
         or (e.status = 'failed' and e.next_attempt_at <= now()))
     order by coalesce(e.next_attempt_at, e.created_at), e.created_at
     for update of e skip locked
  loop
    exit when jsonb_array_length(v_out) >= v_limit;

    -- Guarda: se revalida al momento de mandar, no al encolar.
    v_reason := null;
    select * into v_doc from fiscal_documents where id = r.document_id;
    if not found or v_doc.status <> 'aprobado' or v_doc.cae is null then
      v_reason := 'no_aprobado';
    elsif v_doc.environment <> 'produccion' then
      v_reason := 'homologacion';
    else
      select s.email_on_cae into v_on from arca_settings s where s.tenant_id = v_doc.tenant_id;
      select sa.id, sa.number, sa.voided_at, sa.receipt_emailed_at into v_sale
        from sales sa where sa.id = v_doc.sale_id and sa.tenant_id = v_doc.tenant_id;
      if not coalesce(v_on, false) then
        v_reason := 'flag_apagado';
      elsif not found then
        v_reason := 'sin_venta';
      elsif v_sale.voided_at is not null then
        v_reason := 'venta_anulada';
      -- Después de encolar, el cajero le mandó el comprobante con CAE.
      elsif v_sale.receipt_emailed_at >= coalesce(v_doc.approved_at, now()) then
        v_reason := 'enviado_con_cae';
      end if;
    end if;
    if v_reason is not null then
      update system_emails
         set status = 'failed', next_attempt_at = null, error_message = 'omitido: ' || v_reason
       where id = r.id;
      insert into fiscal_document_events (tenant_id, document_id, environment, action, outcome, attempt, error_code, error_msg)
      values (r.tenant_id, r.document_id, r.environment, 'email_cae', 'omitido', r.attempts, r.error_code, v_reason);
      continue;
    end if;

    -- send_receipt_email en curso al mismo destinatario: se espera a que grabe
    -- receipt_emailed_at (si salió con CAE, el próximo claim lo omite).
    if exists (select 1 from system_emails x
                where x.tenant_id = r.tenant_id and x.kind = 'receipt' and x.status = 'pending'
                  and x.id <> r.id and lower(btrim(x.recipient)) = r.recipient
                  and x.created_at > now() - interval '2 minutes'
                  and not exists (select 1 from fiscal_document_events y
                                   where y.action = 'email_cae' and y.outcome = 'encolado'
                                     and y.error_msg = x.id::text)) then
      update system_emails set next_attempt_at = now() + interval '1 minute' where id = r.id;
      continue;
    end if;

    update system_emails
       set status = 'pending', attempts = attempts + 1, last_attempt_at = now(),
           next_attempt_at = now() + v_lease
     where id = r.id
    returning attempts into v_att;

    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'email_id', r.id,
      'attempt', v_att,
      'idempotency_key', r.error_code,
      'document_id', v_doc.id,
      'tenant_id', v_doc.tenant_id,
      'store_id', v_doc.store_id,
      'sale_id', v_sale.id,
      'sale_number', v_sale.number,
      'to', r.recipient,
      'cbte_letter', v_doc.cbte_letter,
      'cbte_tipo', v_doc.cbte_tipo,
      'pto_vta', v_doc.pto_vta,
      'cbte_nro', v_doc.cbte_nro,
      'cbte_fch', v_doc.cbte_fch,
      'imp_total', v_doc.imp_total,
      'cae', v_doc.cae,
      'cae_vto', v_doc.cae_vto,
      'emission_type', v_doc.emission_type,
      'qr_url', v_doc.qr_url
    ));
  end loop;
  return v_out;
end;
$function$;

revoke all on function public.arca_cae_email_claim(integer, integer) from public, anon, authenticated;
grant execute on function public.arca_cae_email_claim(integer, integer) to service_role;
comment on function public.arca_cae_email_claim(integer, integer) is
  'FIS-071 (ADR-256): barrido del reenvío con CAE: encola lo que faltó, toma con lease (reintentos con backoff, tope 5) y revalida contra send_receipt_email. Sólo service_role (cron de arca_wsfe).';

-- D) Cierre de un intento --------------------------------------------------------
create or replace function public.arca_cae_email_finish(p_email uuid, p_attempt integer, p_ok boolean,
                                                        p_error text default null, p_subject text default null)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  c_max   constant integer := 5;
  v_ev    fiscal_document_events%rowtype;
  v_e     system_emails%rowtype;
  v_doc   fiscal_documents%rowtype;
  v_final boolean := false;
  v_next  timestamptz;
  v_err   text := left(coalesce(nullif(btrim(p_error), ''), 'error'), 500);
begin
  if p_email is null or p_ok is null then
    raise exception 'invalid_argument' using errcode = '22023';
  end if;
  select * into v_ev from fiscal_document_events
   where action = 'email_cae' and outcome = 'encolado' and error_msg = p_email::text
   limit 1;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_es_reenvio');
  end if;
  select * into v_e from system_emails where id = p_email for update;
  -- Sólo el intento que reservó el claim; si el lease venció y otro lo tomó, no pisa.
  if not found or v_e.status <> 'pending' or v_e.attempts <> coalesce(p_attempt, -1) then
    return jsonb_build_object('ok', false, 'reason', 'lease_perdido');
  end if;
  select * into v_doc from fiscal_documents where id = v_ev.document_id;

  if p_ok then
    update system_emails
       set status = 'sent', sent_at = now(), error_message = null, next_attempt_at = null, last_attempt_at = now(),
           subject = coalesce(left(nullif(btrim(p_subject), ''), 200), subject)
     where id = p_email;
  else
    v_final := v_e.attempts >= c_max;
    v_next := case when v_final then null
                   else now() + make_interval(mins => (array[2, 10, 30, 120])[least(greatest(v_e.attempts, 1), 4)]) end;
    update system_emails
       set status = 'failed', error_message = v_err, next_attempt_at = v_next, last_attempt_at = now()
     where id = p_email;
  end if;

  insert into fiscal_document_events (tenant_id, document_id, environment, action, outcome, attempt, error_code, error_msg)
  values (v_ev.tenant_id, v_ev.document_id, coalesce(v_doc.environment, v_ev.environment), 'email_cae',
          case when p_ok then 'enviado' else 'fallido' end, v_e.attempts, v_ev.error_code,
          case when p_ok then p_email::text else v_err end);
  if p_ok or v_final then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data, store_id)
    values (v_ev.tenant_id, null, 'sale', v_doc.sale_id,
            case when p_ok then 'receipt_cae_emailed' else 'receipt_cae_email_failed' end,
            jsonb_build_object('document_id', v_ev.document_id, 'email_id', p_email,
                               'idempotency_key', v_ev.error_code, 'attempt', v_e.attempts)
              || case when p_ok then '{}'::jsonb else jsonb_build_object('error', v_err) end,
            v_doc.store_id);
  end if;
  return jsonb_build_object('ok', true,
                            'status', case when p_ok then 'sent' else 'failed' end,
                            'final', p_ok or v_final,
                            'next_attempt_at', v_next);
end;
$function$;

revoke all on function public.arca_cae_email_finish(uuid, integer, boolean, text, text) from public, anon, authenticated;
grant execute on function public.arca_cae_email_finish(uuid, integer, boolean, text, text) to service_role;
comment on function public.arca_cae_email_finish(uuid, integer, boolean, text, text) is
  'FIS-071 (ADR-256): cierra un intento del reenvío con CAE (sent, o failed con backoff 2/10/30/120 min y definitivo al 5.º). Sólo service_role.';

-- E) arca_any_due(): + reenvío con CAE vencido ----------------------------------
-- Cuerpo anterior: 20270205130000_fis009_arca_series_checks.sql.
create or replace function public.arca_any_due()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (select 1 from arca_settings s where s.enabled and _arca_tenant_due(s.tenant_id))
      or (extract(minute from now())::integer % 30 = 7
          and exists (select 1 from arca_series_to_check(1))) -- FIS-071 era:           and exists (select 1 from arca_series_to_check(1)));
      or public._arca_cae_email_due(); -- FIS-071
$$;
revoke all on function public.arca_any_due() from public, anon, authenticated;
grant execute on function public.arca_any_due() to service_role, postgres;

-- F) Backfill: los 'failed' de FIS-003 (sin backoff) vuelven a intentarse.
update public.system_emails e
   set next_attempt_at = now()
  from public.fiscal_document_events ev
 where ev.action = 'email_cae' and ev.outcome = 'encolado'
   and ev.created_at > now() - interval '3 days'
   and e.id = (case when ev.error_msg ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    then ev.error_msg::uuid end)
   and e.kind = 'receipt' and e.status = 'failed' and e.next_attempt_at is null and e.attempts < 5;
