-- =============================================================================
-- SEC-41 · Botón "Verificar cadena" en la ficha del negocio (panel interno)
-- =============================================================================
-- audit_chain_verify (ADR-083) y audit_chain_verify_anchor (SEC-40, ADR-207)
-- existen pero ninguna deja rastro: el staff podía mirar la cadena de un
-- negocio sin que quedara en audit_logs. Esta migración suma una RPC para el
-- panel interno que:
--
--   1. Verifica la cadena del negocio (audit_chain_verify, sin cambios).
--   2. Agrega a cada problema la fila afectada (id, seq, fecha, acción).
--   3. Busca el ancla más reciente (audit_anchors), la verifica con
--      audit_chain_verify_anchor y devuelve la cabeza anclada del negocio y
--      si coincide (los problemas del ancla que son de este negocio o del
--      digest, que afecta a todos).
--   4. Registra la verificación en audit_logs (`audit_chain_verified`) antes
--      de responder (principio 3).
--
-- No redefine funciones existentes (no hay copia de cuerpos): es un envoltorio
-- SECURITY DEFINER con el mismo guard (staff en internal_scope(); todos los
-- niveles internos leen auditoría cross-tenant, docs/06 §3) y service_role.
-- Aditiva.
-- =============================================================================

create or replace function public.internal_audit_chain_verify(
  p_tenant uuid,
  p_from_seq bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c_zero constant uuid := '00000000-0000-0000-0000-000000000000';
  v_key uuid := coalesce(p_tenant, c_zero);
  v_chain jsonb;
  v_issues jsonb;
  v_anchor audit_anchors%rowtype;
  v_anchor_res jsonb;
  v_anchor_issues jsonb := '[]'::jsonb;
  v_head jsonb;
  v_anchor_out jsonb := null;
  v_anchor_ok boolean := true;
  v_ok boolean;
begin
  if not (coalesce(auth.jwt() ->> 'role', '') = 'service_role' or internal_scope()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_tenant is not null and not exists (select 1 from tenants t where t.id = p_tenant) then
    raise exception 'tenant_not_found' using errcode = 'P0002';
  end if;

  -- 1) Cadena.
  v_chain := audit_chain_verify(p_tenant, p_from_seq, 20000);

  -- 2) Fila afectada por cada problema (por id, o por seq dentro del negocio).
  select coalesce(jsonb_agg(
           i.value || jsonb_build_object('row', (
             select jsonb_build_object(
                      'id', a.id, 'seq', a.chain_seq, 'created_at', a.created_at,
                      'action', a.action, 'entity_type', a.entity_type)
               from audit_logs a
              where ((p_tenant is null and a.tenant_id is null) or a.tenant_id = p_tenant)
                and (
                  (i.value ? 'id' and a.id = (i.value ->> 'id')::uuid)
                  or (not (i.value ? 'id') and i.value ? 'seq' and a.chain_seq = (i.value ->> 'seq')::bigint)
                )
              limit 1))
           order by i.ord), '[]'::jsonb)
    into v_issues
    from jsonb_array_elements(coalesce(v_chain -> 'issues', '[]'::jsonb)) with ordinality as i(value, ord);
  v_chain := jsonb_set(v_chain, '{issues}', v_issues);

  -- 3) Ancla más reciente.
  select * into v_anchor from audit_anchors a order by a.anchor_date desc limit 1;
  if found then
    v_anchor_res := audit_chain_verify_anchor(v_anchor.anchor_date);
    select coalesce(jsonb_agg(x.value), '[]'::jsonb) into v_anchor_issues
      from jsonb_array_elements(coalesce(v_anchor_res -> 'issues', '[]'::jsonb)) x
     where x.value ->> 'kind' = 'digest_mismatch'
        or x.value ->> 'tenant' = v_key::text;
    select h.value into v_head
      from jsonb_array_elements(v_anchor.heads) h
     where h.value ->> 'tenant' = v_key::text
     limit 1;
    v_anchor_ok := jsonb_array_length(v_anchor_issues) = 0;
    v_anchor_out := jsonb_build_object(
      'anchor_date', v_anchor.anchor_date,
      'created_at', v_anchor.created_at,
      'digest', v_anchor.digest,
      'destinations', v_anchor.destinations,
      'ok', coalesce((v_anchor_res ->> 'ok')::boolean, false),
      'tenant_ok', v_anchor_ok,
      'head', case when v_head is null then null
                   else jsonb_build_object('seq', (v_head ->> 'seq')::bigint, 'hash', v_head ->> 'hash') end,
      'issues', v_anchor_issues,
      'issues_total', jsonb_array_length(coalesce(v_anchor_res -> 'issues', '[]'::jsonb))
    );
  end if;

  v_ok := coalesce((v_chain ->> 'ok')::boolean, false) and v_anchor_ok;

  -- 4) Rastro de la verificación (después de verificar: describe lo visto).
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (
    p_tenant, auth.uid(), 'audit_chain', p_tenant, 'audit_chain_verified',
    jsonb_build_object(
      'ok', v_ok,
      'chain_ok', (v_chain ->> 'ok')::boolean,
      'from_seq', p_from_seq,
      'checked', (v_chain ->> 'checked')::integer,
      'last_seq', (v_chain ->> 'last_seq')::bigint,
      'head_seq', (v_chain ->> 'head_seq')::bigint,
      'unsealed', (v_chain ->> 'unsealed')::integer,
      'issues', jsonb_array_length(v_issues),
      'issue_kinds', (select coalesce(jsonb_agg(distinct x.value ->> 'kind'), '[]'::jsonb)
                        from jsonb_array_elements(v_issues) x),
      'anchor_date', v_anchor_out ->> 'anchor_date',
      'anchor_ok', case when v_anchor_out is null then null else v_anchor_ok end
    )
  );

  return jsonb_build_object(
    'ok', v_ok,
    'tenant_id', p_tenant,
    'chain', v_chain,
    'anchor', v_anchor_out,
    'verified_at', now()
  );
end;
$$;
comment on function public.internal_audit_chain_verify(uuid, bigint) is
  'SEC-41: verifica la cadena de auditoría de un negocio y el ancla más reciente (panel interno) y lo registra como audit_chain_verified.';
revoke all on function public.internal_audit_chain_verify(uuid, bigint) from public, anon;
grant execute on function public.internal_audit_chain_verify(uuid, bigint) to authenticated, service_role;
