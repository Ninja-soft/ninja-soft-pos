-- =============================================================================
-- FIS-012 · H107 / F18 · Nota de débito del negocio: ND A, B o C (ADR-288)
-- =============================================================================
-- Un recargo o un interés sobre la factura aprobada de una venta sale como
-- nota de débito (tipos 2, 7 y 12 de arca_cbte_tipo, que ya existían) con la
-- letra de la factura asociada (nunca se recalcula), su punto de venta,
-- ambiente y receptor, y CbtesAsoc a esa factura. El worker reparte el importe
-- con la proporción de alícuotas de la factura (debitBreakdown en
-- _shared/arca/comprobante.ts). No mueve stock ni la cuenta corriente.
--
--   A) fiscal_documents: origin admite 'debit'; columnas debit_reason y
--      debit_key (idempotencia de la RPC). La clave de idempotencia fiscal de
--      siempre deja afuera a las ND (varias por factura); las ND se cuidan por
--      debit_key.
--   B) Una venta con ND vigente no se anula (la NC de anulación no la cubre).
--   C) RPC arca_enqueue_debit_note(p_sale_id, p_amount, p_reason,
--      p_idempotency_key): dueño o encargado (arca_can_manage), plan con
--      facturacion_afip (tenant_has_feature_for), venta completada del
--      negocio activo y de una sucursal del usuario, factura aprobada.
--      Auditada en audit_logs. Nunca "OR is_internal()".
--   D) Redefinidas desde su definición viva, con los cambios marcados
--      "FIS-012" (tests/unit/fis012Migration.test.ts compara las copias):
--        · arca_document_retry (20261101100100_arca_facturacion): al
--          reprocesar una ND sin número, el tipo sigue siendo ND (antes lo
--          pasaba a NC).
--        · trg_ml_fiscal_status (20261208100200_ml_facturacion): la ND no se
--          sube a Mercado Libre (ml_fiscal_uploads sólo admite factura y NC).
--
-- Compatible hacia atrás (expand): columnas nuevas nullable; el código de main
-- no escribe 'debit'. El índice de idempotencia se reemplaza por uno con la
-- misma clave salvo las ND (los INSERT existentes usan "on conflict do
-- nothing" sin destino). No borra datos.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) fiscal_documents
-- -----------------------------------------------------------------------------
alter table fiscal_documents drop constraint if exists fiscal_documents_origin_check;
alter table fiscal_documents add constraint fiscal_documents_origin_check
  check (origin in ('sale', 'return', 'void', 'financial_credit', 'debit'));

alter table fiscal_documents add column if not exists debit_reason text;
alter table fiscal_documents add column if not exists debit_key text;
comment on column fiscal_documents.debit_reason is
  'FIS-012: motivo de la nota de débito (recargo, interés). Sólo en origin debit.';
comment on column fiscal_documents.debit_key is
  'FIS-012: clave de idempotencia de arca_enqueue_debit_note (por negocio). Sólo en origin debit.';
alter table fiscal_documents drop constraint if exists fiscal_documents_debit_check;
alter table fiscal_documents add constraint fiscal_documents_debit_check
  check ((origin = 'debit') = (debit_reason is not null and debit_key is not null and assoc_document_id is not null and sale_id is not null)
         and (debit_reason is null or char_length(debit_reason) between 3 and 500)
         and (debit_key is null or char_length(debit_key) <= 100));

-- Idempotencia fiscal: la clave de PLT-53 para todo lo que no es ND (una
-- factura puede tener varias ND); la ND, por su clave.
create unique index if not exists fiscal_documents_idem_v3_uq
  on fiscal_documents (tenant_id, coalesce(sale_id, '00000000-0000-0000-0000-000000000000'::uuid),
                       coalesce(cbte_tipo, 0), coalesce(pto_vta, 0), origin,
                       coalesce(return_id, '00000000-0000-0000-0000-000000000000'::uuid),
                       coalesce(financial_credit_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where status <> 'cancelado' and origin <> 'debit';
drop index if exists fiscal_documents_idem_v2_uq;
create unique index if not exists fiscal_documents_debit_key_uq
  on fiscal_documents (tenant_id, debit_key) where debit_key is not null;
create index if not exists fiscal_documents_debit_sale_idx
  on fiscal_documents (sale_id) where origin = 'debit';

-- -----------------------------------------------------------------------------
-- B) Una venta con nota de débito vigente no se anula
-- -----------------------------------------------------------------------------
create or replace function trg_sales_block_void_with_debit_notes()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status = 'voided' and old.status is distinct from 'voided'
     and exists (select 1 from fiscal_documents d
                  where d.sale_id = new.id and d.tenant_id = new.tenant_id and d.origin = 'debit'
                    and d.status not in ('cancelado', 'rechazado')) then
    raise exception 'sale_has_debit_notes'
      using detail = 'La venta tiene notas de débito: no se puede anular. Hacé una devolución o una nota de crédito por importe.';
  end if;
  return new;
end;
$$;
revoke all on function trg_sales_block_void_with_debit_notes() from public, anon, authenticated;
drop trigger if exists sales_block_void_with_debit_notes on sales;
create trigger sales_block_void_with_debit_notes before update of status on sales
  for each row when (new.status = 'voided' and old.status is distinct from 'voided')
  execute function trg_sales_block_void_with_debit_notes();

-- -----------------------------------------------------------------------------
-- C) RPC
-- -----------------------------------------------------------------------------
-- Nota de débito sobre la factura aprobada de la venta. Guard antes que los
-- datos: negocio activo, dueño o encargado, plan. Idempotente por
-- p_idempotency_key (misma venta → la misma ND, sin escribir otra).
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

-- -----------------------------------------------------------------------------
-- D) Redefinidas desde su definición viva (cambios marcados FIS-012)
-- -----------------------------------------------------------------------------
-- arca_document_retry: definición de 20261101100100_arca_facturacion.
create or replace function arca_document_retry(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := arca_assert(true);
  v_doc    fiscal_documents%rowtype;
  v_sale   sales%rowtype;
  v_cust   customers%rowtype;
  v_rec    jsonb;
  v_letter text;
  v_pv     integer;
  v_block  text;
  v_tax    jsonb;
  v_doc_n  text;
begin
  select * into v_doc from fiscal_documents where id = p_id and tenant_id = v_tenant for update;
  if not found then
    raise exception 'not_found';
  end if;
  if v_doc.status not in ('rechazado', 'requiere_accion') then
    raise exception 'invalid_status';
  end if;
  select * into v_sale from sales where id = v_doc.sale_id;
  v_rec := coalesce(v_doc.receptor_override, v_sale.fiscal_snapshot -> 'receptor', '{}'::jsonb);
  v_letter := v_doc.cbte_letter;
  v_pv := v_doc.pto_vta;

  if v_doc.cbte_nro is null and v_doc.origin = 'sale' then
    if v_sale.customer_id is not null then
      select * into v_cust from customers where id = v_sale.customer_id and tenant_id = v_tenant;
      if found then
        v_doc_n := nullif(regexp_replace(coalesce(v_cust.document_number, ''), '\D', '', 'g'), '');
        v_rec := jsonb_build_object(
          'customer_id', v_cust.id, 'name', v_cust.name,
          'iva_condition', coalesce(v_cust.iva_condition, 'consumidor_final'),
          'arca_condition_id', fiscal_condition_arca_id(v_cust.iva_condition),
          'doc_type', case when v_doc_n is null then null else v_cust.document_type end,
          'arca_doc_type', case when v_doc_n is null then 99 else doc_type_arca_id(v_cust.document_type) end,
          'doc_number', coalesce(v_doc_n, '0'), 'address', v_cust.address);
      end if;
    end if;
    -- Letra con los datos de hoy (el negocio pudo completar su condición o
    -- el cliente su CUIT); sin emisor configurado queda la de la venta.
    v_tax := _tax_settings_eff(v_tenant);
    if (v_tax ->> 'iva_condition') is not null then
      v_letter := cbte_letter_infer(v_tax ->> 'iva_condition', v_rec ->> 'iva_condition',
                                    coalesce((v_tax ->> 'issues_cbte_m')::boolean, false));
    else
      v_letter := v_sale.cbte_letter;
    end if;
    v_pv := coalesce(v_doc.pto_vta, arca_pos_for(v_sale.store_id, v_sale.cash_shift_id));
    v_block := _arca_blocker(v_letter, v_pv,
                             v_rec || jsonb_build_object('requires_identification',
                                        coalesce(v_sale.fiscal_snapshot -> 'requires_identification', 'false'::jsonb)),
                             'sale');
  elsif v_doc.cbte_nro is null then
    v_block := _arca_blocker(v_letter, v_pv, '{"arca_doc_type": 80}'::jsonb, v_doc.origin);
  end if;

  update fiscal_documents set
    cbte_letter = v_letter,
    cbte_tipo = case when cbte_nro is null
                     then arca_cbte_tipo(v_letter, case when origin = 'sale' then 'factura' when origin = 'debit' then 'nd' else 'nc' end) -- FIS-012 era:                      then arca_cbte_tipo(v_letter, case when origin = 'sale' then 'factura' else 'nc' end)
                     else cbte_tipo end,
    pto_vta = v_pv,
    receptor_override = case when origin = 'sale' and cbte_nro is null then v_rec else receptor_override end,
    status = case when v_block is null then 'pendiente' else 'requiere_accion' end,
    attempts = 0, next_attempt_at = now(), claimed_at = null, dead_letter_at = null,
    last_error_code = v_block, last_error_msg = _arca_blocker_msg(v_block)
  where id = p_id
  returning * into v_doc;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'fiscal_documents', p_id, 'arca_document_retry',
          jsonb_build_object('status', v_doc.status, 'cbte_tipo', v_doc.cbte_tipo, 'pto_vta', v_doc.pto_vta,
                             'blocker', v_block));
  return jsonb_build_object('ok', true, 'status', v_doc.status, 'blocker', v_block);
