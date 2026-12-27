-- =============================================================================
-- 20270202160000_sec49d_reports_foreign_store  (SEC-49d · ADR-212)
--
-- El barrido de superficie (ADR-209, fase 3: ownerA con IDs del negocio B)
-- veía `data` en sales_report y los cinco gastro_*_report con un local de B:
-- ceros y listas vacías. No es fuga (todo filtra por current_tenant_id()),
-- pero el guard no corría siempre:
--
--   report_store_filter(p_store_id) (20261015200000) ya levanta 'forbidden'
--   (42501) con una sucursal ajena o no permitida, pero los reportes lo leen
--   en un CTE `f` que sólo se cruza con las filas del negocio
--   (`sales cross join f`, `table_orders cross join f`, ...). Sin filas que
--   filtrar el planner nunca evalúa `f` y el reporte devuelve la forma vacía;
--   con filas, devuelve forbidden. La respuesta dependía de los datos.
--
-- Ahora cada reporte, copia exacta de su última definición, lee `f` también
-- en el select final (`... from f`): report_store_filter corre siempre antes
-- de armar el resultado. `f` tiene una sola fila, así que el resultado con
-- una sucursal propia o sin sucursal no cambia.
--
-- Se eligió forbidden y no null (ADR-210 usó null para owner_dashboard_stats)
-- porque es el contrato que ya documentaba report_store_filter y que prueba
-- tests/integration/rls-reportes-sucursal.test.ts, y porque los llamadores
-- (modules/reports/api.ts) tiran el error a TanStack Query, que deja `data`
-- undefined; con null, `data as SalesReport` llegaría a la UI como null.
--
-- Efecto lateral asumido: sin negocio en el JWT (current_tenant_id() null)
-- los reportes levantan 'no_tenant' (el contrato de report_store_filter) en
-- vez de devolver ceros. El único llamador sin sucursal que ignora el error
-- es la tarjeta "Ventas de hoy" de app/(app)/dashboard, que ya muestra 0.
--
-- Sin cambios: language sql, STABLE, SECURITY DEFINER, search_path y grants
-- (grants.expected.json no cambia). mark_comanda_printed y
-- mark_delivery_comanda_printed no se tocan: su UPDATE filtra por el negocio
-- del miembro (_dining_assert_member) y con IDs ajenos marca 0 filas.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- B) sales_report (copia de 20261109900000)
-- -----------------------------------------------------------------------------
create or replace function sales_report(
  p_from        timestamptz,
  p_to          timestamptz,
  p_store_id    uuid default null,
  p_method      text default null,
  p_category_id uuid default null
)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with f as (
    select report_store_filter(p_store_id) as ids
  ),
  cats as (
    -- Categoría elegida y sus hijas (dos niveles, F6 · H10b), del negocio.
    select c.id
      from categories c
     where p_category_id is not null
       and c.tenant_id = current_tenant_id()
       and (c.id = p_category_id or c.parent_id = p_category_id)
  ),
  base as (
    select sa.id, sa.total, sa.created_at, sa.created_by, sa.customer_id
      from sales sa
      cross join f
     where sa.status = 'completed'
       and sa.tenant_id = current_tenant_id()
       and sa.created_at >= p_from
       and sa.created_at < p_to
       and (f.ids is null or sa.store_id = any (f.ids))
  ),
  scoped as (
    select b.*,
           case when p_category_id is null then b.total
                else coalesce((
                  select sum(si.subtotal)
                    from sale_items si
                    join products pr on pr.id = si.product_id
                   where si.sale_id = b.id
                     and pr.category_id in (select id from cats)
                ), 0)
           end as cat_amount,
           case when p_method is null then 1::numeric
                -- Ojo: least() ignora NULL; sin cobros en el medio la parte es 0.
                else coalesce((
                  select case when coalesce(sum(p.amount), 0) <= 0 then 0::numeric
                              else least(1::numeric,
                                         coalesce(sum(p.amount) filter (where p.method = p_method), 0)
                                         / sum(p.amount))
                         end
                    from payments p
                   where p.sale_id = b.id
                ), 0)
           end as method_share
      from base b
  ),
  s as (
    select sc.id, sc.created_at, sc.created_by, sc.customer_id, sc.total as sale_total,
           round(sc.cat_amount * sc.method_share, 2) as total
      from scoped sc
     where (p_category_id is null or sc.cat_amount > 0)
       and (p_method is null or sc.method_share > 0)
  )
  select jsonb_build_object(
    'total', coalesce((select sum(total) from s), 0),
    'count', (select count(*) from s),
    'by_day', coalesce((
      select jsonb_agg(x) from (
        select to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day,
               sum(total) as total, count(*) as count
        from s group by 1 order by 1
      ) x), '[]'::jsonb),
    'by_method', coalesce((
      select jsonb_agg(x) from (
        select p.method,
               round(sum(p.amount * case when s.sale_total > 0 and p_category_id is not null
                                         then s.total / s.sale_total
                                         else 1 end), 2) as total
        from payments p join s on s.id = p.sale_id
        where p_method is null or p.method = p_method
        group by p.method order by 2 desc
      ) x), '[]'::jsonb),
    'by_category', coalesce((
      select jsonb_agg(x) from (
        select coalesce(c.name, 'Sin categoría') as category,
               sum(si.subtotal) as total, sum(si.quantity) as qty
        from sale_items si
        join s on s.id = si.sale_id
        left join products pr on pr.id = si.product_id
        left join categories c on c.id = pr.category_id
        where p_category_id is null or pr.category_id in (select id from cats)
        group by 1 order by 2 desc
      ) x), '[]'::jsonb),
    'by_user', coalesce((
      select jsonb_agg(x) from (
        select coalesce(u.full_name, u.email, 'N/D') as cashier,
               sum(s.total) as total, count(*) as count
        from s left join users u on u.id = s.created_by
        group by 1 order by 2 desc
      ) x), '[]'::jsonb),
    'by_product', coalesce((
      select jsonb_agg(x) from (
        select coalesce(si.product_name, 'N/D') as product,
               sum(si.subtotal) as total, sum(si.quantity) as qty
        from sale_items si
        join s on s.id = si.sale_id
        left join products pr on pr.id = si.product_id
        where p_category_id is null or pr.category_id in (select id from cats)
        group by 1 order by 2 desc limit 15
      ) x), '[]'::jsonb),
    'by_customer', coalesce((
      select jsonb_agg(x) from (
        select cu.name as customer, sum(s.total) as total, count(*) as count
        from s join customers cu on cu.id = s.customer_id
        group by 1 order by 2 desc limit 15
      ) x), '[]'::jsonb)
  )
  -- SEC-49d: leer f siempre corre report_store_filter (forbidden con una
  -- sucursal ajena o no permitida, aunque no haya filas que filtrar).
  from f;
