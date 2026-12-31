-- =============================================================================
-- FIS-010 (ADR-283): métricas de 24 h del monitor fiscal.
--
--   arca_monitor_stats(p_store_id, p_pto_vta)
--     Lectura para la pantalla Facturación > Monitor. Cuenta los intentos de
--     autorización de las últimas 24 h (fiscal_document_events con documento,
--     outcome aprobado / rechazado / reintentar / requiere_accion /
--     dead_letter) y da el p95 de duration_ms del intento. Total y por serie
--     (ambiente, PV, tipo). Filtros opcionales por sucursal y PV.
--
-- Alcance:
--   * Negocio activo (current_tenant_id()); dueño o encargado
--     (arca_can_manage()), o staff con internal_scope() — el mismo criterio
--     que la RLS de fiscal_document_events y arca_series_checks.
--   * Por sucursal: sólo comprobantes de sucursales que el usuario ve
--     (user_allowed_store_ids(), como sales_branch_scope) o sin sucursal.
--   * Los eventos del reenvío por email (action email_*) y los de conexión
--     (sin documento) no cuentan.
--
-- Sólo lectura: STABLE, sin escrituras ni audit_logs. Recorre el índice
-- fiscal_document_events_tenant_idx (tenant_id, created_at desc) en la
-- ventana de 24 h y une cada evento con su comprobante por PK.
-- =============================================================================

create or replace function public.arca_monitor_stats(
  p_store_id uuid default null,
  p_pto_vta integer default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_since  timestamptz := now() - interval '24 hours';
  v_out    jsonb;
begin
  if v_tenant is null then
    raise exception 'no_tenant';
  end if;
  if not (coalesce(arca_can_manage(), false) or coalesce(internal_scope(), false)) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_pto_vta is not null and p_pto_vta < 1 then
    raise exception 'arca_monitor_stats: pto_vta inválido' using errcode = '22023';
  end if;

  with ev as (
    select d.environment, d.pto_vta, d.cbte_tipo, e.outcome, e.duration_ms
      from fiscal_document_events e
      join fiscal_documents d on d.id = e.document_id and d.tenant_id = v_tenant
     where e.tenant_id = v_tenant
       and e.created_at >= v_since
       and e.document_id is not null
       and e.action not like 'email\_%'
       and e.outcome in ('aprobado', 'rechazado', 'reintentar', 'requiere_accion', 'dead_letter')
       and (d.store_id is null or d.store_id = any ((select user_allowed_store_ids())::uuid[]))
       and (p_store_id is null or d.store_id = p_store_id)
       and (p_pto_vta is null or d.pto_vta = p_pto_vta)
  ),
  tot as (
    select count(*) filter (where outcome = 'aprobado')                        as approved,
           count(*) filter (where outcome = 'rechazado')                       as rejected,
           count(*) filter (where outcome in ('reintentar', 'requiere_accion')) as retried,
           count(*) filter (where outcome = 'dead_letter')                     as dead_letter,
           count(*)                                                            as attempts,
           round(percentile_cont(0.95) within group (order by duration_ms))::integer              as p95_ms
      from ev
  ),
  ser as (
    select environment, pto_vta, cbte_tipo,
           count(*) filter (where outcome = 'aprobado')  as approved,
           count(*) filter (where outcome = 'rechazado') as rejected,
           count(*)                                      as attempts,
           round(percentile_cont(0.95) within group (order by duration_ms))::integer as p95_ms
      from ev
     where pto_vta is not null and cbte_tipo is not null
     group by environment, pto_vta, cbte_tipo
  )
  select jsonb_build_object(
           'since', v_since,
           'approved', tot.approved,
           'rejected', tot.rejected,
           'retried', tot.retried,
           'dead_letter', tot.dead_letter,
           'attempts', tot.attempts,
           'p95_ms', tot.p95_ms,
           'by_series', coalesce((
             select jsonb_agg(jsonb_build_object(
                      'environment', s.environment, 'pto_vta', s.pto_vta, 'cbte_tipo', s.cbte_tipo,
                      'approved', s.approved, 'rejected', s.rejected, 'attempts', s.attempts,
                      'p95_ms', s.p95_ms)
                    order by s.environment, s.pto_vta, s.cbte_tipo)
               from ser s), '[]'::jsonb))
    into v_out
    from tot;

  return v_out;
end;
$$;

comment on function public.arca_monitor_stats(uuid, integer) is
  'FIS-010 (ADR-283): métricas de 24 h del monitor fiscal (aprobados, rechazados, p95 del intento), total y por serie. Negocio activo, dueño/encargado (arca_can_manage) o internal_scope(); alcance por sucursal con user_allowed_store_ids(). Sólo lectura.';

revoke all on function public.arca_monitor_stats(uuid, integer) from public, anon, authenticated;
grant execute on function public.arca_monitor_stats(uuid, integer) to authenticated;
