-- =============================================================================
-- FIS-012b · Notas de débito detrás del feature flag `arca_debit_notes` (ADR-288)
-- =============================================================================
-- La ND (FIS-012) todavía no se validó en homologación (percepciones
-- prorrateadas en Tributos, punto de venta CAEA) y emitir un comprobante
-- fiscal en producción es irreversible. Queda apagada para todos los negocios
-- hasta que NinjaSoft la prenda por negocio desde el panel interno
-- (Negocios → el negocio → Feature flags → internal_set_flag).
--
--   A) Flag `arca_debit_notes` en el catálogo feature_flags, default false.
--      No es una feature de plan (sigue siendo parte de facturacion_afip): es
--      un rollout por negocio (estrategia per_tenant de docs/07).
--   B) arca_enqueue_debit_note redefinida desde su definición viva
--      (20270211100000_fis012_nota_debito) con SÓLO el chequeo marcado
--      "FIS-012b" después del plan: override del negocio en
--      tenant_feature_flags → default del catálogo → false. Apagada →
--      'feature_disabled: arca_debit_notes' sin escribir nada. Mismo
--      SECURITY DEFINER, search_path y grants
--      (tests/unit/fis012bMigration.test.ts compara la copia).
--
-- Compatible hacia atrás: una UI vieja que todavía muestre el botón recibe el
-- error; la nueva lo esconde mientras el flag esté apagado.
-- Rollback: volver a crear la función desde 20270211100000 (sin el bloque) y
-- borrar la fila del catálogo (cascadea los overrides).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Catálogo
-- -----------------------------------------------------------------------------
insert into feature_flags (key, description, default_enabled)
values ('arca_debit_notes', '[per_tenant] Notas de débito ARCA (FIS-012). Apagada hasta validar en homologación.', false)
on conflict (key) do nothing;