$$;

revoke all on function sales_report(timestamptz, timestamptz, uuid, text, uuid) from public, anon;
grant execute on function sales_report(timestamptz, timestamptz, uuid, text, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- C) gastro_tables_report (copia de 20261015200000)
-- -----------------------------------------------------------------------------
create or replace function gastro_tables_report(
  p_from     timestamptz,
  p_to       timestamptz,
  p_store_id uuid default null
)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with f as (
    select report_store_filter(p_store_id) as ids
  ),
  o as (
    select o.id,
           o.table_id,
           coalesce(dt.waiter_user_id, o.opened_by) as waiter_id,
           dt.label   as table_label,
           dt.area_id,
           da.name    as area_name,
           s.total    as sale_total
    from table_orders o
    cross join f
    join sales s
      on s.id = o.sale_id
     and s.tenant_id = current_tenant_id()
     and s.status = 'completed'
    left join dining_tables dt on dt.id = o.table_id and dt.tenant_id = current_tenant_id()
    left join dining_areas  da on da.id = dt.area_id and da.tenant_id = current_tenant_id()
    where o.tenant_id = current_tenant_id()
      and o.status = 'cobrada'
      and o.sale_id is not null
      and s.created_at >= p_from
      and s.created_at <  p_to
      and (f.ids is null or s.store_id = any (f.ids))
  )
  select jsonb_build_object(
    'total', coalesce((select sum(sale_total) from o), 0),
    'orders', (select count(*) from o),
    'avg_ticket', case when (select count(*) from o) > 0
                       then round((select sum(sale_total) from o)::numeric
                                  / (select count(*) from o), 2)
                       else 0 end,
    'by_area', coalesce((
      select jsonb_agg(x) from (
        select coalesce(area_name, 'Sin salón') as area,
               sum(sale_total) as total,
               count(*)        as orders,
               round((sum(sale_total) / count(*))::numeric, 2) as avg_ticket
        from o group by 1 order by 2 desc
      ) x), '[]'::jsonb),
    'by_table', coalesce((
      select jsonb_agg(x) from (
        select coalesce(table_label, 'Sin mesa') as table_label,
               coalesce(area_name, 'Sin salón')  as area,
               sum(sale_total) as total,
               count(*)        as orders,
               round((sum(sale_total) / count(*))::numeric, 2) as avg_ticket
        from o group by 1, 2 order by 3 desc
      ) x), '[]'::jsonb),
    'by_waiter', coalesce((
      select jsonb_agg(x) from (
        select coalesce(u.full_name, u.email, 'Sin mozo') as waiter,
               sum(o.sale_total) as total,
               count(*)          as orders,
               round((sum(o.sale_total) / count(*))::numeric, 2) as avg_ticket
        from o left join users u on u.id = o.waiter_id
        group by 1 order by 2 desc
      ) x), '[]'::jsonb)
  )
  -- SEC-49d: leer f siempre corre report_store_filter (forbidden con una
  -- sucursal ajena o no permitida, aunque no haya filas que filtrar).
  from f;
