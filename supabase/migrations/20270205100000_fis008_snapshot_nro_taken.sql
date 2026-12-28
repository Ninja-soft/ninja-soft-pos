-- =============================================================================
-- FIS-008 · Recuperación: un número incierto que ya aprobó otro comprobante
-- =============================================================================
-- El banco de caos (tests/unit/arcaChaos.test.ts, ADR-240) encontró este caso:
--   1. La venta A pide el CAE del número N y el pedido se corta por timeout
--      sin que ARCA lo autorice. A queda pendiente con N (keep_number) y
--      backoff de 1 minuto.
--   2. La venta B, de la misma serie, entra antes de ese minuto: ARCA dice
--      último = N-1, B toma N y queda aprobada.
--   3. A se reintenta: ARCA tiene N (el de B) con el mismo importe y receptor
--      (consumidor final), el worker lo "recupera" y arca_apply_result choca
--      con fiscal_documents_number_uq. La Edge registra el error y A queda
--      enviando: cada 3 minutos se vuelve a tomar, consulta ARCA y choca otra
--      vez, sin llegar nunca al dead-letter. La venta A no se factura.
--
-- arca_snapshot suma 'nro_taken': el número de este comprobante ya está
-- aprobado en otro de la serie. El worker (worker.ts, paso 3) entonces no lo
-- recupera y pide el siguiente número. Es la definición de producción
-- (20270128100000_fis001_offline_cbte_date.sql, md5 de prosrc
-- d5baddcbeaa1f0ad8116f9f8c1b31a9c verificado el 2026-12-27) + esa clave.
-- Mismos grants, search_path y SECURITY DEFINER.
--
-- Compatible hacia atrás: el worker de main ignora la clave nueva y un worker
-- nuevo contra la base vieja la lee como false (comportamiento de antes). En
-- prod no había comprobantes en ese estado (consulta de solo lectura del
-- 2026-12-27: 0).
-- =============================================================================

create or replace function arca_snapshot(p_doc uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_doc   fiscal_documents%rowtype;
  v_sale  sales%rowtype;
  v_tax   jsonb;
  v_assoc fiscal_documents%rowtype;
begin
  select * into v_doc from fiscal_documents where id = p_doc;
  if not found then
    return null;
  end if;
  select * into v_sale from sales where id = v_doc.sale_id;
  v_tax := _tax_settings_eff(v_doc.tenant_id);
  if v_doc.assoc_document_id is not null then
    select * into v_assoc from fiscal_documents where id = v_doc.assoc_document_id;
  end if;
  return jsonb_build_object(
    'document', to_jsonb(v_doc) - 'request_xml' - 'response_xml' - 'events',
    'sale', jsonb_build_object(
      'id', v_sale.id, 'number', v_sale.number, 'created_at', v_sale.created_at, 'status', v_sale.status,
      'total', v_sale.total, 'net_taxed', v_sale.net_taxed, 'net_exempt', v_sale.net_exempt,
      'net_untaxed', v_sale.net_untaxed, 'iva_total', v_sale.iva_total,
      'internal_tax_total', v_sale.internal_tax_total, 'perception_total', v_sale.perception_total,
      'cbte_letter', v_sale.cbte_letter,
      -- ADR-116: período del servicio y vencimiento del pago.
      'service_from', v_sale.service_from, 'service_to', v_sale.service_to, 'payment_due', v_sale.payment_due,
      -- FIS-001: momento real de la venta offline (created_at es el de la sincronización).
      'offline_sold_at', v_sale.offline_sold_at,
      'receptor', coalesce(v_doc.receptor_override, v_sale.fiscal_snapshot -> 'receptor', '{}'::jsonb)),
    'tax_lines', coalesce((
      select jsonb_agg(jsonb_build_object('kind', l.kind, 'tax', l.tax, 'rate_code', l.rate_code, 'rate', l.rate,
                                          'base', l.base, 'amount', l.amount, 'arca_id', l.arca_id,
                                          'jurisdiction', l.jurisdiction, 'name', l.name) order by l.created_at, l.id)
        from sale_tax_lines l where l.sale_id = v_sale.id), '[]'::jsonb),
    'has_services', exists (select 1 from sale_items i join products p on p.id = i.product_id
                             where i.sale_id = v_sale.id and p.is_service),
    'has_goods', exists (select 1 from sale_items i left join products p on p.id = i.product_id
                          where i.sale_id = v_sale.id and coalesce(p.is_service, false) = false),
    'return_total', (select r.total from sale_returns r where r.id = v_doc.return_id),
    'credited_total', coalesce((
      select sum(o.imp_total) from fiscal_documents o
       where o.sale_id = v_doc.sale_id and o.origin = 'return' and o.id <> v_doc.id
         and o.status not in ('cancelado', 'rechazado')), 0),
    'assoc', case when v_doc.assoc_document_id is null then null else jsonb_build_object(
      'cbte_tipo', v_assoc.cbte_tipo, 'pto_vta', v_assoc.pto_vta, 'cbte_nro', v_assoc.cbte_nro,
      'cbte_fch', v_assoc.cbte_fch, 'imp_total', v_assoc.imp_total) end,
    'emitter', jsonb_build_object('cuit', v_tax ->> 'cuit', 'iva_condition', v_tax ->> 'iva_condition'),
    -- FIS-001: también los de la serie con número asignado que esperan resultado.
    'last_fch', (select max(o.cbte_fch) from fiscal_documents o
                  where o.tenant_id = v_doc.tenant_id and o.environment = v_doc.environment
                    and o.pto_vta = v_doc.pto_vta and o.cbte_tipo = v_doc.cbte_tipo
                    and (o.status = 'aprobado'
                         or (o.id <> v_doc.id and o.cbte_nro is not null
                             and o.status in ('pendiente', 'enviando', 'requiere_accion')))),
    -- FIS-008: el número que guarda este comprobante (intento incierto) ya
    -- quedó aprobado en otro de la serie: no es suyo, el worker pide uno nuevo
    -- en vez de adoptar el CAE ajeno (chocaba con fiscal_documents_number_uq).
    'nro_taken', v_doc.cbte_nro is not null and exists (
      select 1 from fiscal_documents o
       where o.tenant_id = v_doc.tenant_id and o.environment = v_doc.environment
         and o.pto_vta = v_doc.pto_vta and o.cbte_tipo = v_doc.cbte_tipo
         and o.cbte_nro = v_doc.cbte_nro and o.status = 'aprobado' and o.id <> v_doc.id),
    'settings', (select jsonb_build_object('max_attempts', s.max_attempts, 'auth_mode', s.auth_mode,
                                            'caea_enabled', s.caea_enabled, 'caea_pto_vta', s.caea_pto_vta,
                                            'caea_timeout_seconds', s.caea_timeout_seconds)
                   from arca_settings s where s.tenant_id = v_doc.tenant_id));
end;
$$;
revoke all on function arca_snapshot(uuid) from public, anon, authenticated;
grant execute on function arca_snapshot(uuid) to service_role;
