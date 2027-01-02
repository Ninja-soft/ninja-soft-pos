-- =============================================================================
-- PRD-20 · ADR-333: segundos y toques por venta en el POS (H36 / H42 / F12).
--
-- El criterio de H36 (cobrar en menos de 15 segundos) no tenía medición y la
-- activación (ADR-082) dejaba "taps y segundos por venta" como deuda.
--
-- 1) Tabla pos_sale_timings: una fila por venta del POS con los ms desde el
--    primer ítem del carrito hasta que create_sale confirmó, los toques
--    (pointerdown) en ese lapso, la cantidad de ítems y si el dispositivo es
--    táctil. NADA personal: ni usuario, ni cliente, ni dispositivo, ni montos
--    (el cajero ya está en sales.created_by; acá no se repite).
--      - INSERT sólo por el cajero que hizo la venta: miembro activo del
--        negocio (no viewer), venta del mismo negocio y creada por él. Sin
--        UPDATE ni DELETE (sin grants ni policies). Una fila por venta
--        (unique sale_id): el reintento del POS usa ON CONFLICT DO NOTHING.
--      - FLAG-OPERATIVO pos_settings.measure_sale_timing (default true): el
--        dueño lo apaga en Configuración › Operación; con el switch apagado la
--        policy rechaza el insert (la UI no es la única barrera).
--      - Retención: 180 días (pg_cron 'pos-sale-timings-purge', diario). Es
--        telemetría, no dato de negocio: el borrado físico es a propósito
--        (ADR-333). Sin pg_cron (local, CI) se omite el job.
--      - role_write_guard('operate') como el resto de las tablas operativas.
--
-- 2) internal_tenant_activation(p_tenant) suma la mediana de segundos y de
--    toques de las últimas 50 ventas medidas (y cuántas hay).
--
-- Funciones redefinidas (-- PRD-20), copiadas de su última definición:
--   · internal_tenant_activation(uuid) ← 20261106100300_activacion_demo_agenda.sql
--     (única migración que la define; 20261108100200 sólo la menciona).
-- Sin funciones nuevas. Sin Edges.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1) Switch operativo
-- -----------------------------------------------------------------------------
alter table pos_settings add column if not exists measure_sale_timing boolean not null default true;

-- -----------------------------------------------------------------------------
-- 2) Tabla
-- -----------------------------------------------------------------------------
create table if not exists pos_sale_timings (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null default current_tenant_id() references tenants(id) on delete cascade,
  sale_id    uuid not null references sales(id) on delete cascade,
  ms         integer not null check (ms >= 0 and ms <= 86400000),
  taps       integer not null check (taps >= 0 and taps <= 100000),
  items      integer not null check (items >= 0 and items <= 100000),
  is_touch   boolean not null default false,
  created_at timestamptz not null default now(),
  constraint pos_sale_timings_sale_key unique (sale_id)
);
create index if not exists pos_sale_timings_tenant_created_idx on pos_sale_timings (tenant_id, created_at desc);
create index if not exists pos_sale_timings_created_idx on pos_sale_timings (created_at);

alter table pos_sale_timings enable row level security;
revoke all on pos_sale_timings from anon, authenticated;
grant select, insert on pos_sale_timings to authenticated;

drop policy if exists pos_sale_timings_select on pos_sale_timings;
create policy pos_sale_timings_select on pos_sale_timings
  for select using (tenant_id = (select current_tenant_id()) or (select internal_scope()));

drop policy if exists pos_sale_timings_insert on pos_sale_timings;
create policy pos_sale_timings_insert on pos_sale_timings
  for insert with check (
    tenant_id = (select current_tenant_id())
    and coalesce((select member_role_in(tenant_id)), 'viewer') <> 'viewer'
    and exists (
      select 1 from sales s
       where s.id = pos_sale_timings.sale_id
         and s.tenant_id = pos_sale_timings.tenant_id
         and s.created_by = (select auth.uid())
    )
    and coalesce(
      (select ps.measure_sale_timing from pos_settings ps where ps.tenant_id = pos_sale_timings.tenant_id),
      true
    )
  );
-- Sin policies de UPDATE ni DELETE: la fila no se corrige ni se borra desde el
-- Data API (la purga la hace el cron como dueño de la tabla).

drop trigger if exists role_write_guard on pos_sale_timings;
create trigger role_write_guard before insert or update or delete on pos_sale_timings
  for each row execute function trg_role_write_guard('operate');