$$;
revoke all on function gastro_tables_report(timestamptz, timestamptz, uuid) from public, anon;
grant execute on function gastro_tables_report(timestamptz, timestamptz, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- D) gastro_kitchen_report (copia de 20261015200000)
-- -----------------------------------------------------------------------------
create or replace function gastro_kitchen_report(
  p_from     timestamptz,
  p_to       timestamptz,
  p_store_id uuid default null
)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with f as (
    select report_store_filter(p_store_id) as ids
  ),
  k as (
    select coalesce(nullif(btrim(i.station), ''), 'Sin estación') as station,
           extract(epoch from (i.kds_ready_at - i.created_at))::numeric as secs
    from table_order_items i
    cross join f
    where i.tenant_id = current_tenant_id()
      and i.kds_ready_at is not null
      and i.created_at >= p_from
      and i.created_at <  p_to
      and (
        f.ids is null
        or exists (
          select 1 from table_orders o
          join sales s on s.id = o.sale_id and s.tenant_id = current_tenant_id()
          where o.id = i.order_id and s.store_id = any (f.ids)
        )
      )
    union all
    select coalesce(nullif(btrim(di.station), ''), 'Sin estación') as station,
           extract(epoch from (di.kds_ready_at - di.created_at))::numeric as secs
    from delivery_order_items di
    cross join f
    where di.tenant_id = current_tenant_id()
      and di.kds_ready_at is not null
      and di.created_at >= p_from
      and di.created_at <  p_to
      and (
        f.ids is null
        or exists (
          select 1 from delivery_orders d
          join sales s on s.id = d.sale_id and s.tenant_id = current_tenant_id()
          where d.id = di.order_id and s.store_id = any (f.ids)
        )
      )
  ),
  -- Sólo tiempos no negativos (defensa: relojes / ediciones manuales raras).
  kk as (select station, secs from k where secs >= 0)
  select jsonb_build_object(
    'items', (select count(*) from kk),
    'avg_seconds', coalesce((select round(avg(secs), 0) from kk), 0),
    'min_seconds', coalesce((select round(min(secs), 0) from kk), 0),
    'max_seconds', coalesce((select round(max(secs), 0) from kk), 0),
    'by_station', coalesce((
      select jsonb_agg(x) from (
        select station,
               count(*)            as items,
               round(avg(secs), 0) as avg_seconds,
               round(min(secs), 0) as min_seconds,
               round(max(secs), 0) as max_seconds
        from kk group by 1 order by 3 desc
      ) x), '[]'::jsonb)
  )
  -- SEC-49d: leer f siempre corre report_store_filter (forbidden con una
  -- sucursal ajena o no permitida, aunque no haya filas que filtrar).
  from f;