-- -----------------------------------------------------------------------------
-- B) RPC (definición de 20270211100000_fis012_nota_debito + FIS-012b)
-- -----------------------------------------------------------------------------
create or replace function arca_enqueue_debit_note(
  p_sale_id         uuid,
  p_amount          numeric,
  p_reason          text,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_key    text := nullif(btrim(coalesce(p_idempotency_key, '')), '');
  v_sale   sales%rowtype;
  v_inv    fiscal_documents%rowtype;
  v_doc    fiscal_documents%rowtype;
  v_amount numeric;
  v_rec    jsonb;
  v_id     uuid;
begin
  if v_tenant is null or auth.uid() is null then
    raise exception 'no_tenant';
  end if;
  if not coalesce(arca_can_manage(), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'facturacion_afip') then
    raise exception 'feature_not_in_plan: facturacion_afip';
  end if;
  -- FIS-012b >>> rollout: apagada por defecto hasta validar en homologación.
  if not coalesce(
    (select tff.enabled from tenant_feature_flags tff
       join feature_flags ff on ff.id = tff.feature_flag_id
      where tff.tenant_id = v_tenant and ff.key = 'arca_debit_notes'
      limit 1),
    (select ff.default_enabled from feature_flags ff where ff.key = 'arca_debit_notes'),
    false
  ) then
    raise exception 'feature_disabled: arca_debit_notes';
  end if;
  -- <<< FIS-012b
  perform assert_staff_operational();
  perform assert_account_active(v_tenant);
  if v_key is not null and char_length(v_key) > 100 then
    raise exception 'invalid_idempotency_key';
  end if;

  -- La venta bloqueada serializa la ND con la anulación y con otras ND.
  select * into v_sale from sales where id = p_sale_id and tenant_id = v_tenant for update;
  if not found or not coalesce(user_can_access_store(v_sale.store_id), false) then
    raise exception 'sale_not_found';
  end if;

  -- Reintento (doble click, red): la misma ND, sin escribir nada.
  if v_key is not null then
    select * into v_doc from fiscal_documents where tenant_id = v_tenant and debit_key = v_key;
    if found then
      if v_doc.sale_id is distinct from p_sale_id then
        raise exception 'idempotency_conflict';
      end if;
      return jsonb_build_object('ok', true, 'duplicate', true, 'id', v_doc.id, 'status', v_doc.status,
                                'cbte_tipo', v_doc.cbte_tipo, 'letter', v_doc.cbte_letter, 'amount', v_doc.imp_total);
    end if;
  end if;

  if v_sale.status <> 'completed' then
    raise exception 'sale_not_completed';
  end if;
  if not exists (select 1 from arca_settings s where s.tenant_id = v_tenant and s.enabled) then
    raise exception 'not_enabled';
  end if;
  if v_reason is null or char_length(v_reason) < 3 then
    raise exception 'reason_required';
  end if;
  v_reason := left(v_reason, 500);
  v_amount := round(p_amount, 2);
  if v_amount is null or v_amount <= 0 then
    raise exception 'invalid_amount';
  end if;
  if v_amount > 999999999999.99 then
    raise exception 'amount_too_large';
  end if;

  -- La factura de la venta, aprobada (CbtesAsoc necesita su número).
  select * into v_inv from fiscal_documents
   where tenant_id = v_tenant and sale_id = p_sale_id and origin = 'sale' and status <> 'cancelado'
   order by (status = 'aprobado') desc, created_at desc limit 1;
  if not found then
    raise exception 'sale_not_invoiced';
  end if;
  if v_inv.status <> 'aprobado' or v_inv.cbte_nro is null or v_inv.pto_vta is null then
    raise exception 'invoice_not_approved';
  end if;
  if v_inv.cbte_letter is null or v_inv.cbte_letter = 'E' or arca_cbte_tipo(v_inv.cbte_letter, 'nd') is null then
    raise exception 'invoice_letter_not_supported';
  end if;

  -- Letra, punto de venta, ambiente, concepto y receptor: los de la factura.
  v_rec := coalesce(v_inv.receptor_override, v_sale.fiscal_snapshot -> 'receptor', '{}'::jsonb);
  insert into fiscal_documents (tenant_id, sale_id, origin, assoc_document_id, environment, store_id, cbte_letter,
                                cbte_tipo, pto_vta, concepto, imp_total, receptor_override, status, debit_reason,
                                debit_key, created_by)
  values (v_tenant, p_sale_id, 'debit', v_inv.id, v_inv.environment, v_inv.store_id, v_inv.cbte_letter,
          arca_cbte_tipo(v_inv.cbte_letter, 'nd'), v_inv.pto_vta, v_inv.concepto, v_amount, v_rec, 'pendiente',
          v_reason, coalesce(v_key, gen_random_uuid()::text), auth.uid())
  on conflict (tenant_id, debit_key) where debit_key is not null do nothing
  returning * into v_doc;
  if v_doc.id is null then
    select * into v_doc from fiscal_documents where tenant_id = v_tenant and debit_key = v_key;
    if v_doc.sale_id is distinct from p_sale_id then
      raise exception 'idempotency_conflict';
    end if;
    return jsonb_build_object('ok', true, 'duplicate', true, 'id', v_doc.id, 'status', v_doc.status,
                              'cbte_tipo', v_doc.cbte_tipo, 'letter', v_doc.cbte_letter, 'amount', v_doc.imp_total);
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, reason, after_data, store_id)
  values (v_tenant, auth.uid(), 'fiscal_documents', v_doc.id, 'arca_debit_note_enqueued', v_reason,
          jsonb_build_object('sale_id', p_sale_id, 'amount', v_amount, 'letter', v_doc.cbte_letter,
                             'cbte_tipo', v_doc.cbte_tipo, 'pto_vta', v_doc.pto_vta,
                             'assoc_document_id', v_inv.id, 'environment', v_doc.environment),
          v_sale.store_id);
  return jsonb_build_object('ok', true, 'duplicate', false, 'id', v_doc.id, 'status', v_doc.status,
                            'cbte_tipo', v_doc.cbte_tipo, 'letter', v_doc.cbte_letter, 'amount', v_doc.imp_total);
end;
$$;
revoke all on function arca_enqueue_debit_note(uuid, numeric, text, text) from public, anon;
grant execute on function arca_enqueue_debit_note(uuid, numeric, text, text) to authenticated;
