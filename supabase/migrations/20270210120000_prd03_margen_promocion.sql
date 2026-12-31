-- =============================================================================
-- 20270210120000_prd03_margen_promocion  (F9 · H56, PRD-03, ADR-284)
--
-- Margen por promoción en el reporte de rendimiento.
--
-- promotion_performance (última versión: 20261102100200_promociones_motor.sql,
-- ADR-074) devolvía uso, descuento y facturación, sin margen. Se recrea con la
-- misma firma (los grants no cambian) y suma por promo:
--
--   cost           Σ cantidad × sale_items.unit_cost (ADR-174) de las líneas
--                  alcanzadas por la promo. Regalos: el costo de lo regalado.
--   margin         neto de las líneas con costo − cost (regalo: − cost).
--   margin_pct     margin / neto de las líneas con costo × 100.
--   cost_coverage  % de líneas alcanzadas con costo guardado.
--   approx         alguna línea tiene cost_source = 'backfill' (costo del día
--                  de la migración de H161, aproximado).
--   gifts_value    valor de lista de lo regalado (promos kind = 'gift').
--
-- Líneas alcanzadas: las de la venta con sale_items.promo_discount > 0 (el
-- reparto por línea que guarda create_sale, ADR-088). Si la venta no tiene
-- ninguna (promo vieja de sales.promo_id), todas las líneas de la venta.
-- Si en una venta se apilan varias promos de descuento, cada línea se reparte
-- entre ellas según su parte del descuento de la venta (sale_items no guarda
-- el índice de p_items que usa sale_promotions.detail.lines).
-- Neto de la línea: sale_items.net_amount (sin IVA, con su parte de los
-- descuentos); si falta, subtotal − promo_discount.
--
-- Seguridad:
--   · Sólo el negocio actual (current_tenant_id()).
--   · Gating por plan server-side: tenant_has_feature_for(tenant,'promociones')
--     (OPTIONAL); sin la feature, feature_not_in_plan.
--   · El costo sólo con reports.costs (como report_profitability). Sin ese
--     permiso cost, margin, margin_pct, cost_coverage y approx vuelven null.
--
-- Espejo TS del cálculo: lib/promotions/margin.ts (promoMargin).
-- =============================================================================

