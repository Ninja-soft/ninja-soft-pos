-- =============================================================================
-- 20270217120000_log06_costo_envio  (LOG-06 · ADR-326 · H124 / F19)
--
-- Reporte de costo de envío: lo que se le cobró al cliente contra lo que cobra
-- la logística, por logística y sucursal, en un período.
--
--   * Lo cobrado: el renglón "Envío" de la venta enganchada al envío
--     (sale_items sin producto, product_name = 'Envío', ADR-146 / ADR-149 L0),
--     sólo de ventas completadas. Si una venta tiene varios envíos, el cobro
--     va una sola vez, al primero (por alta); los demás cuentan 0.
--   * Lo que cobra la logística: shipments.quoted_cost (la cotización elegida
--     que se guardó al dar de alta) o, si falta, quote ->> 'cost'. No se llama
--     a ninguna API de carrier.
--   * Qué envíos entran: del negocio, sin baja lógica, creados en
--     [p_from, p_to), fuera de draft, quoted, cancelled y error (nunca se
--     entregaron a la logística; mismo criterio que el manifiesto, ADR-325).
--
-- SECURITY INVOKER: corre con la RLS del que llama (shipments_select acota
-- negocio y sucursales permitidas; sales y sale_items, lo suyo). Además filtra
-- tenant_id = current_tenant_id() y, con p_store, report_store_filter exige
-- que la sucursal sea del negocio y del usuario. Dueño o encargado (montos del
-- negocio, como payment_fees_report) y gateado por la feature `envios`.
-- Sólo lectura: sin auditoría.
--
-- Funciones nuevas (ninguna recreada): shipping_cost_report.
-- =============================================================================

create or replace function shipping_cost_report(
  p_from  timestamptz,
  p_to    timestamptz,
  p_store uuid default null
)
returns table (
  provider_key   text,
  provider_name  text,
  store_id       uuid,
  store_name     text,
  shipments      integer,
  charged        numeric,
  carrier_cost   numeric,
  difference     numeric,
  without_charge integer,
  without_cost   integer
)
language plpgsql
stable
security invoker
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_tenant uuid := (select current_tenant_id());
  v_stores uuid[];
begin
  if v_tenant is null then
    raise exception 'no_tenant';
  end if;
  if coalesce(member_role_in(v_tenant), '') not in ('owner', 'manager') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'envios') then
    raise exception 'feature_not_in_plan: envios' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'invalid_range' using errcode = '22023';
  end if;
  if p_to - p_from > interval '367 days' then
    raise exception 'range_too_long' using errcode = '22023';
  end if;
  v_stores := report_store_filter(p_store);

  return query
  with sh as (
    select s.id, s.provider_key, s.store_id, s.sale_id, s.created_at,
           coalesce(
             s.quoted_cost,
             case when coalesce(s.quote ->> 'cost', '') ~ '^[0-9]+(\.[0-9]+)?$'
                  then (s.quote ->> 'cost')::numeric end
           ) as cost
      from shipments s
     where s.tenant_id = v_tenant
       and s.deleted_at is null
       and s.status not in ('draft', 'quoted', 'cancelled', 'error')
       and s.created_at >= p_from
       and s.created_at < p_to
       and (v_stores is null or s.store_id = any (v_stores))
  ), fee as (
    -- Lo cobrado al cliente: el renglón "Envío" de la venta (ADR-146).
    select si.sale_id, sum(si.subtotal) as amount
      from sale_items si
      join sales sa on sa.id = si.sale_id
     where si.tenant_id = v_tenant
       and sa.tenant_id = v_tenant
       and sa.status = 'completed'
       and si.product_id is null
       and si.product_name = 'Envío'
       and si.sale_id in (select x.sale_id from sh x where x.sale_id is not null)
     group by si.sale_id
  ), firsts as (
    -- El envío que lleva el cobro de la venta: el primero activo (por alta).
    select distinct on (s2.sale_id) s2.sale_id, s2.id
      from shipments s2
     where s2.tenant_id = v_tenant
       and s2.sale_id in (select f.sale_id from fee f)
       and s2.deleted_at is null
       and s2.status not in ('draft', 'quoted', 'cancelled', 'error')
     order by s2.sale_id, s2.created_at, s2.id
  ), r as (
    select sh.provider_key, sh.store_id, sh.cost,
           case when f.sale_id is null then null
                when fi.id is not null then f.amount
                else 0::numeric end as charge
      from sh
      left join fee f on f.sale_id = sh.sale_id
      left join firsts fi on fi.id = sh.id
  )
  select r.provider_key,
         coalesce(sp.name, r.provider_key, 'Sin logística')::text,
         r.store_id,
         st.name::text,
         count(*)::int,
         coalesce(sum(r.charge), 0)::numeric,
         coalesce(sum(r.cost), 0)::numeric,
         (coalesce(sum(r.charge), 0) - coalesce(sum(r.cost), 0))::numeric,
         (count(*) filter (where r.charge is null))::int,
         (count(*) filter (where r.cost is null))::int
    from r
    left join shipping_providers sp on sp.key = r.provider_key
    left join stores st on st.id = r.store_id
   group by r.provider_key, sp.name, r.store_id, st.name
   order by st.name nulls last, coalesce(sp.name, r.provider_key) nulls last;
end;
$$;

comment on function shipping_cost_report(timestamptz, timestamptz, uuid) is
  'LOG-06 (ADR-326): cobrado al cliente (renglón Envío de la venta) contra costo de la logística (quoted_cost) por logística y sucursal. SECURITY INVOKER, dueño o encargado, feature envios.';

revoke all on function shipping_cost_report(timestamptz, timestamptz, uuid) from public, anon;
grant execute on function shipping_cost_report(timestamptz, timestamptz, uuid) to authenticated;