$$;
revoke all on function gastro_kitchen_report(timestamptz, timestamptz, uuid) from public, anon;
grant execute on function gastro_kitchen_report(timestamptz, timestamptz, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- E) gastro_delivery_report (copia de 20261015200000)
-- -----------------------------------------------------------------------------
create or replace function gastro_delivery_report(
  p_from     timestamptz,
  p_to       timestamptz,
  p_store_id uuid default null
)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with f as (
    select report_store_filter(p_store_id) as ids
  ),
  d as (
    select d.id,
           d.channel,
           d.order_type,
           d.zone_id,
           dz.name as zone_name,
           coalesce(d.delivery_fee, 0) as delivery_fee,
           s.total as sale_total
    from delivery_orders d
    cross join f
    join sales s
      on s.id = d.sale_id
     and s.tenant_id = current_tenant_id()
     and s.status = 'completed'
    left join delivery_zones dz on dz.id = d.zone_id and dz.tenant_id = current_tenant_id()
    where d.tenant_id = current_tenant_id()
      and d.sale_id is not null
      and d.deleted_at is null
      and s.created_at >= p_from
      and s.created_at <  p_to
      and (f.ids is null or s.store_id = any (f.ids))
  )
  select jsonb_build_object(
    'orders', (select count(*) from d),
    'total', coalesce((select sum(sale_total) from d), 0),
    'delivery_fees', coalesce((select sum(delivery_fee) from d), 0),
    'avg_ticket', case when (select count(*) from d) > 0
                       then round((select sum(sale_total) from d)::numeric
                                  / (select count(*) from d), 2)
                       else 0 end,
    'by_channel', coalesce((
      select jsonb_agg(x) from (
        select channel,
               count(*)            as orders,
               sum(sale_total)     as total,
               sum(delivery_fee)   as delivery_fees,
               round((sum(sale_total) / count(*))::numeric, 2) as avg_ticket
        from d group by 1 order by 3 desc
      ) x), '[]'::jsonb),
    'by_zone', coalesce((
      select jsonb_agg(x) from (
        select coalesce(zone_name, 'Sin zona') as zone,
               count(*)            as orders,
               sum(sale_total)     as total,
               sum(delivery_fee)   as delivery_fees,
               round((sum(sale_total) / count(*))::numeric, 2) as avg_ticket
        from d group by 1 order by 3 desc
      ) x), '[]'::jsonb),
    'by_type', coalesce((
      select jsonb_agg(x) from (
        select order_type,
               count(*)        as orders,
               sum(sale_total) as total
        from d group by 1 order by 3 desc
      ) x), '[]'::jsonb)
  )
  -- SEC-49d: leer f siempre corre report_store_filter (forbidden con una
  -- sucursal ajena o no permitida, aunque no haya filas que filtrar).
  from f;
$$;
revoke all on function gastro_delivery_report(timestamptz, timestamptz, uuid) from public, anon;
grant execute on function gastro_delivery_report(timestamptz, timestamptz, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- F) gastro_top_items_report (copia de 20261015200000)
-- -----------------------------------------------------------------------------
create or replace function gastro_top_items_report(
  p_from     timestamptz,
  p_to       timestamptz,
  p_store_id uuid default null
)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with f as (
    select report_store_filter(p_store_id) as ids
  ),
  rc as (
    -- Costo unitario del plato según su receta (por producto).
    select product_id,
           sum(coalesce(qty, 0) * coalesce(unit_cost, 0)) as unit_cost
    from product_recipes
    where tenant_id = current_tenant_id()
    group by product_id
  ),
  li as (
    select coalesce(nullif(btrim(i.name), ''), 'Ítem')           as name,
           coalesce(nullif(btrim(i.station), ''), 'Sin estación') as station,
           greatest(coalesce(i.course, 1), 1)                     as course,
           coalesce(i.qty, 0)                                     as qty,
           coalesce(i.qty, 0) * coalesce(i.unit_price, 0)         as amount,
           coalesce(i.qty, 0) * coalesce(rc.unit_cost, 0)         as cost
    from table_order_items i
    cross join f
    left join rc on rc.product_id = i.product_id
    where i.tenant_id = current_tenant_id()
      and i.created_at >= p_from
      and i.created_at <  p_to
      and (
        f.ids is null
        or exists (
          select 1 from table_orders o
          join sales s on s.id = o.sale_id and s.tenant_id = current_tenant_id()
          where o.id = i.order_id and s.store_id = any (f.ids)
        )
      )
    union all
    select coalesce(nullif(btrim(di.name), ''), 'Ítem')           as name,
           coalesce(nullif(btrim(di.station), ''), 'Sin estación') as station,
           greatest(coalesce(di.course, 1), 1)                     as course,
           coalesce(di.qty, 0)                                     as qty,
           coalesce(di.qty, 0) * coalesce(di.unit_price, 0)        as amount,
           coalesce(di.qty, 0) * coalesce(rc.unit_cost, 0)         as cost
    from delivery_order_items di
    cross join f
    left join rc on rc.product_id = di.product_id
    where di.tenant_id = current_tenant_id()
      and di.created_at >= p_from
      and di.created_at <  p_to
      and (
        f.ids is null
        or exists (
          select 1 from delivery_orders d
          join sales s on s.id = d.sale_id and s.tenant_id = current_tenant_id()
          where d.id = di.order_id and s.store_id = any (f.ids)
        )
      )
  )
  select jsonb_build_object(
    'top', coalesce((
      select jsonb_agg(x) from (
        select name,
               sum(qty)              as qty,
               sum(amount)           as total,
               sum(cost)             as cost,
               sum(amount) - sum(cost) as margin
        from li group by 1 order by 2 desc limit 20
      ) x), '[]'::jsonb),
    'by_station', coalesce((
      select jsonb_agg(x) from (
        select station, sum(qty) as qty, sum(amount) as total
        from li group by 1 order by 2 desc
      ) x), '[]'::jsonb),
    'by_course', coalesce((
      select jsonb_agg(x) from (
        select course, sum(qty) as qty, sum(amount) as total
        from li group by 1 order by 1 asc
      ) x), '[]'::jsonb)
  )
  -- SEC-49d: leer f siempre corre report_store_filter (forbidden con una
  -- sucursal ajena o no permitida, aunque no haya filas que filtrar).
  from f;
