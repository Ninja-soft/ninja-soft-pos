-- =============================================================================
-- 20270207230000_plt50_pendientes_fecha_corte  (F24 · H161 · PLT-50)
--
-- Comprobantes pendientes de cuenta corriente a una fecha de corte. ADR-174
-- dejó afuera reusar account_aging(p_as_of): esa fecha sólo corre los días de
-- mora y el saldo sigue siendo el de hoy. Esto es un corte histórico propio.
--
-- account_pending_at(p_as_of, p_customer, p_store):
--   · Comprobantes = débitos (cargo, interés, ajuste débito) y créditos
--     imputables (cobro, ajuste crédito) emitidos hasta p_as_of, sin anulados.
--   · Saldo de un débito a la fecha = monto − imputaciones vigentes cuyo cobro
--     es de esa fecha o anterior + reversas / condonaciones hijas de esa fecha
--     o anterior. Saldo de un crédito = monto − imputaciones vigentes a débitos
--     de esa fecha o anterior (queda negativo: plata a favor sin imputar).
--   · Fechas: la del comprobante (fecha local de Argentina del movimiento) y,
--     para la imputación, la del cobro que imputa, NO la de creación de la fila
--     de imputación (account_reconcile las libera y vuelve a crear).
--   · Con esa regla, a hoy la suma de los saldos es exactamente la suma de
--     los saldos de los clientes (account_balance): cada imputación cuenta del
--     lado del débito y del crédito o de ninguno.
--   · Anulados (voided_at): no cuentan en ninguna fecha (igual que el saldo).
--     Sólo se anulan cobros (account_void_payment / recibo, que liberan sus
--     imputaciones); los débitos se corrigen con reversas hijas, que cuentan.
--   · Devuelve los que tienen saldo distinto de 0, con días de mora a la fecha.
--
-- Control en el servidor: _report_guard('reports.view', 'cuenta_corriente')
-- (tenant, capacidad, plan) y report_store_filter(p_store) (sucursales del
-- usuario). Un débito es de la sucursal de su venta (o la de la venta del
-- cargo padre); un crédito, de la del turno de caja en que se cobró. Con
-- filtro de sucursal, lo que no tiene sucursal queda afuera (como
-- report_collections).
--
-- Sólo lectura; compatible hacia atrás (función nueva, nada cambia).
-- =============================================================================