end;
$$;
revoke all on function arca_document_retry(uuid) from public, anon;
grant execute on function arca_document_retry(uuid) to authenticated;

-- trg_ml_fiscal_status: definición de 20261208100200_ml_facturacion (el
-- trigger ml_fiscal_status sigue apuntando a esta función).
create or replace function trg_ml_fiscal_status()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r      record;
  v_kind text := case when new.origin = 'sale' then 'factura' else 'nota_credito' end;
  v_up   ml_fiscal_uploads%rowtype;
  v_sync boolean;
begin
  if new.status is not distinct from old.status then
    return null;
  end if;
  -- FIS-012 >>>
  -- La nota de débito no va a Mercado Libre (ml_fiscal_uploads admite sólo
  -- factura y nota de crédito).
  if new.origin = 'debit' then
    return null;
  end if;
  -- <<< FIS-012
  if not exists (select 1 from ml_orders o where o.sale_id = new.sale_id) then
    return null;
  end if;
  begin
    for r in
      select distinct o.account_id, o.pack_key, a.upload_invoice, a.tenant_id,
             coalesce(s.upload_credit_notes, false) as upload_nc
        from ml_orders o join ml_accounts a on a.id = o.account_id
        left join ml_billing_settings s on s.account_id = a.id
       where o.sale_id = new.sale_id
    loop
      if new.status = 'aprobado' then
        if new.origin = 'sale' then
          update ml_orders set invoice_status = 'approved', fiscal_document_id = new.id
           where account_id = r.account_id and pack_key = r.pack_key;
          update ml_invoice_plans set status = 'approved', fiscal_document_id = new.id, last_error = null
           where account_id = r.account_id and pack_key = r.pack_key and status in ('queued', 'error', 'ready');
        end if;
        v_sync := case when v_kind = 'factura' then r.upload_invoice else r.upload_nc end;
        insert into ml_fiscal_uploads (tenant_id, account_id, pack_key, fiscal_document_id, kind, sync, status)
        values (r.tenant_id, r.account_id, r.pack_key, new.id, v_kind, v_sync, 'pending')
        on conflict (fiscal_document_id) do nothing;
        select * into v_up from ml_fiscal_uploads where fiscal_document_id = new.id;
        if v_up.sync and v_up.status in ('pending', 'error') then
          perform _ml_enqueue(r.tenant_id, r.account_id, 'invoice_upload', 'invoice_upload:' || new.id::text,
                              r.pack_key, jsonb_build_object('fiscal_document_id', new.id, 'pack_key', r.pack_key,
                                                             'sale_id', new.sale_id), 0, null);
          update ml_fiscal_uploads set status = 'queued' where id = v_up.id;
        elsif not v_up.sync then
          update ml_fiscal_uploads set status = 'skipped' where id = v_up.id and status = 'pending';
        end if;
      elsif new.origin = 'sale' and new.status in ('rechazado', 'requiere_accion') then
        update ml_orders set invoice_status = 'error', fiscal_document_id = new.id
         where account_id = r.account_id and pack_key = r.pack_key;
        update ml_invoice_plans set status = 'error', last_error = left(coalesce(new.last_error_msg, new.last_error_code), 500)
         where account_id = r.account_id and pack_key = r.pack_key and fiscal_document_id = new.id;
      elsif new.origin = 'sale' and new.status in ('pendiente', 'enviando') then
        update ml_orders set invoice_status = 'queued', fiscal_document_id = new.id
         where account_id = r.account_id and pack_key = r.pack_key and invoice_status <> 'uploaded';
        update ml_invoice_plans set status = 'queued'
         where account_id = r.account_id and pack_key = r.pack_key and fiscal_document_id = new.id and status = 'error';
      end if;
    end loop;
  exception when others then
    raise warning 'trg_ml_fiscal_status: %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function trg_ml_fiscal_status() from public, anon, authenticated;
