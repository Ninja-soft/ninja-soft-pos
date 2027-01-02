-- =============================================================================
-- PRD-25 · ADR-335: reparto de la propina de una venta entre varios
-- profesionales (H39 / F12).
--
-- Hasta acá sales.tip_amount se atribuía entero a un solo profesional (el del
-- turno o sales.professional_id). H39 dejaba "el reparto manual entre varios"
-- como mejora futura.
--
-- 1) FLAG-OPERATIVO pos_settings.tip_split_enabled (default false). Sin
--    feature de plan: extiende las propinas que ya existen (BASE). Con el
--    switch apagado la RPC rechaza (la UI no es la única barrera).
--
-- 2) Tabla sale_tip_splits (tenant_id, sale_id, professional_id, amount).
--      - Sólo lectura por el Data API (SELECT con RLS por negocio +
--        internal_scope(); con staff_sees_own_only el staff ve sólo sus
--        partes). Se escribe SÓLO por set_sale_tip_split (SECURITY DEFINER).
--      - Baja lógica (deleted_at / deleted_by): cambiar el reparto archiva las
--        partes anteriores, no las borra.
--      - Un profesional aparece una vez por venta (unique parcial activo).
--      - amount > 0 y con 2 decimales como máximo (centavos exactos).
--      - trg_sale_tip_splits_guard (BEFORE): tenant, venta y profesional del
--        mismo negocio; sale_id / tenant_id / professional_id / amount no se
--        editan (se archiva y se inserta).
--      - trg_sale_tip_splits_sum (CONSTRAINT TRIGGER, DEFERRABLE INITIALLY
--        DEFERRED): al cerrar la transacción, la suma de las partes activas de
--        la venta es 0 (sin reparto) o EXACTAMENTE sales.tip_amount. También
--        corre si cambia sales.tip_amount de una venta con reparto.
--
-- 3) RPC set_sale_tip_split(p_sale_id, p_splits):
--      - Dueño o encargado (guard de rol antes de buscar la venta, ADR-267).
--      - El encargado sólo en el día de la venta (fecha local de la
--        sucursal); el dueño, cualquier día.
--      - Venta completada y con propina. p_splits = [{professional_id,
--        amount}] con la suma exacta; [] o null borra el reparto (vuelve al
--        profesional de la venta).
--      - Idempotente: el mismo reparto que el vigente no escribe ni audita.
--      - audit_logs con el reparto anterior y el nuevo.
--      - NO toca payments, cash_movements ni sales: el dinero ya entró a la
--        caja al cobrar; esto es sólo la atribución. Caja y cierre no cambian.
--
-- 4) staff_productivity: la columna `tips` usa las partes del reparto cuando
--    la venta tiene reparto y, si no, la propina entera del profesional de la
--    venta (turno gana sobre venta directa, como antes). Un profesional que
--    sólo cobró propina por reparto aparece en el reporte. Σ tips del reporte
--    = Σ sales.tip_amount de las ventas atribuidas.
--
-- Regla de redondeo (la aplica el cliente al proponer "partes iguales" y la
-- documenta ADR-335): en centavos enteros, base = floor(total / n) y el resto
-- (total − base·n, menos de n centavos) se reparte de a 1 centavo a las
-- primeras partes. $1.000 en 3 → 333,34 · 333,33 · 333,33. El servidor no
-- redondea: exige que Σ partes = tip_amount al centavo.
--
-- Funciones redefinidas (-- PRD-25), copiadas de su última definición:
--   · staff_productivity(timestamptz, timestamptz, uuid)
--       ← 20261015200000_reportes_por_sucursal.sql (idéntica a la de prod,
--         verificado con pg_get_functiondef el 2027-01-02).
-- Funciones nuevas: set_sale_tip_split(uuid, jsonb),
--   trg_sale_tip_splits_guard(), trg_sale_tip_splits_sum().
-- Sin Edges.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1) Switch operativo
-- -----------------------------------------------------------------------------
alter table pos_settings add column if not exists tip_split_enabled boolean not null default false;

