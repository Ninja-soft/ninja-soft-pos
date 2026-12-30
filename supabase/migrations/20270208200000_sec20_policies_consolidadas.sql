-- =============================================================================
-- SEC-20 · policies PERMISSIVE consolidadas (ADR-266)
-- =============================================================================
-- El advisor `multiple_permissive_policies` de producción marca 38 hallazgos en
-- 13 tablas: dos policies PERMISSIVE para el mismo rol y comando obligan a
-- Postgres a evaluar las dos en cada fila. Esta migración deja una sola por
-- rol y comando sin cambiar quién ve o escribe qué, salvo en appointments
-- (punto C), donde corrige una fuga.
--
-- Expresiones copiadas de su última definición, con current_tenant_id() ya
-- envuelto en "(select ...)" como lo dejaron 20261106200000 y 20261108500000
-- en pg_policies. Ninguna usa is_internal(): el staff entra por internal_scope()
-- (ADR-052) o platform_staff_billing_role(), igual que hoy.
-- tests/unit/sec20Migration.test.ts compara cada expresión con las originales.
--
-- A) coupons, delivery_zones, menu_windows, menus, product_menus: el
--    "<t>_write" FOR ALL solapaba el SELECT de "<t>_select". Se divide en
--    insert / update / delete con el mismo predicado (como 20260604121000).
--    "<t>_select" no cambia: la lectura combinada era
--    select OR (select AND dueño/encargado) = select.
-- B) Tablas de cobranza de la plataforma: "<t>_staff" OR "<t>_owner" en una
--    sola "<t>_select" (for select to authenticated).
-- C) appointments: 20260608640000 recreó appointments_staff_own_select sin
--    "as restrictive" y quedó PERMISSIVE. Como su USING no mira tenant_id,
--    sumada con OR a appointments_tenant_isolation dejaba a cualquier usuario
--    autenticado leer turnos de otros negocios (y anulaba
--    pos_settings.staff_sees_own_only). Vuelve a ser RESTRICTIVE, como la
--    creó 20260608550000 (H39) y como la documenta el roadmap.
-- D) rls_multiple_permissive_policies(): guardarraíl de catálogo (service_role)
--    que lista las tablas de public con 2+ PERMISSIVE para el mismo rol y
--    comando. El job rls exige 0 filas fuera de la allowlist del test.
-- =============================================================================

-- Sin begin/commit propios: la CLI aplica cada migración en una sola
-- transacción (si algo falla no queda ninguna policy a medias).

-- -----------------------------------------------------------------------------
-- A) "<t>_write" FOR ALL -> insert / update / delete
-- -----------------------------------------------------------------------------

-- coupons (20260609310000_coupons)
drop policy if exists coupons_write on public.coupons;
create policy coupons_insert on public.coupons for insert
  with check (tenant_id = (select current_tenant_id()) and exists (
    select 1 from tenant_users me where me.tenant_id = (select current_tenant_id())
      and me.user_id = (select auth.uid()) and me.status = 'active'
      and me.role = any (array['owner','manager'])));
create policy coupons_update on public.coupons for update
  using (tenant_id = (select current_tenant_id()) and exists (
    select 1 from tenant_users me where me.tenant_id = (select current_tenant_id())
      and me.user_id = (select auth.uid()) and me.status = 'active'
      and me.role = any (array['owner','manager'])))
  with check (tenant_id = (select current_tenant_id()) and exists (
    select 1 from tenant_users me where me.tenant_id = (select current_tenant_id())
      and me.user_id = (select auth.uid()) and me.status = 'active'
      and me.role = any (array['owner','manager'])));
create policy coupons_delete on public.coupons for delete
  using (tenant_id = (select current_tenant_id()) and exists (
    select 1 from tenant_users me where me.tenant_id = (select current_tenant_id())
      and me.user_id = (select auth.uid()) and me.status = 'active'
      and me.role = any (array['owner','manager'])));

-- delivery_zones (20260608730000_delivery_zones)
drop policy if exists delivery_zones_write on public.delivery_zones;
create policy delivery_zones_insert on public.delivery_zones for insert
  with check (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );
create policy delivery_zones_update on public.delivery_zones for update
  using (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  )
  with check (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );
create policy delivery_zones_delete on public.delivery_zones for delete
  using (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );

-- menus, menu_windows, product_menus (20260609150000_gastro_menus): mismo
-- predicado en las tres.
drop policy if exists menus_write on public.menus;
create policy menus_insert on public.menus for insert
  with check (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );
create policy menus_update on public.menus for update
  using (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  )
  with check (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );
create policy menus_delete on public.menus for delete
  using (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );

drop policy if exists menu_windows_write on public.menu_windows;
create policy menu_windows_insert on public.menu_windows for insert
  with check (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );
create policy menu_windows_update on public.menu_windows for update
  using (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  )
  with check (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );
create policy menu_windows_delete on public.menu_windows for delete
  using (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );

drop policy if exists product_menus_write on public.product_menus;
create policy product_menus_insert on public.product_menus for insert
  with check (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );
create policy product_menus_update on public.product_menus for update
  using (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  )
  with check (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );
create policy product_menus_delete on public.product_menus for delete
  using (
    tenant_id = (select current_tenant_id())
    and exists (
      select 1 from tenant_users me
      where me.tenant_id = (select current_tenant_id())
        and me.user_id = (select auth.uid())
        and me.status = 'active'
        and me.role in ('owner','manager')
    )
  );

-- -----------------------------------------------------------------------------
-- B) Cobranza de la plataforma: "<t>_staff" OR "<t>_owner" -> "<t>_select"
-- -----------------------------------------------------------------------------

