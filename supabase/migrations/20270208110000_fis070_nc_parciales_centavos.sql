-- =============================================================================
-- FIS-070 · NC parciales al centavo y percepciones netas por sucursal
-- =============================================================================
-- Varias NC parciales de la misma factura podían sumar un centavo más que lo
-- facturado en un componente (IVA de una alícuota, una percepción): cada una
-- escalaba la factura entera por separado (scaleBreakdown en
-- supabase/functions/_shared/arca/comprobante.ts y su espejo SQL
-- _sale_return_perception_split, FIS-014). Ahora cada NC se reparte sobre lo
-- que queda de la factura después de las devoluciones anteriores: la suma
-- nunca pasa lo facturado y la que completa lleva justo el resto. Una sola NC
-- da lo mismo que antes.
--
--   A) _sale_return_prior_totals(venta, devolución): totales de las
--      devoluciones anteriores (orden created_at, id; todas si la devolución
--      es null). _arca_prior_credits(comprobante): la lista para una NC de
--      devolución (las anteriores) o de anulación (todas); [] para el resto.
--   B) Redefinidas desde su definición viva, con los cambios marcados
--      "FIS-070" (tests/unit/fis070Migration.test.ts compara las copias):
--        · arca_snapshot (20270207270000_plt53): + prior_credits.
--        · libro_iva_data (20270207270000_plt53): + prior_credits por
--          comprobante (el libro recalcula la NC como el worker).
--        · _sale_return_perception_split (20270204130000_fis014): reparte
--          sobre lo que queda después de las devoluciones anteriores.
--        · report_iva_ventas (20270204130000_fis014): by_store[].perceptions
--          neto de las reversas de devoluciones del período (como el total).
-- Sin backfill: las reversas ya registradas coinciden con las NC ya emitidas.
-- Grants iguales a las definiciones anteriores; los helpers, sólo service_role.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Devoluciones anteriores
-- -----------------------------------------------------------------------------
create or replace function public._sale_return_prior_totals(p_sale uuid, p_return uuid)
returns numeric[]
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(array_agg(r.total order by r.created_at, r.id), '{}')
    from sale_returns r
   where r.sale_id = p_sale
     and r.total > 0
     and (p_return is null
          or (r.created_at, r.id) < (select me.created_at, me.id from sale_returns me where me.id = p_return));
$$;
revoke all on function public._sale_return_prior_totals(uuid, uuid) from public, anon, authenticated;
grant execute on function public._sale_return_prior_totals(uuid, uuid) to service_role;

create or replace function public._arca_prior_credits(p_doc uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((
    select case
             when d.origin = 'return' and d.return_id is not null
               then to_jsonb(_sale_return_prior_totals(d.sale_id, d.return_id))
             when d.origin = 'void' and d.sale_id is not null
               then to_jsonb(_sale_return_prior_totals(d.sale_id, null))
           end
      from fiscal_documents d
     where d.id = p_doc), '[]'::jsonb);
$$;
revoke all on function public._arca_prior_credits(uuid) from public, anon, authenticated;
grant execute on function public._arca_prior_credits(uuid) to service_role;

-- -----------------------------------------------------------------------------
-- B) Redefinidas desde su definición viva (cambios marcados FIS-070)
-- -----------------------------------------------------------------------------
-- arca_snapshot: definición de 20270207270000_plt53_nc_financiera.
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
  v_note  financial_credit_notes%rowtype; -- PLT-53