-- -----------------------------------------------------------------------------
-- 2) Tabla
-- -----------------------------------------------------------------------------
create table if not exists sale_tip_splits (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id) on delete cascade,
  sale_id         uuid not null references sales(id) on delete cascade,
  professional_id uuid not null references professionals(id),
  amount          numeric not null check (amount > 0 and amount = round(amount, 2)),
  created_at      timestamptz not null default now(),
  created_by      uuid,
  deleted_at      timestamptz,
  deleted_by      uuid
);
create index if not exists sale_tip_splits_tenant_idx on sale_tip_splits (tenant_id, created_at desc);
create index if not exists sale_tip_splits_sale_idx on sale_tip_splits (sale_id);
create index if not exists sale_tip_splits_professional_idx on sale_tip_splits (professional_id);
create unique index if not exists sale_tip_splits_active_key
  on sale_tip_splits (sale_id, professional_id) where deleted_at is null;

alter table sale_tip_splits enable row level security;
revoke all on sale_tip_splits from anon, authenticated;
grant select on sale_tip_splits to authenticated;

drop policy if exists sale_tip_splits_select on sale_tip_splits;
create policy sale_tip_splits_select on sale_tip_splits
  for select to authenticated
  using (
    (
      tenant_id = (select current_tenant_id())
      and (
        -- Sin "cada staff ve sólo lo suyo", todo el negocio ve el reparto.
        not coalesce((
          select ps.staff_sees_own_only from pos_settings ps
           where ps.tenant_id = (select current_tenant_id())
        ), false)
        or coalesce((select member_role_in(tenant_id)), '') in ('owner', 'manager')
        or exists (
          select 1 from professionals pr
           where pr.id = sale_tip_splits.professional_id
             and pr.tenant_id = (select current_tenant_id())
             and pr.user_id = (select auth.uid())
        )
      )
    )
    or (select internal_scope())
  );
-- Sin policies de INSERT / UPDATE / DELETE: se escribe sólo por la RPC.

-- Guard por fila: mismo negocio y columnas inmutables.
create or replace function trg_sale_tip_splits_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    if new.tenant_id is distinct from old.tenant_id
       or new.sale_id is distinct from old.sale_id
       or new.professional_id is distinct from old.professional_id
       or new.amount is distinct from old.amount then
      raise exception 'tip_split_immutable' using errcode = '22023';
    end if;
    if old.deleted_at is not null and new.deleted_at is null then
      raise exception 'tip_split_immutable' using errcode = '22023';
    end if;
    return new;
  end if;
  if not exists (select 1 from sales s where s.id = new.sale_id and s.tenant_id = new.tenant_id) then
    raise exception 'sale_not_found' using errcode = '22023';
  end if;
  if not exists (
    select 1 from professionals p
     where p.id = new.professional_id and p.tenant_id = new.tenant_id
  ) then
    raise exception 'professional_not_found' using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function trg_sale_tip_splits_guard() from public, anon, authenticated;

drop trigger if exists sale_tip_splits_guard on sale_tip_splits;
create trigger sale_tip_splits_guard before insert or update on sale_tip_splits
  for each row execute function trg_sale_tip_splits_guard();

-- Suma exacta al cerrar la transacción (diferido: la RPC archiva y después
-- inserta, y el control ve el estado final).
create or replace function trg_sale_tip_splits_sum()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_sale uuid;
  v_tip  numeric;
  v_sum  numeric;
  v_n    int;
begin
  if tg_table_name = 'sales' then
    v_sale := new.id;
  elsif tg_op = 'DELETE' then
    v_sale := old.sale_id;
  else
    v_sale := new.sale_id;
  end if;

  select coalesce(sum(amount), 0), count(*)::int into v_sum, v_n
    from sale_tip_splits
   where sale_id = v_sale and deleted_at is null;
  if v_n = 0 then
    return null;
  end if;

  select coalesce(tip_amount, 0) into v_tip from sales where id = v_sale;
  if v_sum <> coalesce(v_tip, 0) then
    raise exception 'tip_split_sum_mismatch'
      using errcode = '23514',
            detail = format('sale=%s tip=%s splits=%s', v_sale, v_tip, v_sum);
  end if;
  return null;
end;
$$;
revoke all on function trg_sale_tip_splits_sum() from public, anon, authenticated;

