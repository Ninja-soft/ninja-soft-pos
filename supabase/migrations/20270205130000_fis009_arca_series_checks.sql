-- =============================================================================
-- FIS-009 (ADR-243): conciliación periódica de la numeración por serie con
-- ARCA (FECompUltimoAutorizado).
--
-- Hasta ahora la numeración se concilia sólo al emitir (worker.ts, paso 4). Si
-- alguien emite por fuera con el mismo punto de venta (otro sistema, la web de
-- ARCA) y la serie está quieta, nadie se entera hasta la próxima venta. Esta
-- migración suma un chequeo periódico que SÓLO INFORMA: nunca corrige números
-- (la próxima emisión ya toma el último de ARCA).
--
--   arca_series_checks            estado vigente por serie (negocio, ambiente,
--                                 PV, tipo): último local, último de ARCA,
--                                 status ok | drift_ahead | drift_behind | error.
--   arca_series_to_check(limit)   series con emisión CAE en los últimos 60 días
--                                 (o con un desfasaje abierto) sin chequear hace
--                                 6 h (1 h si dio error), sin comprobantes con
--                                 número en vuelo. service_role.
--   arca_series_check_record(…)   graba el resultado; clasifica con el último
--                                 local recalculado en la misma transacción.
--                                 Al pasar a desfasaje en producción: aviso al
--                                 dueño (drift_ahead), audit_logs
--                                 arca_series_drift e incidente ops_incidents
--                                 (source arca, OPS-35 · ADR-229). Al volver a
--                                 ok, el incidente se resuelve. service_role.
--   arca_any_due()                además despierta el cron en los minutos 7 y
--                                 37 si hay alguna serie para chequear.
--
-- Sin cron nuevo: el job 'arca-wsfe' (cada minuto, sólo si arca_any_due())
-- ya existe y no se reprograma; la Edge arca_wsfe, en modo cron, chequea las
-- series en la ventana de los minutos 7-8 y 37-38 (ver ADR-243).
--
-- Costo: la enumeración de series es un skip-scan sobre el índice parcial
-- fiscal_documents_number_uq (status = 'aprobado'): una bajada de índice por
-- serie, no un barrido de los comprobantes. Corre 2 veces por hora (wake-up)
-- más las ventanas de la Edge. Una llamada a ARCA por serie cada 6 h.
--
-- Homologación con delegación (auth_mode 'delegado') se excluye: usa la CUIT de
-- la plataforma, compartida entre negocios, y el "desfasaje" sería ruido. En
-- homologación se graba el estado, pero no se avisa ni se abre incidente.
-- Se excluye también el PV de CAEA (su numeración la lleva arca_caea_series).
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Tabla
-- ---------------------------------------------------------------------------
create table if not exists public.arca_series_checks (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references public.tenants(id) on delete cascade,
  environment  text not null check (environment in ('homologacion', 'produccion')),
  pto_vta      integer not null check (pto_vta > 0),
  cbte_tipo    integer not null check (cbte_tipo > 0),
  local_last   bigint,
  arca_last    bigint,
  status       text not null check (status in ('ok', 'drift_ahead', 'drift_behind', 'error')),
  message      text check (message is null or char_length(message) <= 300),
  drift_since  timestamptz,
  checked_at   timestamptz not null default now(),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (tenant_id, environment, pto_vta, cbte_tipo)
);

comment on table public.arca_series_checks is
  'FIS-009 (ADR-243): último chequeo de numeración por serie contra FECompUltimoAutorizado. Sólo informa. Lectura dueño/encargado (arca_can_manage) o staff con internal_scope(); escritura sólo service_role (arca_series_check_record).';

alter table public.arca_series_checks enable row level security;

drop policy if exists arca_series_checks_select on public.arca_series_checks;
create policy arca_series_checks_select on public.arca_series_checks
  for select to authenticated
  using ((tenant_id = (select public.current_tenant_id()) and (select public.arca_can_manage()))
         or (select public.internal_scope()));

revoke all on table public.arca_series_checks from public, anon, authenticated;
grant select on table public.arca_series_checks to authenticated;
grant all on table public.arca_series_checks to service_role;