$$;
revoke all on function gastro_top_items_report(timestamptz, timestamptz, uuid) from public, anon;
grant execute on function gastro_top_items_report(timestamptz, timestamptz, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- G) gastro_turnover_report (copia de 20261109600000)
-- -----------------------------------------------------------------------------
create or replace function gastro_turnover_report(
  p_from     timestamptz,
  p_to       timestamptz,
  p_store_id uuid default null
)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with f as (
    select report_store_filter(p_store_id) as ids
  ),
  o as (
    select o.id,
           coalesce(o.parent_order_id, o.id) as visit_id, -- ADR-097
           coalesce(o.waiter_user_id, o.opened_by) as waiter_id,
           dt.label as table_label,
           da.name  as area_name,
           s.total  as sale_total,
           coalesce(s.tip_amount, 0) as tip,
           greatest(extract(epoch from (coalesce(o.closed_at, s.created_at) - o.opened_at)), 0) / 60.0
             as seated_min,
           (select greatest(extract(epoch from (min(i.created_at) - o.opened_at)), 0) / 60.0
              from table_order_items i
             where i.order_id = o.id and i.tenant_id = current_tenant_id()) as first_item_min,
           case when o.bill_requested_at is not null
                then greatest(extract(epoch from (coalesce(o.closed_at, s.created_at)
                                                  - o.bill_requested_at)), 0) / 60.0
           end as bill_to_close_min
    from table_orders o
    cross join f
    join sales s
      on s.id = o.sale_id
     and s.tenant_id = current_tenant_id()
     and s.status = 'completed'
    left join dining_tables dt on dt.id = o.table_id and dt.tenant_id = current_tenant_id()
    left join dining_areas  da on da.id = dt.area_id and da.tenant_id = current_tenant_id()
    where o.tenant_id = current_tenant_id()
      and o.status = 'cobrada'
      and o.sale_id is not null
      and s.created_at >= p_from
      and s.created_at <  p_to
      and (f.ids is null or s.store_id = any (f.ids))
  )
  select jsonb_build_object(
    'orders', (select count(distinct visit_id) from o),
    'avg_seated_min', coalesce((select round(avg(seated_min)::numeric, 1) from o), 0),
    'avg_first_item_min', coalesce((select round(avg(first_item_min)::numeric, 1) from o), 0),
    'avg_bill_to_close_min', coalesce((select round(avg(bill_to_close_min)::numeric, 1) from o), 0),
    'tips_total', coalesce((select sum(tip) from o), 0),
    'by_table', coalesce((
      select jsonb_agg(x) from (
        select coalesce(table_label, 'Sin mesa') as table_label,
               coalesce(area_name, 'Sin salón')  as area,
               count(distinct visit_id) as orders,
               round(avg(seated_min)::numeric, 1)        as avg_seated_min,
               round(avg(first_item_min)::numeric, 1)    as avg_first_item_min,
               round(avg(bill_to_close_min)::numeric, 1) as avg_bill_to_close_min
        from o group by 1, 2 order by 3 desc, 1
      ) x), '[]'::jsonb),
    'by_waiter', coalesce((
      select jsonb_agg(x) from (
        select coalesce(u.full_name, u.email, 'Sin mozo') as waiter,
               count(distinct o.visit_id) as orders,
               sum(o.sale_total) as total,
               sum(o.tip)        as tips,
               round(avg(o.seated_min)::numeric, 1) as avg_seated_min
        from o left join users u on u.id = o.waiter_id
        group by 1 order by 3 desc
      ) x), '[]'::jsonb)
  )
  -- SEC-49d: leer f siempre corre report_store_filter (forbidden con una
  -- sucursal ajena o no permitida, aunque no haya filas que filtrar).
  from f;
$$;
revoke all on function gastro_turnover_report(timestamptz, timestamptz, uuid) from public, anon;
grant execute on function gastro_turnover_report(timestamptz, timestamptz, uuid) to authenticated;