drop trigger if exists sale_tip_splits_sum on sale_tip_splits;
create constraint trigger sale_tip_splits_sum
  after insert or update or delete on sale_tip_splits
  deferrable initially deferred
  for each row execute function trg_sale_tip_splits_sum();

drop trigger if exists sales_tip_splits_sum on sales;
create constraint trigger sales_tip_splits_sum
  after update of tip_amount on sales
  deferrable initially deferred
  for each row
  when (old.tip_amount is distinct from new.tip_amount)
  execute function trg_sale_tip_splits_sum();

-- -----------------------------------------------------------------------------
-- 3) RPC
-- -----------------------------------------------------------------------------
create or replace function set_sale_tip_split(p_sale_id uuid, p_splits jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v_role    text;
  v_sale    record;
  v_tz      text;
  v_splits  jsonb := coalesce(p_splits, '[]'::jsonb);
  v_n       int;
  v_sum     numeric;
  v_before  jsonb;
  v_after   jsonb;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  -- OPS-27b: el rol se valida antes de buscar filas (ADR-267).
  v_role := member_role_in(v_tenant);
  if v_role is null then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_role = 'viewer' then
    raise exception 'forbidden_read_only' using errcode = '42501';
  end if;
  if v_role not in ('owner', 'manager') then
    raise exception 'forbidden_role' using errcode = '42501';
  end if;
  if is_driver_member() then raise exception 'forbidden' using errcode = '42501'; end if;
  perform assert_staff_operational();

  if not coalesce((select ps.tip_split_enabled from pos_settings ps where ps.tenant_id = v_tenant), false) then
    raise exception 'tip_split_disabled' using errcode = '42501';
  end if;

  select s.id, s.status, s.tip_amount, s.created_at, s.store_id
    into v_sale
    from sales s
   where s.id = p_sale_id and s.tenant_id = v_tenant
   for update;
  if not found then raise exception 'sale_not_found'; end if;
  if v_sale.status <> 'completed' then raise exception 'sale_not_completed'; end if;
  if coalesce(v_sale.tip_amount, 0) <= 0 then raise exception 'sale_without_tip'; end if;

  -- El encargado, sólo en el día de la venta (fecha local de la sucursal).
  if v_role <> 'owner' then
    select coalesce(st.timezone, 'America/Argentina/Buenos_Aires') into v_tz
      from stores st where st.id = v_sale.store_id;
    v_tz := coalesce(v_tz, 'America/Argentina/Buenos_Aires');
    if (v_sale.created_at at time zone v_tz)::date <> (now() at time zone v_tz)::date then
      raise exception 'tip_split_day_closed' using errcode = '42501';
    end if;
  end if;

  if jsonb_typeof(v_splits) <> 'array' then
    raise exception 'invalid_tip_split' using errcode = '22023';
  end if;

  -- Normaliza: una parte por profesional, importe > 0 con hasta 2 decimales.
  begin
    select coalesce(jsonb_agg(jsonb_build_object('professional_id', x.professional_id, 'amount', x.amount)
                              order by x.professional_id), '[]'::jsonb),
           count(*)::int,
           coalesce(sum(x.amount), 0)
      into v_after, v_n, v_sum
      from (
        select (e ->> 'professional_id')::uuid as professional_id,
               (e ->> 'amount')::numeric       as amount
          from jsonb_array_elements(v_splits) e
      ) x;
  exception when invalid_text_representation or numeric_value_out_of_range then
    raise exception 'invalid_tip_split' using errcode = '22023';
  end;

  if v_n > 0 then
    if v_n > 50
       or exists (
         select 1 from jsonb_array_elements(v_after) e
          where e ->> 'professional_id' is null or e ->> 'amount' is null
             or (e ->> 'amount')::numeric <= 0
             or (e ->> 'amount')::numeric <> round((e ->> 'amount')::numeric, 2)
       )
       or (select count(distinct e ->> 'professional_id') from jsonb_array_elements(v_after) e) <> v_n then
      raise exception 'invalid_tip_split' using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_array_elements(v_after) e
       where not exists (
         select 1 from professionals p
          where p.id = (e ->> 'professional_id')::uuid and p.tenant_id = v_tenant and p.deleted_at is null
       )
    ) then
      raise exception 'professional_not_found' using errcode = '22023';
    end if;
    if v_sum <> v_sale.tip_amount then
      raise exception 'tip_split_sum_mismatch' using errcode = '22023',
        detail = format('tip=%s splits=%s', v_sale.tip_amount, v_sum);
    end if;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('professional_id', professional_id, 'amount', amount)
                            order by professional_id), '[]'::jsonb)
    into v_before
    from sale_tip_splits
   where sale_id = p_sale_id and tenant_id = v_tenant and deleted_at is null;

  -- Idempotente: el mismo reparto no escribe ni audita.
  if v_before = v_after then
    return jsonb_build_object('changed', false, 'splits', v_after, 'tip_amount', v_sale.tip_amount);
  end if;

  update sale_tip_splits
     set deleted_at = now(), deleted_by = auth.uid()
   where sale_id = p_sale_id and tenant_id = v_tenant and deleted_at is null;

  insert into sale_tip_splits (tenant_id, sale_id, professional_id, amount, created_by)
  select v_tenant, p_sale_id, (e ->> 'professional_id')::uuid, (e ->> 'amount')::numeric, auth.uid()
    from jsonb_array_elements(v_after) e;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'sales', p_sale_id, 'sale_tip_split_set',
          jsonb_build_object('splits', v_before, 'tip_amount', v_sale.tip_amount),
          jsonb_build_object('splits', v_after, 'tip_amount', v_sale.tip_amount));

  return jsonb_build_object('changed', true, 'splits', v_after, 'tip_amount', v_sale.tip_amount);