-- 20261113100000_cobranza_ledger
drop policy if exists tenant_billing_terms_staff on public.tenant_billing_terms;
drop policy if exists tenant_billing_terms_owner on public.tenant_billing_terms;
create policy tenant_billing_terms_select on public.tenant_billing_terms
  for select to authenticated
  using (((select internal_scope())) or (tenant_id = (select current_tenant_id()) and (select is_tenant_manager())));

drop policy if exists platform_charges_staff on public.platform_charges;
drop policy if exists platform_charges_owner on public.platform_charges;
create policy platform_charges_select on public.platform_charges
  for select to authenticated
  using (((select internal_scope())) or (tenant_id = (select current_tenant_id()) and (select is_tenant_manager())));

drop policy if exists platform_charge_lines_staff on public.platform_charge_lines;
drop policy if exists platform_charge_lines_owner on public.platform_charge_lines;
create policy platform_charge_lines_select on public.platform_charge_lines
  for select to authenticated
  using (((select internal_scope())) or (tenant_id = (select current_tenant_id()) and (select is_tenant_manager())));

-- 20261116100000_cobranza_cuenta_corriente
drop policy if exists platform_billing_mode_changes_staff on public.platform_billing_mode_changes;
drop policy if exists platform_billing_mode_changes_owner on public.platform_billing_mode_changes;
create policy platform_billing_mode_changes_select on public.platform_billing_mode_changes
  for select to authenticated
  using (((select internal_scope())) or (tenant_id = (select current_tenant_id()) and (select is_tenant_manager())));

drop policy if exists platform_transfer_reports_staff on public.platform_transfer_reports;
drop policy if exists platform_transfer_reports_owner on public.platform_transfer_reports;
create policy platform_transfer_reports_select on public.platform_transfer_reports
  for select to authenticated
  using (((select internal_scope())) or (tenant_id = (select current_tenant_id()) and (select is_tenant_manager())));

-- 20270207160000_fis048_platform_documents: el staff sigue entrando por
-- platform_staff_billing_role() (ya exige internal_scope()).
drop policy if exists platform_documents_staff on public.platform_documents;
drop policy if exists platform_documents_owner on public.platform_documents;
create policy platform_documents_select on public.platform_documents
  for select to authenticated
  using (((select platform_staff_billing_role()) in ('cobranzas', 'admin', 'super_admin'))
      or (tenant_id = (select current_tenant_id()) and (select is_tenant_manager()) and status = 'approved'));

drop policy if exists platform_document_lines_staff on public.platform_document_lines;
drop policy if exists platform_document_lines_owner on public.platform_document_lines;
create policy platform_document_lines_select on public.platform_document_lines
  for select to authenticated
  using (((select platform_staff_billing_role()) in ('cobranzas', 'admin', 'super_admin'))
      or (tenant_id = (select current_tenant_id()) and (select is_tenant_manager())
         and exists (select 1 from platform_documents d
                      where d.id = platform_document_lines.document_id and d.status = 'approved')));

-- -----------------------------------------------------------------------------
-- C) appointments_staff_own_select vuelve a ser RESTRICTIVE
--    (expresión de 20260608640000_perf_appointments_rls_initplan)
-- -----------------------------------------------------------------------------
drop policy if exists appointments_staff_own_select on public.appointments;
create policy appointments_staff_own_select on public.appointments
  as restrictive
  for select
  to authenticated
  using (
    -- Si el negocio NO restringe "cada staff ve solo lo suyo", todos ven todo.
    (not coalesce((
      select ps.staff_sees_own_only
      from pos_settings ps
      where ps.tenant_id = (select current_tenant_id())
    ), false))
    -- El owner siempre ve todos los turnos del tenant.
    or (exists (
      select 1
      from tenant_users tu
      where tu.tenant_id = (select current_tenant_id())
        and tu.user_id = (select auth.uid())
        and tu.status = 'active'
        and tu.role = 'owner'
    ))
    -- Turnos sin profesional asignado: visibles para el staff.
    or (professional_id is null)
    -- El profesional ve sus propios turnos.
    or (exists (
      select 1
      from professionals pr
      where pr.id = appointments.professional_id
        and pr.tenant_id = (select current_tenant_id())
        and pr.user_id = (select auth.uid())
    ))
  );

-- -----------------------------------------------------------------------------
-- D) Guardarraíl: 2+ PERMISSIVE para el mismo rol y comando en public.
--    FOR ALL cuenta como select, insert, update y delete; el rol "public"
--    choca con cualquier rol.
-- -----------------------------------------------------------------------------
create or replace function public.rls_multiple_permissive_policies()
returns table (tablename name, cmd text, policies text[])
language sql
stable
security definer
set search_path = ''
as $$
  with p as (
    select p.tablename, p.policyname, r.role, c.cmd
      from pg_catalog.pg_policies p
      cross join lateral unnest(p.roles) as r(role)
      cross join lateral unnest(
        case p.cmd when 'ALL' then array['SELECT', 'INSERT', 'UPDATE', 'DELETE'] else array[p.cmd::text] end
      ) as c(cmd)
     where p.schemaname = 'public'
       and p.permissive = 'PERMISSIVE'
  )
  select a.tablename, a.cmd, array_agg(distinct x.policyname::text order by x.policyname::text)
    from p a
    join p b
      on b.tablename = a.tablename
     and b.cmd = a.cmd
     and b.policyname > a.policyname
     and (b.role = a.role or a.role = 'public' or b.role = 'public')
    cross join lateral (values (a.policyname), (b.policyname)) as x(policyname)
   group by a.tablename, a.cmd
   order by 1, 2;
$$;

revoke all on function public.rls_multiple_permissive_policies() from public, anon, authenticated;
grant execute on function public.rls_multiple_permissive_policies() to service_role;

