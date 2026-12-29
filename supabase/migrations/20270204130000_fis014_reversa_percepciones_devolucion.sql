-- =============================================================================
-- FIS-014 · ADR-234: reversa proporcional de percepciones en devoluciones.
--
-- El comprobante de la NC ya escala los Tributos al total devuelto
-- (supabase/functions/_shared/arca/comprobante.ts#scaleBreakdown), pero el
-- registro de percepciones practicadas (report_iva_ventas, base de la DDJJ y
-- de SICORE / ARBA) sólo sumaba las facturas: una devolución no descontaba
-- nada. Esta migración:
--   A) sale_return_tax_lines: líneas NEGATIVAS de percepción por devolución,
--      una por línea de percepción de la venta (registro de la reversa).
--   B) _sale_return_perception_split(): la parte de cada percepción que lleva
--      la NC, con el MISMO cálculo que scaleBreakdown (proporcional al total
--      devuelto, resto mayor sobre todos los componentes del comprobante, en
--      el mismo orden). Nunca por ítem: así coincide con el Tributos de la NC.
--   C) Trigger en sale_returns (insert / update of total): arma o corrige las
--      líneas en la misma transacción de la devolución (return_sale,
--      return_sale_v2 y cualquier otro camino). Backfill de las existentes.
--   D) report_iva_ventas: percepciones del período = facturas − devoluciones
--      del período (por fecha de la devolución).
--   E) acc_sync_sale_return: el asiento de la devolución debita las
--      percepciones a "Percepciones practicadas a depositar" (H158) y separa
--      el IVA sobre el resto.
-- Aditiva y compatible hacia atrás.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Registro de la reversa
-- -----------------------------------------------------------------------------
create table if not exists public.sale_return_tax_lines (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references public.tenants(id) on delete cascade,
  return_id         uuid not null references public.sale_returns(id) on delete cascade,
  sale_id           uuid not null references public.sales(id) on delete cascade,
  sale_tax_line_id  uuid not null references public.sale_tax_lines(id) on delete cascade,
  kind              text not null check (kind = 'perception'),
  tax               text not null check (tax in ('iva', 'iibb')),
  jurisdiction      text references public.tax_jurisdictions(code),
  rate              numeric(7,4),
  arca_id           int,
  regime_id         uuid references public.tax_regimes(id) on delete set null,
  name              text,
  base              numeric(14,2) not null default 0 check (base <= 0),
  amount            numeric(14,2) not null default 0 check (amount <= 0),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (return_id, sale_tax_line_id)
);
comment on table public.sale_return_tax_lines is
  'FIS-014 (ADR-234): reversa de cada percepción de la venta en su devolución (importes negativos), proporcional al total devuelto con el mismo cálculo que el Tributos de la NC. La arma un trigger de sale_returns.';
create index if not exists sale_return_tax_lines_sale_idx on public.sale_return_tax_lines (sale_id);
create index if not exists sale_return_tax_lines_tenant_idx on public.sale_return_tax_lines (tenant_id, created_at desc);
create index if not exists sale_return_tax_lines_line_idx on public.sale_return_tax_lines (sale_tax_line_id);
create index if not exists sale_return_tax_lines_regime_idx on public.sale_return_tax_lines (regime_id) where regime_id is not null;
create index if not exists sale_return_tax_lines_jur_idx on public.sale_return_tax_lines (jurisdiction) where jurisdiction is not null;

alter table public.sale_return_tax_lines enable row level security;
drop policy if exists sale_return_tax_lines_read on public.sale_return_tax_lines;
create policy sale_return_tax_lines_read on public.sale_return_tax_lines for select
  using ((tenant_id = (select public.current_tenant_id())
          and exists (select 1 from public.sales s where s.id = sale_return_tax_lines.sale_id))
         or (select public.internal_scope()));
revoke all on table public.sale_return_tax_lines from public, anon, authenticated;
grant select on table public.sale_return_tax_lines to authenticated;
grant all on table public.sale_return_tax_lines to service_role;