begin
  select * into v_doc from fiscal_documents where id = p_doc;
  if not found then
    return null;
  end if;
  select * into v_sale from sales where id = v_doc.sale_id;
  -- PLT-53 >>>
  -- NC financiera: el importe de la nota es el total, su desglose prorrateado
  -- son las líneas y la fecha es la de la nota (no la de la factura).
  if v_doc.financial_credit_id is not null then
    select * into v_note from financial_credit_notes where id = v_doc.financial_credit_id;
  end if;
  -- <<< PLT-53
  v_tax := _tax_settings_eff(v_doc.tenant_id);
  if v_doc.assoc_document_id is not null then
    select * into v_assoc from fiscal_documents where id = v_doc.assoc_document_id;
  end if;
  return jsonb_build_object(
    'document', to_jsonb(v_doc) - 'request_xml' - 'response_xml' - 'events',
    'sale', jsonb_build_object(
      'id', v_sale.id, 'number', v_sale.number, 'created_at', coalesce(v_note.created_at, v_sale.created_at), 'status', v_sale.status, -- PLT-53 era: 'id', v_sale.id, 'number', v_sale.number, 'created_at', v_sale.created_at, 'status', v_sale.status,
      'total', coalesce(v_note.amount, v_sale.total), 'net_taxed', v_sale.net_taxed, 'net_exempt', v_sale.net_exempt, -- PLT-53 era: 'total', v_sale.total, 'net_taxed', v_sale.net_taxed, 'net_exempt', v_sale.net_exempt,
      'net_untaxed', v_sale.net_untaxed, 'iva_total', v_sale.iva_total,
      'internal_tax_total', v_sale.internal_tax_total, 'perception_total', v_sale.perception_total,
      'cbte_letter', v_sale.cbte_letter,
      -- ADR-116: período del servicio y vencimiento del pago.
      'service_from', v_sale.service_from, 'service_to', v_sale.service_to, 'payment_due', v_sale.payment_due,
      -- FIS-001: momento real de la venta offline (created_at es el de la sincronización).
      'offline_sold_at', v_sale.offline_sold_at,
      'receptor', coalesce(v_doc.receptor_override, v_sale.fiscal_snapshot -> 'receptor', '{}'::jsonb)),
    'tax_lines', case when v_note.id is not null then v_note.tax_lines else coalesce(( -- PLT-53 era: 'tax_lines', coalesce((
      select jsonb_agg(jsonb_build_object('kind', l.kind, 'tax', l.tax, 'rate_code', l.rate_code, 'rate', l.rate,
                                          'base', l.base, 'amount', l.amount, 'arca_id', l.arca_id,
                                          'jurisdiction', l.jurisdiction, 'name', l.name) order by l.created_at, l.id)
        from sale_tax_lines l where l.sale_id = v_sale.id), '[]'::jsonb) end, -- PLT-53 era: from sale_tax_lines l where l.sale_id = v_sale.id), '[]'::jsonb),
    'has_services', exists (select 1 from sale_items i join products p on p.id = i.product_id
                             where i.sale_id = v_sale.id and p.is_service),
    'has_goods', exists (select 1 from sale_items i left join products p on p.id = i.product_id
                          where i.sale_id = v_sale.id and coalesce(p.is_service, false) = false),
    'return_total', (select r.total from sale_returns r where r.id = v_doc.return_id),
    'credited_total', coalesce((
      select sum(o.imp_total) from fiscal_documents o
       where o.sale_id = v_doc.sale_id and o.origin in ('return', 'financial_credit') and o.id <> v_doc.id -- PLT-53 era: where o.sale_id = v_doc.sale_id and o.origin = 'return' and o.id <> v_doc.id
         and o.status not in ('cancelado', 'rechazado')), 0),
    -- FIS-070 >>>
    -- Devoluciones anteriores de la venta (NC de devolución) o todas (NC de
    -- anulación): el worker reparte la NC sobre lo que queda de la factura.
    'prior_credits', _arca_prior_credits(v_doc.id),
    -- <<< FIS-070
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

-- libro_iva_data: definición de 20270207270000_plt53_nc_financiera.
create or replace function libro_iva_data(p_period date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := libro_iva_assert();
  v_from   date;
  v_to     date;
  v_tax    jsonb;
begin
  if p_period is null then
    raise exception 'period_invalid';
  end if;
  v_from := date_trunc('month', p_period)::date;
  v_to := (v_from + interval '1 month')::date;
  if v_from < date '2000-01-01' or v_from > (now() at time zone 'America/Argentina/Buenos_Aires')::date then
    raise exception 'period_invalid';
  end if;
  v_tax := _tax_settings_eff(v_tenant);

  return jsonb_build_object(
    'period', to_char(v_from, 'YYYY-MM'),
    'today', (now() at time zone 'America/Argentina/Buenos_Aires')::date,
    'emitter', jsonb_build_object(
      'cuit', v_tax ->> 'cuit',
      'iva_condition', v_tax ->> 'iva_condition',
      'name', (select coalesce(nullif(trim(b.legal_name), ''), t.name)
                 from tenants t left join tenant_branding b on b.tenant_id = t.id
                where t.id = v_tenant)),
    'environment', (select s.environment from arca_settings s where s.tenant_id = v_tenant),
    'ventas', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', d.id, 'origin', d.origin, 'cbte_tipo', d.cbte_tipo, 'pto_vta', d.pto_vta,
               'cbte_nro', d.cbte_nro, 'cbte_fch', d.cbte_fch, 'concepto', d.concepto,
               'doc_tipo', d.doc_tipo, 'doc_nro', d.doc_nro, 'imp_total', d.imp_total,
               'emission_type', d.emission_type, 'inform_status', d.inform_status,
               'receptor_name', coalesce(d.receptor_override ->> 'name', s.fiscal_snapshot -> 'receptor' ->> 'name'),
               -- FIS-070 >>>
               'prior_credits', _arca_prior_credits(d.id),
               -- <<< FIS-070
               'sale', jsonb_build_object('number', s.number, 'total', coalesce(n.amount, s.total), -- PLT-53 era: 'sale', jsonb_build_object('number', s.number, 'total', s.total,
                                          'net_taxed', s.net_taxed, 'iva_total', s.iva_total),
               'tax_lines', case when n.id is not null then n.tax_lines else coalesce(( -- PLT-53 era: 'tax_lines', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'kind', l.kind, 'tax', l.tax, 'rate_code', l.rate_code, 'rate', l.rate,
                          'base', l.base, 'amount', l.amount, 'arca_id', l.arca_id,
                          'jurisdiction', l.jurisdiction, 'name', l.name) order by l.created_at, l.id)
                   from sale_tax_lines l where l.sale_id = s.id), '[]'::jsonb) end) -- PLT-53 era: from sale_tax_lines l where l.sale_id = s.id), '[]'::jsonb))
             order by d.cbte_fch, d.cbte_tipo, d.pto_vta, d.cbte_nro)
        from fiscal_documents d
        left join sales s on s.id = d.sale_id -- PLT-53 era: join sales s on s.id = d.sale_id
        left join financial_credit_notes n on n.id = d.financial_credit_id -- PLT-53
       where d.tenant_id = v_tenant
         and (s.id is not null or n.id is not null) -- PLT-53
         and d.environment = 'produccion'
         and d.status = 'aprobado'
         and d.cbte_fch >= v_from and d.cbte_fch < v_to), '[]'::jsonb),
    -- Comprobantes del mes que todavía no tienen CAE: bloquean la generación.
    'pending', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', d.id, 'origin', d.origin, 'cbte_tipo', d.cbte_tipo, 'pto_vta', d.pto_vta,
               'cbte_nro', d.cbte_nro, 'status', d.status, 'error_code', d.last_error_code,
               'sale_number', s.number,
               'date', coalesce(d.cbte_fch, (d.created_at at time zone 'America/Argentina/Buenos_Aires')::date))
             order by d.created_at)
        from fiscal_documents d
        left join sales s on s.id = d.sale_id -- PLT-53 era: join sales s on s.id = d.sale_id
        left join financial_credit_notes n on n.id = d.financial_credit_id -- PLT-53
       where d.tenant_id = v_tenant
         and (s.id is not null or n.id is not null) -- PLT-53
         and d.environment = 'produccion'
         and d.status in ('pendiente', 'enviando', 'requiere_accion', 'rechazado')
         and coalesce(d.cbte_fch, (d.created_at at time zone 'America/Argentina/Buenos_Aires')::date) >= v_from
         and coalesce(d.cbte_fch, (d.created_at at time zone 'America/Argentina/Buenos_Aires')::date) < v_to), '[]'::jsonb),
    'homologacion_count', (
      select count(*) from fiscal_documents d
       where d.tenant_id = v_tenant and d.environment = 'homologacion' and d.status = 'aprobado'
         and d.cbte_fch >= v_from and d.cbte_fch < v_to),
    'compras', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'kind', i.kind, 'letter', i.letter, 'point_of_sale', i.point_of_sale,
               'number', i.number, 'issue_date', i.issue_date, 'currency', i.currency,
               'fx_rate', i.fx_rate, 'vat_lines', i.vat_lines, 'exempt_amount', i.exempt_amount,
               'non_taxed_amount', i.non_taxed_amount, 'other_taxes', i.other_taxes, 'total', i.total,
               'supplier', jsonb_build_object('id', sp.id, 'name', sp.name, 'cuit', sp.cuit,
                                              'iva_condition', sp.iva_condition,
                                              'foreign_tax_id', sp.foreign_tax_id))
             order by i.issue_date, sp.name, i.point_of_sale, i.number)
        from supplier_invoices i
        join suppliers sp on sp.id = i.supplier_id
       where i.tenant_id = v_tenant
         and i.status = 'posted'
         and i.issue_date >= v_from and i.issue_date < v_to), '[]'::jsonb));