create or replace function public.account_pending_at(
  p_as_of    date,
  p_customer uuid default null,
  p_store    uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := _report_guard('reports.view', 'cuenta_corriente');
  v_as_of  date := coalesce(p_as_of, account_today());
  v_cut    timestamptz;
  v_ids    uuid[];
  v_limit  constant int := 5000;
  v_out    jsonb;
begin
  if v_as_of > account_today() then
    raise exception 'invalid_date' using errcode = 'check_violation';
  end if;
  v_ids := report_store_filter(p_store);
  -- Primer instante del día siguiente a la fecha de corte, en hora argentina.
  v_cut := ((v_as_of + 1)::timestamp at time zone 'America/Argentina/Buenos_Aires');

  with mv as (
    select m.id, m.customer_id, m.kind, m.delta, m.due_date, m.created_at, m.sale_id,
           m.parent_id, m.cash_shift_id, m.receipt_no, m.receipt_parent_id
      from customer_account_movements m
     where m.tenant_id = v_tenant
       and m.voided_at is null
       and m.created_at < v_cut
       and m.kind in ('charge', 'interest', 'adjust_debit', 'payment', 'adjust_credit')
       and (p_customer is null or m.customer_id = p_customer)
  ),
  docs as (
    select d.*,
           case
             when d.kind in ('charge', 'interest', 'adjust_debit') then
               round(d.delta
                 - coalesce((select sum(a.amount)
                               from customer_account_allocations a
                               join customer_account_movements pm on pm.id = a.payment_id
                              where a.charge_id = d.id and a.released_at is null
                                and pm.voided_at is null and pm.created_at < v_cut), 0)
                 + coalesce((select sum(ch.delta)
                               from customer_account_movements ch
                              where ch.parent_id = d.id and ch.voided_at is null
                                and ch.kind in ('reversal', 'interest_waiver')
                                and ch.created_at < v_cut), 0), 2)
             else
               round(d.delta
                 + coalesce((select sum(a.amount)
                               from customer_account_allocations a
                               join customer_account_movements cm on cm.id = a.charge_id
                              where a.payment_id = d.id and a.released_at is null
                                and cm.voided_at is null and cm.created_at < v_cut), 0), 2)
           end as pending,
           case
             when d.kind in ('payment', 'adjust_credit') then
               (select cs.store_id from cash_shifts cs where cs.id = d.cash_shift_id)
             else
               (select s.store_id from sales s
                 where s.id = coalesce(d.sale_id,
                                       (select pm.sale_id from customer_account_movements pm where pm.id = d.parent_id)))
           end as store_id
      from mv d
  ),
  open_docs as (
    select o.*,
           (o.created_at at time zone 'America/Argentina/Buenos_Aires')::date as doc_date,
           case when o.kind in ('charge', 'interest', 'adjust_debit') and o.due_date is not null
                then greatest(v_as_of - o.due_date, 0) else 0 end as days_overdue
      from docs o
     where o.pending <> 0
       and (v_ids is null or o.store_id = any (v_ids))
  ),
  per as (
    select od.customer_id,
           round(sum(od.pending), 2) as pending,
           round(coalesce(sum(od.pending) filter (where od.pending > 0), 0), 2) as debit,
           round(coalesce(sum(od.pending) filter (where od.pending < 0), 0), 2) as credit,
           round(coalesce(sum(od.pending) filter (where od.days_overdue > 0), 0), 2) as overdue,
           coalesce(max(od.days_overdue), 0) as max_days,
           min(od.due_date) filter (where od.days_overdue > 0) as oldest_due,
           count(*) as n
      from open_docs od
     group by od.customer_id
  ),
  det as (
    select od.*, c.name as customer_name,
           coalesce(od.receipt_no,
                    (select r.receipt_no from customer_account_movements r where r.id = od.receipt_parent_id)) as receipt
      from open_docs od
      left join customers c on c.id = od.customer_id
     order by c.name nulls last, od.customer_id, od.created_at, od.id
     limit v_limit
  )
  select jsonb_build_object(
    'as_of', v_as_of,
    'totals', jsonb_build_object(
      'pending', coalesce((select round(sum(pending), 2) from per), 0),
      'debit', coalesce((select round(sum(debit), 2) from per), 0),
      'credit', coalesce((select round(sum(credit), 2) from per), 0),
      'overdue', coalesce((select round(sum(overdue), 2) from per), 0),
      'customers', (select count(*) from per),
      'documents', coalesce((select sum(n) from per), 0)),
    'truncated', coalesce((select sum(n) from per), 0) > v_limit,
    'by_customer', coalesce((
      select jsonb_agg(jsonb_build_object(
               'customer_id', p.customer_id, 'name', c.name,
               'pending', p.pending, 'debit', p.debit, 'credit', p.credit,
               'overdue', p.overdue, 'max_days_overdue', p.max_days,
               'oldest_due', p.oldest_due, 'documents', p.n)
             order by p.pending desc, c.name)
        from per p left join customers c on c.id = p.customer_id), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', x.id, 'customer_id', x.customer_id, 'customer_name', x.customer_name,
               'kind', x.kind, 'date', x.doc_date, 'due_date', x.due_date,
               'receipt_no', x.receipt, 'sale_id', x.sale_id,
               'amount', round(x.delta, 2), 'pending', x.pending,
               'days_overdue', x.days_overdue)
             order by x.customer_name nulls last, x.customer_id, x.created_at, x.id)
        from det x), '[]'::jsonb))
    into v_out;
  return v_out;
end;
$$;

comment on function public.account_pending_at(date, uuid, uuid) is
  'PLT-50 (H161): comprobantes de cuenta corriente con saldo a una fecha de corte (fecha del comprobante y del cobro que imputa). reports.view + cuenta_corriente + sucursales del usuario.';

revoke all on function public.account_pending_at(date, uuid, uuid) from public, anon;
grant execute on function public.account_pending_at(date, uuid, uuid) to authenticated;