-- -----------------------------------------------------------------------------
-- B) Parte de cada percepción que lleva la NC (espejo de scaleBreakdown)
-- -----------------------------------------------------------------------------
-- Componentes, en el orden de comprobante.ts:
--   [ImpTotConc, ImpOpEx, (BaseImp, Importe) por Id de alícuota ascendente,
--    Importe de cada tributo (percepciones e internos, orden created_at, id),
--    neto suelto]
-- con los atajos de breakdownFromSale: letra C (todo neto) y venta sin
-- desglose de IVA (21 % sobre total − tributos).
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

  return query
    select x.id,
           case when v_amt[x.i::int] > 0
                then round(round(v_base[x.i::int]::numeric * v_parts[v_off + x.i::int] / v_amt[x.i::int]) / 100.0, 2)
                else 0 end,
           round(v_parts[v_off + x.i::int] / 100.0, 2)
      from unnest(v_ids) with ordinality as x(id, i)
     where x.id is not null;
end;
$$;
revoke all on function public._sale_return_perception_split(uuid) from public, anon, authenticated;
grant execute on function public._sale_return_perception_split(uuid) to service_role;

-- -----------------------------------------------------------------------------
-- C) Armado de las líneas en la transacción de la devolución
-- -----------------------------------------------------------------------------
create or replace function public._sale_return_tax_lines_sync(p_return uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into sale_return_tax_lines (tenant_id, return_id, sale_id, sale_tax_line_id, kind, tax, jurisdiction,
                                     rate, arca_id, regime_id, name, base, amount)
  -- Tope: lo ya revertido por otras devoluciones de la misma percepción. Cada
  -- NC escala por separado y varias parciales podrían sumar un centavo de más.
  select r.tenant_id, r.id, r.sale_id, l.id, l.kind, l.tax, l.jurisdiction,
         l.rate, l.arca_id, l.regime_id, l.name,
         -greatest(least(x.base, l.base + coalesce(o.base, 0)), 0),
         -greatest(least(x.amount, l.amount + coalesce(o.amount, 0)), 0)
    from _sale_return_perception_split(p_return) x
    join sale_tax_lines l on l.id = x.sale_tax_line_id
    join sale_returns r on r.id = p_return and r.tenant_id = l.tenant_id
    left join lateral (
      select sum(q.base) as base, sum(q.amount) as amount
        from sale_return_tax_lines q
       where q.sale_tax_line_id = l.id and q.return_id <> p_return
    ) o on true
  on conflict (return_id, sale_tax_line_id) do update
     set base = excluded.base, amount = excluded.amount, updated_at = now()
   where sale_return_tax_lines.base is distinct from excluded.base
      or sale_return_tax_lines.amount is distinct from excluded.amount;
end;
$$;
revoke all on function public._sale_return_tax_lines_sync(uuid) from public, anon, authenticated;
grant execute on function public._sale_return_tax_lines_sync(uuid) to service_role;

create or replace function public.sale_return_tax_lines_trg()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- La cabecera nace con total 0 y el total real llega con el UPDATE.
  if coalesce(new.total, 0) > 0 then
    perform _sale_return_tax_lines_sync(new.id);
  end if;
  return null;
end;
$$;
revoke all on function public.sale_return_tax_lines_trg() from public, anon, authenticated;

drop trigger if exists sale_return_tax_lines_sync on public.sale_returns;
create trigger sale_return_tax_lines_sync
  after insert or update of total on public.sale_returns
  for each row execute function public.sale_return_tax_lines_trg();

-- Backfill: devoluciones existentes de ventas con percepciones.
do $$
declare
  v_id uuid;
begin
  for v_id in
    select r.id from sale_returns r
     where coalesce(r.total, 0) > 0
       and exists (select 1 from sale_tax_lines l where l.sale_id = r.sale_id and l.kind = 'perception')
  loop
    perform _sale_return_tax_lines_sync(v_id);
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- D) report_iva_ventas: definición viva (desde 20261028100200) con las
--    devoluciones del período restando percepciones.
-- -----------------------------------------------------------------------------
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
          from (select store_id, sum(net_taxed) as net, sum(iva_total) as iva, sum(perception_total) as perc,
                       sum(total) as total from s group by store_id) x
          left join stores st on st.id = x.store_id), '[]'::jsonb))
  );