-- -----------------------------------------------------------------------------
-- 3) Retención: 180 días. pg_cron diario 06:40 UTC (03:40 AR).
-- -----------------------------------------------------------------------------
do $cron$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron no disponible; se omite la purga de pos_sale_timings.';
    return;
  end if;
  if exists (select 1 from cron.job where jobname = 'pos-sale-timings-purge') then
    perform cron.unschedule('pos-sale-timings-purge');
  end if;
  perform cron.schedule(
    'pos-sale-timings-purge',
    '40 6 * * *',
    $$delete from public.pos_sale_timings where created_at < now() - interval '180 days'$$
  );
end;
$cron$;

-- -----------------------------------------------------------------------------
-- 4) Activación: mediana de segundos y toques de las últimas 50 ventas.
--    PRD-20: copiada de 20261106100300_activacion_demo_agenda.sql; suma
--    v_t_* y las claves sale_timing_* al resultado. El resto, igual.
-- -----------------------------------------------------------------------------
create or replace function internal_tenant_activation(p_tenant uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_created   timestamptz;
  v_first     timestamptz;
  v_sales     int;
  v_first_ap  timestamptz;
  v_appts     int;
  v_recurrent timestamptz;
  v_pack      timestamptz;
  v_favs      int;
  v_lines     numeric;
  v_fav_lines numeric;
  -- PRD-20
  v_t_count   int;
  v_t_ms      numeric;
  v_t_taps    numeric;
begin
  if not internal_scope() then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select created_at into v_created from tenants where id = p_tenant;
  if not found then
    raise exception 'tenant_not_found';
  end if;

  select min(created_at), count(*)::int into v_first, v_sales
    from sales where tenant_id = p_tenant and status = 'completed';

  select min(created_at), count(*)::int into v_first_ap, v_appts
    from appointments where tenant_id = p_tenant;

  select min(x.created_at) into v_recurrent
    from (
      select s.created_at,
             row_number() over (partition by s.customer_id order by s.created_at) as n
        from sales s
       where s.tenant_id = p_tenant and s.status = 'completed' and s.customer_id is not null
    ) x
   where x.n = 2;

  select min(created_at) into v_pack from customer_pack_credits where tenant_id = p_tenant;

  select count(*)::int into v_favs
    from products where tenant_id = p_tenant and is_favorite and deleted_at is null;

  select count(*), count(*) filter (where p.is_favorite)
    into v_lines, v_fav_lines
    from sale_items si
    join sales s on s.id = si.sale_id
    left join products p on p.id = si.product_id
   where si.tenant_id = p_tenant
     and s.status = 'completed'
     and s.created_at >= now() - interval '30 days';

  -- PRD-20: últimas 50 ventas medidas en el POS.
  select count(*)::int,
         percentile_cont(0.5) within group (order by t.ms),
         percentile_cont(0.5) within group (order by t.taps)
    into v_t_count, v_t_ms, v_t_taps
    from (
      select ms, taps from pos_sale_timings
       where tenant_id = p_tenant
       order by created_at desc
       limit 50
    ) t;

  return jsonb_build_object(
    'tenant_created_at', v_created,
    'first_sale_at', v_first,
    'minutes_to_first_sale', case when v_first is null then null
                                  else greatest(0, floor(extract(epoch from (v_first - v_created)) / 60))::int end,
    'sales_count', v_sales,
    'first_appointment_at', v_first_ap,
    'appointments_count', v_appts,
    'first_recurring_customer_at', v_recurrent,
    'first_pack_sold_at', v_pack,
    'favorites_count', v_favs,
    'favorite_lines_share_30d', case when coalesce(v_lines, 0) = 0 then null
                                     else round(v_fav_lines / v_lines, 4) end,
    -- PRD-20
    'sale_timing_count', coalesce(v_t_count, 0),
    'sale_timing_median_seconds', case when coalesce(v_t_count, 0) = 0 then null
                                       else round(v_t_ms / 1000.0, 1) end,
    'sale_timing_median_taps', case when coalesce(v_t_count, 0) = 0 then null
                                    else round(v_t_taps::numeric, 1) end
  );
end;
$$;
revoke all on function internal_tenant_activation(uuid) from public, anon;
grant execute on function internal_tenant_activation(uuid) to authenticated;
