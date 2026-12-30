-- =============================================================================
-- 20270208180000_prd72_reportes_dia_local  (PRD-72 · ADR-264)
--
-- sales_report.by_day agrupaba con `date_trunc('day', created_at)` sobre
-- timestamptz. La sesión de la base corre en UTC, así que las ventas de 21:00 a
-- 24:00 de Argentina caían en el día siguiente (y el gráfico "Evolución de
-- ventas" no coincidía con "Comparativo de sucursales", que ya usaba el día
-- local). Ahora el día es `(created_at at time zone
-- 'America/Argentina/Buenos_Aires')::date`, la misma zona fija que usa todo el
-- sistema (no hay zona horaria por negocio).
--
-- Mismo problema y misma corrección en internal_tenant_360 (ficha 360 del panel
-- interno): "ventas de hoy" contaba desde las 00:00 UTC (21:00 de Argentina del
-- día anterior) y se reiniciaba a las 21:00. Ahora "hoy" empieza a las 00:00 de
-- Argentina, como ai__period_start y owner_dashboard_stats.
--
-- Auditoría (definiciones vigentes) sin cambios porque ya usan el día local o no
-- agrupan por fecha: branch_compare_report, owner_dashboard_stats (by_hour),
-- report_profitability, report_dead_stock, ai_sales_summary, customer_360_*,
-- staff_productivity y gastro_*_report (no agrupan por día ni hora). La fecha
-- fiscal (report_iva_ventas, libro_iva_data, cbte_fch de ARCA) ya usa el día
-- de Argentina y no se toca.
--
-- Cada función es copia exacta de su última definición; las líneas cambiadas
-- llevan "-- PRD-72" y la original queda en "-- PRD-72 era:" (lo verifica
-- tests/unit/prd72Migration.test.ts). Sin cambios de firma, lenguaje,
-- volatilidad, SECURITY DEFINER, search_path ni grants.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) sales_report (copia de 20270202160000_sec49d_reports_foreign_store)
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
        -- PRD-72 era: select to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day,
        select to_char((created_at at time zone 'America/Argentina/Buenos_Aires')::date, 'YYYY-MM-DD') as day,  -- PRD-72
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
-- B) internal_tenant_360 (copia de 20261107100200_ficha_360_negocio)
-- -----------------------------------------------------------------------------
create or replace function internal_tenant_360(p_tenant uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_out      jsonb;
  v_errors   jsonb := '[]'::jsonb;
  v_part     jsonb;
  v_wh_7d    integer := 0;
  v_fiscal   integer := 0;
begin
  if not internal_scope() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not exists (select 1 from tenants where id = p_tenant) then
    raise exception 'tenant_not_found';
  end if;

  select jsonb_build_object(
    'members', (
      select jsonb_build_object(
        'total', count(*),
        'active', count(*) filter (where tu.status = 'active'),
        'suspended', count(*) filter (where tu.status = 'suspended'),
        'inactive', count(*) filter (where tu.status = 'inactive'),
        'owners', count(*) filter (where tu.role = 'owner' and tu.status = 'active'),
        'managers', count(*) filter (where tu.role = 'manager' and tu.status = 'active'),
        'cashiers', count(*) filter (where tu.role = 'cashier' and tu.status = 'active'),
        'viewers', count(*) filter (where tu.role = 'viewer' and tu.status = 'active'),
        'last_login_at', max(au.last_sign_in_at))
        from tenant_users tu
        left join auth.users au on au.id = tu.user_id
       where tu.tenant_id = p_tenant),
    'stores', (select count(*) from stores s
                where s.tenant_id = p_tenant and s.deleted_at is null and s.is_active),
    'registers', (select count(*) from cash_registers c
                   where c.tenant_id = p_tenant and c.is_active),
    'products', (select count(*) from products p
                  where p.tenant_id = p_tenant and p.deleted_at is null and p.is_active),
    'sales', (
      select jsonb_build_object(
        -- PRD-72 era: 'today_count', count(*) filter (where sa.created_at >= date_trunc('day', now())),
        'today_count', count(*) filter (where sa.created_at >= (date_trunc('day', now() at time zone 'America/Argentina/Buenos_Aires') at time zone 'America/Argentina/Buenos_Aires')),  -- PRD-72
        -- PRD-72 era: 'today_total', coalesce(sum(sa.total) filter (where sa.created_at >= date_trunc('day', now())), 0),
        'today_total', coalesce(sum(sa.total) filter (where sa.created_at >= (date_trunc('day', now() at time zone 'America/Argentina/Buenos_Aires') at time zone 'America/Argentina/Buenos_Aires')), 0),  -- PRD-72
        'd7_count', count(*) filter (where sa.created_at >= now() - interval '7 days'),
        'd7_total', coalesce(sum(sa.total) filter (where sa.created_at >= now() - interval '7 days'), 0),
        'd30_count', count(*),
        'd30_total', coalesce(sum(sa.total), 0))
        from sales sa
       where sa.tenant_id = p_tenant
         and sa.status = 'completed'
         and sa.created_at >= now() - interval '30 days'),
    'last_sale_at', (select max(sa.created_at) from sales sa
                      where sa.tenant_id = p_tenant and sa.status = 'completed'),
    'modules', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'key', f.key, 'label', f.label, 'grupo', f.grupo, 'is_basic', f.is_basic,
               'enabled', tenant_has_feature_for(p_tenant, f.key))
             order by f.grupo, f.sort, f.key), '[]'::jsonb)
        from features f),
    'flag_overrides', (select count(*) from tenant_feature_flags tff where tff.tenant_id = p_tenant),
    'activity', (
      select coalesce(jsonb_agg(x order by x.created_at desc), '[]'::jsonb)
        from (select a.action, a.entity_type, a.created_at, a.reason, u.email as actor_email
                from audit_logs a
                left join public.users u on u.id = a.actor_user_id
               where a.tenant_id = p_tenant
               order by a.created_at desc
               limit 10) x),
    'open_impersonations', (select count(*) from impersonation_sessions i
                             where i.tenant_id = p_tenant and i.ended_at is null
                               and i.expires_at > now())
  ) into v_out;

  -- Errores recientes (cada fuente es opcional según el stack).
  if to_regclass('public.webhook_events') is not null then
    execute $q$
      select coalesce(jsonb_agg(jsonb_build_object(
               'source', 'webhook', 'label', w.provider, 'detail', w.error, 'at', w.created_at)
             order by w.created_at desc), '[]'::jsonb)
        from (select provider, error, created_at from webhook_events
               where tenant_id = $1 and status = 'error'
               order by created_at desc limit 5) w$q$
      into v_part using p_tenant;
    v_errors := v_errors || v_part;
    execute $q$select count(*)::int from webhook_events
                where tenant_id = $1 and status = 'error'
                  and created_at >= now() - interval '7 days'$q$
      into v_wh_7d using p_tenant;
  end if;

  if to_regclass('public.fiscal_documents') is not null then
    execute $q$
      select coalesce(jsonb_agg(jsonb_build_object(
               'source', 'fiscal', 'label', f.status, 'detail', coalesce(f.last_error_msg, f.last_error_code),
               'at', f.updated_at)
             order by f.updated_at desc), '[]'::jsonb)
        from (select status, last_error_msg, last_error_code, updated_at from fiscal_documents
               where tenant_id = $1 and status in ('rechazado', 'requiere_accion')
               order by updated_at desc limit 5) f$q$
      into v_part using p_tenant;
    v_errors := v_errors || v_part;
    execute $q$select count(*)::int from fiscal_documents
                where tenant_id = $1 and status in ('rechazado', 'requiere_accion')$q$
      into v_fiscal using p_tenant;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'source', 'email', 'label', e.subject, 'detail', e.error_message, 'at', e.created_at)
         order by e.created_at desc), '[]'::jsonb)
    into v_part
    from (select subject, error_message, created_at from system_emails
           where tenant_id = p_tenant and status = 'failed'
           order by created_at desc limit 5) e;
  v_errors := v_errors || v_part;

  return v_out || jsonb_build_object(
    'errors', v_errors,
    'webhook_errors_7d', v_wh_7d,
    'fiscal_pending', v_fiscal);
end;
$$;

revoke all on function internal_tenant_360(uuid) from public, anon;
grant execute on function internal_tenant_360(uuid) to authenticated;