create or replace function public.promotion_performance(p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $function$
declare
  v_tenant uuid := current_tenant_id();
  v_costs  boolean := coalesce(has_capability('reports.costs'), false);
  v_out    jsonb;
begin
  if v_tenant is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'promociones') then
    raise exception 'feature_not_in_plan: promociones' using errcode = 'check_violation';
  end if;

  with src as (
    select sp.promotion_id as promo_id, sp.name as promo_name, sp.kind, sp.discount, s.total,
           s.id as sale_id, sp.detail
      from sale_promotions sp
      join sales s on s.id = sp.sale_id
     where sp.tenant_id = v_tenant
       and s.tenant_id = v_tenant
       and s.status = 'completed'
       and s.created_at >= p_from and s.created_at < p_to
    union all
    select s.promo_id, coalesce(s.promo_name, '(promo)'), 'discount', s.promo_discount, s.total, s.id,
           '{}'::jsonb
      from sales s
     where s.tenant_id = v_tenant
       and s.status = 'completed'
       and s.promo_id is not null
       and s.created_at >= p_from and s.created_at < p_to
       and not exists (select 1 from sale_promotions x where x.sale_id = s.id)
  ),
  agg as (
    select promo_id,
           max(promo_name) as promo_name,
           max(kind) as kind,
           count(distinct sale_id)::int as count,
           coalesce(sum(discount), 0) as total_discount,
           coalesce(sum(total), 0) as total_sold,
           coalesce(sum(discount) filter (where kind = 'gift'), 0) as gifts_value
      from src
     group by promo_id
  ),
  -- Descuento de cada venta (para repartir las líneas entre promos apiladas).
  dsale as (
    select sale_id, sum(discount) as disc_sum, count(*) as n
      from src
     where kind = 'discount'
     group by sale_id
  ),
  dweight as (
    select s.promo_id, s.sale_id,
           case when d.disc_sum > 0 then s.discount / d.disc_sum else 1.0 / d.n end as w
      from src s
      join dsale d on d.sale_id = s.sale_id
     where s.kind = 'discount'
  ),
  sale_lines as (
    select si.sale_id, si.quantity, si.unit_cost, si.cost_source,
           coalesce(si.promo_discount, 0) > 0 as hit,
           coalesce(si.net_amount, si.subtotal - coalesce(si.promo_discount, 0)) as net
      from sale_items si
     where si.tenant_id = v_tenant
       and si.sale_id in (select sale_id from dsale)
  ),
  hit_lines as (
    select l.*
      from sale_lines l
     where l.hit
        or not exists (select 1 from sale_lines h where h.sale_id = l.sale_id and h.hit)
  ),
  dcost as (
    select dw.promo_id,
           count(*) as lines,
           count(*) filter (where l.unit_cost is not null) as lines_cov,
           coalesce(sum(dw.w * l.net) filter (where l.unit_cost is not null), 0) as net_cov,
           coalesce(sum(dw.w * l.quantity * l.unit_cost) filter (where l.unit_cost is not null), 0) as cost,
           coalesce(bool_or(l.cost_source = 'backfill'), false) as approx
      from dweight dw
      join hit_lines l on l.sale_id = dw.sale_id
     group by dw.promo_id
  ),
  -- Regalos: el costo de lo regalado (renglón de ese producto en la venta).
  gifts as (
    select g.promo_id,
           coalesce((g.detail ->> 'quantity')::numeric, 0) as qty,
           (select si.unit_cost from sale_items si
             where si.sale_id = g.sale_id and si.tenant_id = v_tenant
               and si.product_id::text = g.detail ->> 'product_id'
             order by si.unit_price asc, (si.unit_cost is null)
             limit 1) as unit_cost,
           (select bool_or(si.cost_source = 'backfill') from sale_items si
             where si.sale_id = g.sale_id and si.tenant_id = v_tenant
               and si.product_id::text = g.detail ->> 'product_id') as approx
      from src g
     where g.kind = 'gift'
  ),
  gcost as (
    select promo_id,
           count(*) as lines,
           count(*) filter (where unit_cost is not null) as lines_cov,
           coalesce(sum(qty * unit_cost) filter (where unit_cost is not null), 0) as cost,
           coalesce(bool_or(approx), false) as approx
      from gifts
     group by promo_id
  ),
  rowsx as (
    select a.*,
           coalesce(dc.lines, 0) + coalesce(gc.lines, 0) as lines,
           coalesce(dc.lines_cov, 0) + coalesce(gc.lines_cov, 0) as lines_cov,
           coalesce(dc.net_cov, 0) as net_cov,
           round(coalesce(dc.cost, 0) + coalesce(gc.cost, 0), 2) as cost,
           round(coalesce(dc.net_cov, 0) - coalesce(dc.cost, 0) - coalesce(gc.cost, 0), 2) as margin,
           coalesce(dc.approx, false) or coalesce(gc.approx, false) as approx
      from agg a
      left join dcost dc on dc.promo_id is not distinct from a.promo_id
      left join gcost gc on gc.promo_id is not distinct from a.promo_id
  )
  select jsonb_build_object(
    'costs_visible', v_costs,
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'promo_id', promo_id, 'promo_name', promo_name, 'kind', kind, 'count', count,
        'total_discount', total_discount, 'total_sold', total_sold,
        'gifts_value', gifts_value,
        'cost', case when v_costs then cost end,
        'margin', case when v_costs then margin end,
        'margin_pct', case when v_costs and net_cov > 0 then round(margin / net_cov * 100, 1) end,
        'cost_coverage', case when v_costs and lines > 0 then round(lines_cov::numeric / lines * 100, 1) end,
        'approx', case when v_costs then approx end
      ) order by total_discount desc)
      from rowsx
    ), '[]'::jsonb),
    'count', coalesce((select count(distinct sale_id) from src), 0),
    'total_discount', coalesce((select sum(total_discount) from agg where kind = 'discount'), 0),
    'total_sold', coalesce((select sum(t.total) from (select distinct sale_id, total from src) t), 0),
    'gifts_value', coalesce((select sum(gifts_value) from agg), 0),
    'total_cost', case when v_costs then coalesce((select sum(cost) from rowsx), 0) end,
    'total_margin', case when v_costs then coalesce((select sum(margin) from rowsx), 0) end,
    'margin_pct', case when v_costs then (select case when sum(net_cov) > 0 then round(sum(margin) / sum(net_cov) * 100, 1) end from rowsx) end,
    'cost_coverage', case when v_costs then (select case when sum(lines) > 0 then round(sum(lines_cov)::numeric / sum(lines) * 100, 1) end from rowsx) end,
    'approx', case when v_costs then coalesce((select bool_or(approx) from rowsx), false) end
  ) into v_out;

  return v_out;
end;
$function$;
revoke all on function public.promotion_performance(timestamptz, timestamptz) from public, anon;
grant execute on function public.promotion_performance(timestamptz, timestamptz) to authenticated;
