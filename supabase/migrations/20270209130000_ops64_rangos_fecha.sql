-- =============================================================================
-- 20270209130000_ops64_rangos_fecha  (OPS-64 · ADR-275)
--
-- Auditoría de H3 (docs/perf/explain-rpc-calientes-2026-12-30.md): funciones
-- SECURITY INVOKER (corren la RLS como el que llama) que filtran sales,
-- payments, cash_movements, cash_shifts o sale_items con rangos de fecha que
-- el planner no estima (current_date - n, now() - interval, date_trunc, casts
-- a date). Sobre la última definición de cada función de supabase/migrations
-- la única que filtra por fecha es top_products (20260531090000): la venta
-- rápida del kiosco, "s.created_at > now() - interval '60 days'".
--
-- Medida con explain-hot sobre seed-perf (100k ventas, 200k sale_items):
-- la RPC tardaba 702 ms con el cajero y 773 ms con el dueño. El rango de
-- fecha NO era el problema: con now() - interval el planner estima bien
-- (57.743 filas estimadas, timestamptz contra timestamptz) y con un literal
-- timestamptz el plan y el tiempo son los mismos (738 / 816 ms). El costo
-- estaba en "p.tenant_id = current_tenant_id()" sin subselect: se evaluaba
-- por fila en el index scan de products (20k llamadas, con el exists de
-- tenant_users adentro, ~596 ms del total).
--
-- Cambio: "(select current_tenant_id())", que el planner resuelve una vez
-- (InitPlan), como ya hacen las policies (H118). Mismo valor: la función es
-- STABLE, no cambia dentro de la sentencia. El rango de fecha queda igual.
-- Misma firma, mismo retorno, mismo lenguaje (sql), mismos permisos.
-- =============================================================================

create or replace function top_products(p_limit int default 12)
returns setof products
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select p.*
  from products p
  join sale_items si on si.product_id = p.id
  join sales s on s.id = si.sale_id
  where p.tenant_id = (select current_tenant_id())  -- OPS-64: una vez, no por fila
    and p.deleted_at is null
    and p.is_active
    and s.status = 'completed'
    and s.created_at > now() - interval '60 days'
  group by p.id
  order by sum(si.quantity) desc, p.name
  limit greatest(1, least(coalesce(p_limit, 12), 50));
$$;

revoke execute on function top_products(int) from public, anon;
grant  execute on function top_products(int) to authenticated;
