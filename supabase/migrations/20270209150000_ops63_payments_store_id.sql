-- =============================================================================
-- 20270209150000_ops63_payments_store_id  (OPS-63 · ADR-277)
--
-- Problema (OPS-44, docs/perf/explain-rpc-calientes-2026-12-30.md §1, H2): la
-- policy RESTRICTIVE payments_branch_scope (20261105100000, ADR-080) resolvía
-- la sucursal del cobro con
--   exists (select 1 from sales s where s.id = payments.sale_id
--            and s.store_id = any (user_allowed_store_ids()))
-- y el planner lo arma como un hashed SubPlan: por cada consulta de pagos lee
-- TODAS las ventas visibles del negocio, sin importar el rango pedido. Con
-- 100k ventas son 23 a 30 ms de un listado de 42 a 60 ms y crece lineal.
--
-- Solución: denormalizar la sucursal de la venta en el cobro.
--   A) payments.store_id uuid (FK a stores, nullable) + backfill desde sales.
--   B) Trigger BEFORE INSERT / UPDATE OF sale_id, tenant_id, store_id: el valor
--      SIEMPRE sale de la venta (nadie lo puede fijar a mano, ni por REST).
--      SECURITY DEFINER: lee la venta sin la RLS del que escribe, como la
--      leía la policy para el dueño. Sólo copia la sucursal si la venta es
--      del mismo negocio que el cobro; si no, queda null (invisible fuera del
--      panel interno, igual que antes: la RLS de sales escondía la venta).
--   C) sales.store_id no cambia en ninguna RPC, pero authenticated tiene
--      UPDATE sobre sales (policy FOR ALL): si cambia la sucursal o el negocio
--      de una venta, un trigger AFTER UPDATE lo propaga a sus cobros.
--   D) Índice (store_id, created_at desc): cubre la FK (SEC-19) y los listados
--      por sucursal y rango (la sucursal ya implica el negocio).
--   E) payments_branch_scope con la columna, misma semántica:
--        internal_scope()  OR  store_id = any (user_allowed_store_ids())
--      Equivalencia con la definición previa: payments.sale_id es NOT NULL con
--      FK a sales; sales.store_id es NOT NULL; la RLS de sales que aplicaba
--      dentro del exists era sales_tenant_isolation (tenant_id =
--      current_tenant_id(), que payments_tenant_isolation ya exige para el
--      cobro) AND sales_branch_scope (internal_scope() OR la misma lista). El
--      trigger exige sale.tenant_id = payments.tenant_id, así que la
--      condición de negocio de la venta queda cubierta.
--
-- Escritores de payments (create_sale, create_sale offline / sync, cobros de
-- cuenta corriente, devoluciones, webhooks de terminales, seeds): todos
-- insertan con sale_id y el trigger completa store_id; ninguno lo pasa.
-- Prod: ~350 cobros; backfill e índice son instantáneos (sin CONCURRENTLY).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Columna + backfill
-- -----------------------------------------------------------------------------
alter table public.payments
  add column if not exists store_id uuid references public.stores(id);

comment on column public.payments.store_id is
  'OPS-63 (ADR-277): sucursal de la venta (sales.store_id), denormalizada para payments_branch_scope. La completa el trigger payments_store_id_sync; no se escribe a mano.';

update public.payments p
   set store_id = s.store_id
  from public.sales s
 where s.id = p.sale_id
   and s.tenant_id = p.tenant_id
   and p.store_id is distinct from s.store_id;

-- -----------------------------------------------------------------------------
-- B) Trigger en payments: store_id sale siempre de la venta
-- -----------------------------------------------------------------------------
create or replace function public.trg_payments_store_id()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  new.store_id := (
    select s.store_id
      from public.sales s
     where s.id = new.sale_id
       and s.tenant_id = new.tenant_id
  );
  return new;
end;
$$;
revoke all on function public.trg_payments_store_id() from public, anon, authenticated;

drop trigger if exists payments_store_id_sync on public.payments;
create trigger payments_store_id_sync
  before insert or update of sale_id, tenant_id, store_id on public.payments
  for each row execute function public.trg_payments_store_id();

-- -----------------------------------------------------------------------------
-- C) Si cambia la sucursal (o el negocio) de una venta, sus cobros la siguen
-- -----------------------------------------------------------------------------
create or replace function public.trg_sales_store_id_propagate()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- El trigger de payments recalcula store_id desde la venta ya actualizada.
  update public.payments p
     set store_id = new.store_id
   where p.sale_id = new.id;
  return null;
end;
$$;
revoke all on function public.trg_sales_store_id_propagate() from public, anon, authenticated;

drop trigger if exists sales_store_id_propagate on public.sales;
create trigger sales_store_id_propagate
  after update of store_id, tenant_id on public.sales
  for each row
  when (old.store_id is distinct from new.store_id or old.tenant_id is distinct from new.tenant_id)
  execute function public.trg_sales_store_id_propagate();

-- -----------------------------------------------------------------------------
-- D) Índice: FK + listados por sucursal y rango
-- -----------------------------------------------------------------------------
create index if not exists payments_store_created_idx
  on public.payments (store_id, created_at desc);

-- -----------------------------------------------------------------------------
-- E) Policy RESTRICTIVE con la columna
-- -----------------------------------------------------------------------------
drop policy if exists payments_branch_scope on public.payments;
create policy payments_branch_scope on public.payments
  as restrictive for select
  using ((select public.internal_scope()) or store_id = any ((select public.user_allowed_store_ids())::uuid[]));
