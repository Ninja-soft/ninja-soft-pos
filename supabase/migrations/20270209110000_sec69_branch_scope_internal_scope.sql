-- =============================================================================
-- 20270209110000_sec69_branch_scope_internal_scope  (SEC-69 · ADR-273)
--
-- Problema: las policies RESTRICTIVE de alcance por sucursal de sales,
-- cash_shifts, cash_movements y cash_z_closures (20261013110000, ADR-049)
-- abrían el filtro con is_internal(). ADR-052 las dejó así a propósito
-- ("las RESTRICTIVE no cambian") y el guardarraíl rls_internal_scope_leaks()
-- sólo miraba policies PERMISSIVE, así que nunca las marcó. No hay fuga entre
-- negocios (una RESTRICTIVE sólo recorta lo que ya abrió una PERMISSIVE), pero
-- el staff interno se salteaba el filtro por sucursal sin el header del panel
-- interno, distinto de todas las demás *_branch_scope (payments,
-- stock_transfers, dispatches, remitos, ...), que ya usan internal_scope().
--
-- Solución:
--   A) Las cuatro policies se recrean con (select internal_scope()) en lugar de
--      is_internal(); el resto de la expresión es idéntico a la definición
--      vigente (la de 20261013110000 envuelta en initplan por 20261108500000).
--   B) rls_internal_scope_leaks() deja de filtrar por permissive: marca
--      is_internal() en CUALQUIER policy (PERMISSIVE o RESTRICTIVE) de una
--      tabla de negocio. Mismo criterio de "tabla de negocio" que ADR-152
--      (expresión con tenant_id, tabla con columna tenant_id / user_id, o
--      users). Sin allowlist: en producción no queda ninguna otra.
--
-- Nota: user_allowed_store_ids() (SECURITY DEFINER) sigue devolviendo todas
-- las sucursales del negocio ACTIVO para is_internal(); eso no abre otros
-- negocios y queda fuera del alcance de esta migración (función, no policy).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Policies RESTRICTIVE por sucursal con internal_scope()
-- -----------------------------------------------------------------------------
drop policy if exists cash_shifts_branch_scope on public.cash_shifts;
create policy cash_shifts_branch_scope on public.cash_shifts
  as restrictive for select
  using ((select public.internal_scope()) or store_id = any ((select public.user_allowed_store_ids())::uuid[]));

drop policy if exists cash_movements_branch_scope on public.cash_movements;
create policy cash_movements_branch_scope on public.cash_movements
  as restrictive for select
  using (
    (select public.internal_scope()) or exists (
      select 1 from public.cash_shifts cs
       where cs.id = cash_movements.cash_shift_id
         and cs.store_id = any ((select public.user_allowed_store_ids())::uuid[])
    )
  );

drop policy if exists czc_branch_scope on public.cash_z_closures;
create policy czc_branch_scope on public.cash_z_closures
  as restrictive for select
  using ((select public.internal_scope()) or store_id = any ((select public.user_allowed_store_ids())::uuid[]));

drop policy if exists sales_branch_scope on public.sales;
create policy sales_branch_scope on public.sales
  as restrictive for select
  using ((select public.internal_scope()) or store_id = any ((select public.user_allowed_store_ids())::uuid[]));

-- -----------------------------------------------------------------------------
-- B) Guardarraíl: is_internal() suelto en cualquier policy de tabla de negocio
-- -----------------------------------------------------------------------------
create or replace function public.rls_internal_scope_leaks()
returns table (tablename name, policyname name)
language sql
stable
security definer
set search_path = ''
as $$
  select p.tablename, p.policyname
    from pg_catalog.pg_policies p
   where p.schemaname = 'public'
     -- SEC-69: también las RESTRICTIVE (alcance por sucursal, etc.): con
     -- is_internal() el staff se saltea el recorte fuera del panel interno.
     and (coalesce(p.qual, '') like '%is_internal()%' or coalesce(p.with_check, '') like '%is_internal()%')
     and (
       -- ADR-052: `tenant_id = ... OR is_internal()` abre todos los negocios.
       (coalesce(p.qual, '') || coalesce(p.with_check, '')) like '%tenant_id%'
       -- ADR-152: tablas con datos de clientes o de usuarios con is_internal()
       -- suelto (el staff los leía desde el panel de su propio negocio).
       or exists (
         select 1 from pg_catalog.pg_attribute a
          where a.attrelid = (quote_ident(p.schemaname) || '.' || quote_ident(p.tablename))::regclass
            and a.attname in ('tenant_id', 'user_id')
            and not a.attisdropped
       )
       or p.tablename = 'users'
     );
$$;

revoke all on function public.rls_internal_scope_leaks() from public, anon, authenticated;
grant execute on function public.rls_internal_scope_leaks() to service_role;

comment on function public.rls_internal_scope_leaks() is
  'Guardarraíl ADR-052 / ADR-152 / SEC-69 (ADR-273): policies (PERMISSIVE o RESTRICTIVE) de tablas de negocio con is_internal() suelto. Debe devolver 0 filas.';