end;
$$;
comment on function set_sale_tip_split(uuid, jsonb) is
  'PRD-25 (ADR-335): reparte la propina de la venta entre profesionales (Σ = tip_amount al centavo). Dueño, o encargado en el día de la venta; pos_settings.tip_split_enabled. Idempotente y auditada. No toca caja.';
revoke all on function set_sale_tip_split(uuid, jsonb) from public, anon;
grant execute on function set_sale_tip_split(uuid, jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- 4) staff_productivity — PRD-25: copiada de
--    20261015200000_reportes_por_sucursal.sql (igual a prod). Cambia sólo el
--    cálculo de `tips` (CTE tip_alloc / per_prof_tips) y que un profesional
--    con propina por reparto aparezca. El resto, igual.
-- -----------------------------------------------------------------------------
create or replace function public.staff_productivity(
  p_from     timestamptz,
  p_to       timestamptz,
  p_store_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_tenant   uuid := current_tenant_id();
  v_own_only boolean;
  v_is_owner boolean;
  v_my_prof  uuid;
  v_stores   uuid[];
begin
  if v_tenant is null then
    raise exception 'no_tenant';
  end if;
  if not exists (
    select 1 from tenant_users
     where tenant_id = v_tenant and user_id = auth.uid() and status = 'active'
  ) then
    raise exception 'forbidden';
  end if;

  -- Sucursales del reporte (null = consolidado).
  v_stores := report_store_filter(p_store_id);

  select coalesce(staff_sees_own_only, false) into v_own_only
  from pos_settings where tenant_id = v_tenant;

  select exists (
    select 1 from tenant_users
     where tenant_id = v_tenant and user_id = auth.uid()
       and status = 'active' and role = 'owner'
  ) into v_is_owner;

  -- Profesional del usuario actual (para el filtro sólo-propio).
  select id into v_my_prof
  from professionals
  where tenant_id = v_tenant and user_id = auth.uid() and deleted_at is null
  limit 1;

  return (
    with
    -- Ventas completadas del período, con el profesional atribuido (turno gana
    -- sobre venta directa).
    sales_scope as (
      select s.id,
             s.total,
             coalesce(s.tip_amount, 0) as tip_amount,
             coalesce(ap.professional_id, s.professional_id) as professional_id
      from sales s
      left join appointments ap
        on ap.sale_id = s.id and ap.tenant_id = v_tenant
      where s.tenant_id = v_tenant
        and s.status = 'completed'
        and s.created_at >= p_from
        and s.created_at < p_to
        and (v_stores is null or s.store_id = any (v_stores))
    ),
    scoped as (
      select * from sales_scope
      where professional_id is not null
        and (
          not v_own_only or v_is_owner
          or professional_id = v_my_prof
        )
    ),
    -- PRD-25: a quién va la propina. Con reparto, las partes activas; sin
    -- reparto, la propina entera al profesional de la venta.
    tip_alloc as (
      select tsp.professional_id, tsp.amount
      from sales_scope ss
      join sale_tip_splits tsp
        on tsp.sale_id = ss.id and tsp.tenant_id = v_tenant and tsp.deleted_at is null
      union all
      select ss.professional_id, ss.tip_amount
      from sales_scope ss
      where ss.professional_id is not null
        and ss.tip_amount <> 0
        and not exists (
          select 1 from sale_tip_splits t2
           where t2.sale_id = ss.id and t2.tenant_id = v_tenant and t2.deleted_at is null
        )
    ),
    per_prof_tips as (
      select professional_id, sum(amount) as tips
      from tip_alloc
      where not v_own_only or v_is_owner or professional_id = v_my_prof
      group by professional_id
    ),
    -- Comisión + conteo de productos por línea de cada venta atribuida.
    lines as (
      select sc.professional_id,
             si.product_id,
             si.quantity,
             si.subtotal,
             coalesce(pr.commission_pct, prof.commission_pct, 0) as pct
      from scoped sc
      join sale_items si on si.sale_id = sc.id and si.tenant_id = v_tenant
      left join products pr on pr.id = si.product_id
      left join professionals prof on prof.id = sc.professional_id
    ),
    per_prof_lines as (
      select professional_id,
             sum(case when product_id is not null then quantity else 0 end) as products_qty,
             sum(round((subtotal * pct / 100)::numeric, 2)) as commission
      from lines
      group by professional_id
    ),
    -- Turnos realizados (servicios) del período, por profesional. Con filtro de
    -- sucursal, sólo los turnos cuya venta es de esas sucursales.
    services as (
      select a.professional_id, count(*) as services_count
      from appointments a
      where a.tenant_id = v_tenant
        and a.professional_id is not null
        and a.status = 'realizado'
        and a.starts_at >= p_from
        and a.starts_at < p_to
        and (not v_own_only or v_is_owner or a.professional_id = v_my_prof)
        and (
          v_stores is null
          or exists (
            select 1 from sales sx
             where sx.id = a.sale_id
               and sx.tenant_id = v_tenant
               and sx.store_id = any (v_stores)
          )
        )
      group by a.professional_id
    ),
    -- Totales por venta atribuida (facturado, ticket). PRD-25: la propina
    -- sale de per_prof_tips.
    per_prof_sales as (
      select professional_id,
             count(*) as sales_count,
             sum(total) as billed
      from scoped
      group by professional_id
    )
    select coalesce(jsonb_agg(j), '[]'::jsonb) from (
      select jsonb_build_object(
        'professional_id', p.id,
        'professional', p.name,
        'services', coalesce(sv.services_count, 0),
        'products_qty', coalesce(pl.products_qty, 0),
        'sales_count', coalesce(ps.sales_count, 0),
        'billed', coalesce(ps.billed, 0),
        'commission', coalesce(pl.commission, 0),
        'tips', coalesce(pt.tips, 0),
        'avg_ticket', case when coalesce(ps.sales_count, 0) > 0
                           then round((ps.billed / ps.sales_count)::numeric, 2)
                           else 0 end
      ) as j
      from professionals p
      left join per_prof_sales ps on ps.professional_id = p.id
      left join per_prof_lines pl on pl.professional_id = p.id
      left join services      sv on sv.professional_id = p.id
      left join per_prof_tips pt on pt.professional_id = p.id
      where p.tenant_id = v_tenant
        and p.deleted_at is null
        and (not v_own_only or v_is_owner or p.id = v_my_prof)
        -- Sólo profesionales con actividad en el período (o el propio).
        and (ps.professional_id is not null or sv.professional_id is not null
             or pt.professional_id is not null
             or p.id = v_my_prof)
      order by coalesce(ps.billed, 0) desc, coalesce(pl.commission, 0) desc
    ) t
  );
end;
$function$;
revoke all on function public.staff_productivity(timestamptz, timestamptz, uuid) from public, anon;
grant execute on function public.staff_productivity(timestamptz, timestamptz, uuid) to authenticated;