end;
$$;
revoke all on function report_iva_ventas(date, date, uuid) from public, anon;
grant execute on function report_iva_ventas(date, date, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- E) acc_sync_sale_return: definición viva (desde 20270112100000, H161) con
--    las percepciones revertidas a su pasivo (H158) y el IVA sobre el resto.
-- -----------------------------------------------------------------------------
create or replace function acc_sync_sale_return(p_tenant uuid, p_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r sale_returns%rowtype;
  s sales%rowtype;
  cfg acc_settings%rowtype;
  v_lines jsonb := '[]'::jsonb;
  v_items jsonb;
  v_acc numeric;
  v_rest numeric;
  v_cost numeric;
  v_perc numeric := 0;
  v record;
begin
  select * into r from sale_returns where id = p_id and tenant_id = p_tenant;
  if not found or coalesce(r.total, 0) <= 0 then
    return;
  end if;
  select * into cfg from acc_settings where tenant_id = p_tenant;
  if acc_ar_date(r.created_at) < cfg.start_date or acc_entry_of(p_tenant, 'sale_return', r.id, 'return') is not null then
    return;
  end if;
  select * into s from sales where id = r.sale_id;

  -- FIS-014: la reversa de cada percepción baja su pasivo (como el asiento de la venta, H158).
  if cfg.vat_mode <> 'none'
     and exists (select 1 from sale_return_tax_lines t where t.return_id = r.id and t.tenant_id = p_tenant) then
    perform _acc_sales_tax_setup(p_tenant);
    for v in
      select t.tax, round(sum(-t.amount), 2) as amt
        from sale_return_tax_lines t
       where t.return_id = r.id and t.tenant_id = p_tenant
       group by t.tax
       order by t.tax loop
      continue when v.amt = 0;
      v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'percepcion_venta', v.tax, s.store_id),
                                     v.amt, 'Percepción ' || upper(v.tax));
      v_perc := v_perc + v.amt;
    end loop;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('amount', ri.subtotal, 'rate', pr.tax_rate)), '[]'::jsonb)
    into v_items
    from sale_return_items ri
    join sale_items si on si.id = ri.sale_item_id
    left join products pr on pr.id = si.product_id
   where ri.return_id = r.id;
  for v in select * from acc_vat_split(r.total - v_perc, v_items, cfg.vat_mode, cfg.default_vat_rate) loop
    v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'devoluciones_ventas', '*', s.store_id), v.net, 'Devolución');
    if v.vat <> 0 then
      v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'iva_df', acc_rate_text(v.rate), s.store_id),
                                     v.vat, 'IVA ' || acc_rate_text(v.rate) || ' %');
    end if;
  end loop;

  v_acc := least(coalesce(r.account_credited, 0), r.total);
  v_rest := r.total - v_acc;
  if v_acc > 0 then
    v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'cobro', 'account', s.store_id), -v_acc, 'A cuenta corriente');
  end if;
  if v_rest > 0 then
    v_lines := v_lines || acc_line(
      acc_account_for(p_tenant, 'cobro',
                      case r.refund_method when 'store_credit' then 'store_credit'
                                           when 'account' then 'account'
                                           when 'mercadopago' then '*:mercadopago'
                                           else 'cash' end,
                      s.store_id),
      -v_rest, case when r.refund_method = 'mercadopago' then 'Reintegro por Mercado Pago' else 'Reintegro' end);
  end if;

  if cfg.cmv_mode = 'perpetual' then
    -- H161: el costo con el que salió (el del renglón de la venta).
    select round(coalesce(sum(ri.quantity * coalesce(si.unit_cost, pr.cost, 0)), 0), 2) into v_cost
      from sale_return_items ri
      join sale_items si on si.id = ri.sale_item_id
      left join products pr on pr.id = si.product_id
     where ri.return_id = r.id and ri.restock = 'stock';
    if v_cost > 0 then
      v_lines := v_lines
        || acc_line(acc_account_for(p_tenant, 'mercaderias', '*', s.store_id), v_cost, 'Reingreso de mercadería')
        || acc_line(acc_account_for(p_tenant, 'cmv', '*', s.store_id), -v_cost, 'Costo de lo devuelto');
    end if;
  end if;

  perform acc_post(p_tenant, acc_ar_date(r.created_at), 'sale_return', r.id, 'return',
                   'Devolución #' || r.number || ' de la venta #' || s.number, s.store_id, v_lines);
end;
$$;
revoke all on function acc_sync_sale_return(uuid, uuid) from public, anon, authenticated;