-- ---------------------------------------------------------------------------
-- Series para chequear
-- ---------------------------------------------------------------------------
create or replace function public.arca_series_to_check(p_limit integer default 20)
returns table (
  tenant_id   uuid,
  environment text,
  pto_vta     integer,
  cbte_tipo   integer,
  local_last  bigint,
  auth_mode   text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  -- Skip-scan: la serie siguiente a la anterior por el índice parcial
  -- fiscal_documents_number_uq (tenant_id, environment, pto_vta, cbte_tipo, cbte_nro).
  with recursive s as (
    (select f.tenant_id, f.environment, f.pto_vta, f.cbte_tipo
       from fiscal_documents f
      where f.status = 'aprobado' and f.pto_vta is not null and f.cbte_tipo is not null
      order by f.tenant_id, f.environment, f.pto_vta, f.cbte_tipo
      limit 1)
    union all
    select n.tenant_id, n.environment, n.pto_vta, n.cbte_tipo
      from s
      cross join lateral (
        select f.tenant_id, f.environment, f.pto_vta, f.cbte_tipo
          from fiscal_documents f
         where f.status = 'aprobado' and f.pto_vta is not null and f.cbte_tipo is not null
           and (f.tenant_id, f.environment, f.pto_vta, f.cbte_tipo) > (s.tenant_id, s.environment, s.pto_vta, s.cbte_tipo)
         order by f.tenant_id, f.environment, f.pto_vta, f.cbte_tipo
         limit 1
      ) n
  )
  select s.tenant_id, s.environment, s.pto_vta, s.cbte_tipo, top.cbte_nro, a.auth_mode
    from s
    join arca_settings a on a.tenant_id = s.tenant_id and a.enabled
    cross join lateral (
      select f.cbte_nro, coalesce(f.approved_at, f.created_at) as at, f.emission_type
        from fiscal_documents f
       where f.status = 'aprobado'
         and f.tenant_id = s.tenant_id and f.environment = s.environment
         and f.pto_vta = s.pto_vta and f.cbte_tipo = s.cbte_tipo
       order by f.cbte_nro desc
       limit 1
    ) top
    left join arca_series_checks c
      on c.tenant_id = s.tenant_id and c.environment = s.environment
     and c.pto_vta = s.pto_vta and c.cbte_tipo = s.cbte_tipo
   where s.pto_vta is not null and s.cbte_tipo is not null and top.cbte_nro is not null
     -- Un desfasaje abierto se sigue chequeando aunque la serie quede quieta,
     -- hasta que vuelva a ok (si no, su incidente quedaría abierto para siempre).
     and (top.at > now() - interval '60 days' or c.status in ('drift_ahead', 'drift_behind'))
     and top.emission_type = 'CAE'
     and s.pto_vta is distinct from a.caea_pto_vta
     and not (s.environment = 'homologacion' and a.auth_mode = 'delegado')
     and (c.checked_at is null
          or c.checked_at < now() - case when c.status = 'error' then interval '1 hour' else interval '6 hours' end)
     and not exists (
       select 1 from fiscal_documents q
        where q.status in ('pendiente', 'enviando')
          and q.tenant_id = s.tenant_id and q.environment = s.environment
          and q.pto_vta = s.pto_vta and q.cbte_tipo = s.cbte_tipo
          and q.cbte_nro is not null)
     and tenant_has_feature_for(s.tenant_id, 'facturacion_afip')
   order by c.checked_at nulls first, s.tenant_id
   limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

comment on function public.arca_series_to_check(integer) is
  'FIS-009 (ADR-243): series con emisión CAE en 60 días, sin chequear hace 6 h (1 h tras error) y sin números en vuelo. Sólo service_role.';

revoke all on function public.arca_series_to_check(integer) from public, anon, authenticated;
grant execute on function public.arca_series_to_check(integer) to service_role;

-- ---------------------------------------------------------------------------
-- Grabar el resultado
-- ---------------------------------------------------------------------------
-- p_arca_last null + p_error = el chequeo falló (status 'error').
-- Devuelve el status grabado, o 'busy' si la serie tiene un número en vuelo o
-- un comprobante aprobado en los últimos 2 minutos (carrera con el worker): no
-- graba y la serie vuelve a salir en la próxima ventana.
create or replace function public.arca_series_check_record(
  p_tenant uuid,
  p_env text,
  p_pto_vta integer,
  p_cbte_tipo integer,
  p_arca_last bigint,
  p_error text default null
)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_local bigint;
  v_status text;
  v_prev arca_series_checks%rowtype;
  v_id uuid;
  v_key text;
  v_drift boolean;
  v_was_drift boolean;
begin
  if p_tenant is null or p_env is null or p_env not in ('homologacion', 'produccion')
     or p_pto_vta is null or p_pto_vta < 1 or p_cbte_tipo is null or p_cbte_tipo < 1 then
    raise exception 'arca_series_check_record: parámetros inválidos' using errcode = '22023';
  end if;
  if p_arca_last is not null and p_arca_last < 0 then
    raise exception 'arca_series_check_record: arca_last inválido' using errcode = '22023';
  end if;

  if exists (
       select 1 from fiscal_documents q
        where q.tenant_id = p_tenant and q.environment = p_env
          and q.pto_vta = p_pto_vta and q.cbte_tipo = p_cbte_tipo
          and ((q.status in ('pendiente', 'enviando') and q.cbte_nro is not null)
               or (q.status = 'aprobado' and q.approved_at > now() - interval '2 minutes'))) then
    return 'busy';
  end if;

  select max(f.cbte_nro) into v_local
    from fiscal_documents f
   where f.status = 'aprobado' and f.tenant_id = p_tenant and f.environment = p_env
     and f.pto_vta = p_pto_vta and f.cbte_tipo = p_cbte_tipo;
  v_local := coalesce(v_local, 0);

  v_status := case
    when p_arca_last is null then 'error'
    when p_arca_last > v_local then 'drift_ahead'
    when p_arca_last < v_local then 'drift_behind'
    else 'ok'
  end;

  insert into arca_series_checks (tenant_id, environment, pto_vta, cbte_tipo, status)
  values (p_tenant, p_env, p_pto_vta, p_cbte_tipo, 'ok')
  on conflict (tenant_id, environment, pto_vta, cbte_tipo) do nothing;

  select * into v_prev from arca_series_checks
   where tenant_id = p_tenant and environment = p_env and pto_vta = p_pto_vta and cbte_tipo = p_cbte_tipo
   for update;

  v_drift := v_status in ('drift_ahead', 'drift_behind');
  -- Una fila recién creada no cuenta como "ya estaba en desfasaje".
  v_was_drift := v_prev.status in ('drift_ahead', 'drift_behind') and v_prev.arca_last is not null;

  update arca_series_checks
     set local_last = v_local,
         -- Un error conserva el último valor conocido de ARCA.
         arca_last = coalesce(p_arca_last, arca_last),
         -- Un error no borra un desfasaje ya detectado (sigue sin explicarse).
         status = case when v_status = 'error' and v_was_drift then v_prev.status else v_status end,
         message = case when v_status = 'error' then left(coalesce(nullif(btrim(p_error), ''), 'Sin respuesta de ARCA'), 300) else null end,
         drift_since = case when v_drift then coalesce(case when v_prev.status = v_status then drift_since end, now())
                            when v_status = 'error' then drift_since
                            else null end,
         checked_at = now(),
         updated_at = now()
   where id = v_prev.id
   returning id into v_id;

  if v_status = 'error' then
    return 'error';
  end if;

  v_key := 'series_drift:' || p_tenant::text || ':' || p_env || ':' || p_pto_vta || ':' || p_cbte_tipo;

  if v_drift and (v_prev.status is distinct from v_status or v_prev.arca_last is null) then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
    values (p_tenant, null, 'arca_series_checks', v_id, 'arca_series_drift',
            jsonb_build_object('status', v_prev.status, 'arca_last', v_prev.arca_last, 'local_last', v_prev.local_last),
            jsonb_build_object('environment', p_env, 'pto_vta', p_pto_vta, 'cbte_tipo', p_cbte_tipo,
                               'status', v_status, 'local_last', v_local, 'arca_last', p_arca_last));

    if p_env = 'produccion' then
      if v_status = 'drift_ahead' then
        insert into notifications (target_tenant_id, target_role, type, severity, title, body,
                                   action_label, action_url, requires_ack, expires_at)
        values (p_tenant, 'owner', 'afip', 'warning',
                'ARCA tiene facturas que NinjaSoft no emitió',
                'En el punto de venta ' || p_pto_vta || ' (comprobante tipo ' || p_cbte_tipo || ') ARCA tiene autorizado hasta el N° '
                  || p_arca_last || ' y NinjaSoft hasta el N° ' || v_local
                  || '. Puede que se esté facturando con el mismo punto de venta desde otro sistema o desde la web de ARCA. '
                  || 'NinjaSoft no corrige nada: la próxima factura sigue la numeración de ARCA.',
                'Ver facturación', '/configuracion?seccion=facturacion', false, now() + interval '7 days');
      end if;
      perform ops_incident_upsert('arca', v_key, 'high',
        v_status || ': PV ' || p_pto_vta || ' tipo ' || p_cbte_tipo || ' local ' || v_local || ' ARCA ' || p_arca_last,
        p_tenant, 1, now());
    end if;
  elsif not v_drift and v_was_drift then
    update ops_incidents
       set resolved_at = now()
     where source = 'arca' and key = v_key and resolved_at is null and deleted_at is null;
  end if;

  return v_status;
end;
$$;

comment on function public.arca_series_check_record(uuid, text, integer, integer, bigint, text) is
  'FIS-009 (ADR-243): graba el chequeo de numeración de una serie; avisa al dueño, audita y abre incidente al pasar a desfasaje en producción. Nunca toca la numeración. Sólo service_role.';

revoke all on function public.arca_series_check_record(uuid, text, integer, integer, bigint, text) from public, anon, authenticated;
grant execute on function public.arca_series_check_record(uuid, text, integer, integer, bigint, text) to service_role;

-- ---------------------------------------------------------------------------
-- arca_any_due(): despierta también para el chequeo de series (minutos 7 y 37).
-- Cuerpo anterior (20261101100100, md5 en prod 5e64fefe2cddcfcb0ae2c661b85e3ba8):
--   select exists (select 1 from arca_settings s where s.enabled and _arca_tenant_due(s.tenant_id));
-- ---------------------------------------------------------------------------
create or replace function public.arca_any_due()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (select 1 from arca_settings s where s.enabled and _arca_tenant_due(s.tenant_id))
      or (extract(minute from now())::integer % 30 = 7
          and exists (select 1 from arca_series_to_check(1)));
$$;
revoke all on function public.arca_any_due() from public, anon, authenticated;
grant execute on function public.arca_any_due() to service_role, postgres;