end;
$$;
revoke all on function libro_iva_data(date) from public, anon;
grant execute on function libro_iva_data(date) to authenticated;

-- _sale_return_perception_split: definición de 20270204130000_fis014_reversa_percepciones_devolucion.
create or replace function public._sale_return_perception_split(p_return uuid)
returns table (sale_tax_line_id uuid, base numeric, amount numeric)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  r        sale_returns%rowtype;
  s        sales%rowtype;
  v_letter text;
  v_total  bigint;
  v_target bigint;
  v_trib   bigint := 0;
  v_ids    uuid[] := '{}';
  v_amt    bigint[] := '{}';
  v_base   bigint[] := '{}';
  v_w      bigint[];
  v_parts  bigint[];
  v_off    int;
  v_neto   bigint;
  v        record;
  -- FIS-070 >>>
  v_cum    boolean := false;
  v_rem    bigint[];
  v_rbase  bigint[];
  v_bpart  bigint[];
  v_prior  bigint[];
  v_p      bigint;
  v_left   bigint;
  -- <<< FIS-070
begin
  select * into r from sale_returns where id = p_return;
  if not found or coalesce(r.total, 0) <= 0 then
    return;
  end if;
  select * into s from sales where id = r.sale_id;
  if not found then
    return;
  end if;

  -- Tributos como los arma breakdownFromSale (importe > 0).
  for v in
    select l.id, l.kind, round(l.amount * 100)::bigint as a, round(l.base * 100)::bigint as b
      from sale_tax_lines l
     where l.sale_id = s.id and l.kind in ('perception', 'internos') and round(l.amount * 100) > 0
     order by l.created_at, l.id
  loop
    v_ids  := array_append(v_ids, case when v.kind = 'perception' then v.id end);
    v_amt  := array_append(v_amt, v.a);
    v_base := array_append(v_base, v.b);
    v_trib := v_trib + v.a;
  end loop;
  if not exists (select 1 from unnest(v_ids) x where x is not null) then
    return;
  end if;

  v_total  := round(s.total * 100)::bigint;
  v_target := round(r.total * 100)::bigint;

  -- Devolución por el total o más: la NC lleva cada tributo entero.
  if v_target >= v_total then
    return query
      select x.id, round(v_base[x.i::int] / 100.0, 2), round(v_amt[x.i::int] / 100.0, 2)
        from unnest(v_ids) with ordinality as x(id, i)
       where x.id is not null;
    return;
  end if;

  -- Letra del comprobante: la de la factura emitida (como el worker), o la de la venta.
  select d.cbte_letter into v_letter
    from fiscal_documents d
   where d.sale_id = s.id and d.origin = 'sale' and d.status not in ('cancelado', 'rechazado')
   order by d.created_at desc
   limit 1;
  v_letter := coalesce(v_letter, s.cbte_letter);

  if v_letter = 'C' then
    -- ImpTotConc 0, ImpOpEx 0, sin Iva, tributos, neto suelto = total − tributos.
    v_w := array[0::bigint, 0::bigint] || v_amt || array[v_total - v_trib];
    v_off := 2;
  elsif not exists (select 1 from sale_tax_lines l where l.sale_id = s.id and l.kind = 'iva') then
    -- Sin desglose: todo gravado al 21 %.
    v_neto := round((v_total - v_trib) / 1.21)::bigint;
    v_w := array[0::bigint, 0::bigint, v_neto, v_total - v_trib - v_neto] || v_amt || array[0::bigint];
    v_off := 4;
  else
    v_w := array[
      coalesce((select sum(round(l.base * 100))::bigint from sale_tax_lines l
                 where l.sale_id = s.id and l.kind = 'iva' and coalesce(l.arca_id, 5) = 1), 0),
      coalesce((select sum(round(l.base * 100))::bigint from sale_tax_lines l
                 where l.sale_id = s.id and l.kind = 'iva' and coalesce(l.arca_id, 5) = 2), 0)];
    v_off := 2;
    for v in
      select coalesce(l.arca_id, 5) as id, sum(round(l.base * 100))::bigint as b, sum(round(l.amount * 100))::bigint as a
        from sale_tax_lines l
       where l.sale_id = s.id and l.kind = 'iva' and coalesce(l.arca_id, 5) not in (1, 2)
       group by coalesce(l.arca_id, 5)
       order by 1
    loop
      v_w := v_w || array[v.b, v.a];
      v_off := v_off + 2;
    end loop;
    -- neto suelto = neto − Σ bases de Iva (0 en este camino).
    v_w := v_w || v_amt || array[0::bigint];
  end if;

  v_parts := _tax_allocate(v_target, v_w);
  -- FIS-070 >>>
  -- Devoluciones anteriores de la venta (mismo orden que el worker): cada una
  -- se repite sobre lo que quedaba y ésta se reparte sobre lo que queda, como
  -- scaleBreakdown(full, total, prior_credits). Sin anteriores, o si no
  -- cierran con ésta (suman más que la venta), como antes.
  select coalesce(array_agg(round(x * 100)::bigint order by o) filter (where round(x * 100) > 0), '{}')
    into v_prior
    from unnest(_sale_return_prior_totals(s.id, r.id)) with ordinality as t(x, o);
  if coalesce(array_length(v_prior, 1), 0) > 0
     and (select sum(x) from unnest(v_prior) x) + v_target <= v_total then
    v_cum := true;
    v_rem := v_w;
    v_rbase := v_base;
    foreach v_p in array v_prior || v_target loop
      select coalesce(sum(greatest(x, 0)), 0) into v_left from unnest(v_rem) x;
      if v_p >= v_left then
        v_parts := array(select greatest(x, 0) from unnest(v_rem) with ordinality as t(x, o) order by o);
      else
        v_parts := _tax_allocate(v_p, v_rem);
      end if;
      v_bpart := '{}';
      for j in 1..coalesce(array_length(v_rbase, 1), 0) loop
        v_bpart[j] := case when v_p >= v_left then v_rbase[j]
                           when v_rem[v_off + j] > 0
                             then round(v_rbase[j]::numeric * v_parts[v_off + j] / v_rem[v_off + j])::bigint
                           else 0 end;
      end loop;
      for j in 1..coalesce(array_length(v_rem, 1), 0) loop
        v_rem[j] := v_rem[j] - v_parts[j];
      end loop;
      for j in 1..coalesce(array_length(v_rbase, 1), 0) loop
        v_rbase[j] := v_rbase[j] - v_bpart[j];
      end loop;
    end loop;
  end if;
  -- <<< FIS-070

  return query
    select x.id,
           case when v_cum then round(v_bpart[x.i::int] / 100.0, 2) else -- FIS-070
           case when v_amt[x.i::int] > 0
                then round(round(v_base[x.i::int]::numeric * v_parts[v_off + x.i::int] / v_amt[x.i::int]) / 100.0, 2)
                else 0 end end, -- FIS-070 era:                 else 0 end,
           round(v_parts[v_off + x.i::int] / 100.0, 2)
      from unnest(v_ids) with ordinality as x(id, i)
     where x.id is not null;
end;
$$;
revoke all on function public._sale_return_perception_split(uuid) from public, anon, authenticated;
grant execute on function public._sale_return_perception_split(uuid) to service_role;

-- report_iva_ventas: definición de 20270204130000_fis014_reversa_percepciones_devolucion.
create or replace function report_iva_ventas(p_from date, p_to date, p_store uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if not coalesce(stock_my_role() in ('owner', 'manager'), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'invalid_period'; end if;
  if p_to - p_from > 400 then raise exception 'period_too_long'; end if;
  if p_store is not null and not user_can_access_store(p_store) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return (
    with s as (
      select s.* from sales s
       where s.tenant_id = v_tenant and s.status = 'completed'
         and (s.created_at at time zone 'America/Argentina/Buenos_Aires')::date between p_from and p_to
         and (p_store is null or s.store_id = p_store)
         and (p_store is not null or is_internal() or s.store_id = any ((select user_allowed_store_ids())::uuid[]))
    ),
    tl as (
      select l.* from sale_tax_lines l join s on s.id = l.sale_id
    ),
    -- FIS-014: reversas de percepción de las devoluciones del período (por la
    -- fecha de la devolución = la de la NC), de ventas vigentes.
    rtl as (
      select l.* from sale_return_tax_lines l
        join sale_returns r on r.id = l.return_id
        join sales sv on sv.id = l.sale_id
       where l.tenant_id = v_tenant and sv.status = 'completed'
         and (r.created_at at time zone 'America/Argentina/Buenos_Aires')::date between p_from and p_to
         and (p_store is null or sv.store_id = p_store)
         and (p_store is not null or is_internal() or sv.store_id = any ((select user_allowed_store_ids())::uuid[]))
    ),
    pl as (
      select tax, jurisdiction, base, amount, sale_id, null::uuid as return_id from tl where kind = 'perception'
      union all
      select tax, jurisdiction, base, amount, null::uuid, return_id from rtl
    )
    select jsonb_build_object(
      'from', p_from, 'to', p_to, 'store_id', p_store,
      'sales', (select count(*) from s),
      'sales_without_breakdown', (select count(*) from s where s.fiscal_snapshot = '{}'::jsonb),
      'total', (select coalesce(sum(total), 0) from s),
      'net_taxed', (select coalesce(sum(net_taxed), 0) from s),
      'net_exempt', (select coalesce(sum(net_exempt), 0) from s),
      'net_untaxed', (select coalesce(sum(net_untaxed), 0) from s),
      'iva_total', (select coalesce(sum(iva_total), 0) from s),
      'internal_total', (select coalesce(sum(internal_tax_total), 0) from s),
      'perception_total', (select coalesce(sum(perception_total), 0) from s)
                          + (select coalesce(sum(amount), 0) from rtl),
      'perception_returned', (select coalesce(sum(amount), 0) from rtl),
      'by_rate', coalesce((
        select jsonb_agg(jsonb_build_object('code', x.rate_code, 'label', r.label, 'arca_id', r.arca_id,
                                            'base', x.base, 'amount', x.amount, 'sales', x.n) order by r.sort)
          from (select rate_code, sum(base) as base, sum(amount) as amount, count(distinct sale_id) as n
                  from tl where kind = 'iva' group by rate_code) x
          join tax_iva_rates r on r.code = x.rate_code), '[]'::jsonb),
      'perceptions', coalesce((
        select jsonb_agg(jsonb_build_object('tax', x.tax, 'jurisdiction', x.jurisdiction, 'name', j.name,
                                            'base', x.base, 'amount', x.amount, 'sales', x.n,
                                            'returns', x.nr, 'returned', x.ret)
                         order by x.tax, x.jurisdiction)
          from (select tax, jurisdiction, sum(base) as base, sum(amount) as amount,
                       count(distinct sale_id) as n, count(distinct return_id) as nr,
                       coalesce(sum(amount) filter (where return_id is not null), 0) as ret
                  from pl group by tax, jurisdiction) x
          left join tax_jurisdictions j on j.code = x.jurisdiction), '[]'::jsonb),
      'by_letter', coalesce((
        select jsonb_agg(jsonb_build_object('letter', coalesce(x.cbte_letter, '-'), 'sales', x.n, 'total', x.total)
                         order by x.cbte_letter nulls last)
          from (select cbte_letter, count(*) as n, sum(total) as total from s group by cbte_letter) x), '[]'::jsonb),
      'by_store', coalesce((
        select jsonb_agg(jsonb_build_object('store_id', x.store_id, 'name', st.name, 'net_taxed', x.net,
                                            'iva', x.iva, 'perceptions', x.perc, 'total', x.total)
                         order by st.name)
          from (select u.store_id, sum(u.net) as net, sum(u.iva) as iva, sum(u.perc) as perc, -- FIS-070 era:           from (select store_id, sum(net_taxed) as net, sum(iva_total) as iva, sum(perception_total) as perc,
                       sum(u.total) as total -- FIS-070 era:                        sum(total) as total from s group by store_id) x
                  from (select store_id, net_taxed as net, iva_total as iva, perception_total as perc, total from s -- FIS-070
                        union all -- FIS-070
                        select sv.store_id, 0, 0, l.amount, 0 from rtl l join sales sv on sv.id = l.sale_id) u -- FIS-070
                 group by u.store_id) x -- FIS-070
          left join stores st on st.id = x.store_id), '[]'::jsonb))
  );
end;
$$;
revoke all on function report_iva_ventas(date, date, uuid) from public, anon;
grant execute on function report_iva_ventas(date, date, uuid) to authenticated;
