-- =============================================================================
-- 20270211130000_pay15_estado_transacciones  (PAY-15 · H21b / F8 · ADR-290)
--
-- Estado central de las transacciones de cobro, DERIVADO (sin tabla nueva ni
-- backfill). Hoy el estado vive repartido entre mp_payment_intents.status,
-- payments, los reintegros (mp_refunds y las tablas de cada medio), las
-- disputas (payment_disputes) y la conciliación (settlement_lines,
-- payments.reconciled_at).
--
--   A) payment_tx_state(...): regla pura (IMMUTABLE). Espejo exacto en
--      lib/payments/txState.ts; la paridad la prueba
--      tests/integration/rls-payment-transactions.test.ts.
--   B) Vista payment_transactions_v (security_invoker = true): cada fila es
--      una transacción.
--        · source 'intent': cada mp_payment_intents (QR, links, Point, ...),
--          con su pago (payments.reference = id del intent) si lo hay.
--        · source 'payment': cobros con tarjeta o QR registrados sin intent
--          (method debit / credit / qr; terminal no integrada, QR estático).
--      Corre con los permisos de quien consulta: la RLS de cada tabla base
--      filtra por negocio (y por sucursal en payments / mp_refunds). Además,
--      para authenticated sólo devuelve filas al dueño / encargado (o al staff
--      con internal_scope()): disputas y liquidaciones son de esos roles, y un
--      cajero vería un estado calculado sin ellas.
--   C) Grants: SELECT a authenticated (sin escritura), nada a anon.
--
-- Conflicto entre fuentes: gana el estado más avanzado
-- (en_disputa > reversada > conciliada > autorizada). Sin datos de tarjeta
-- salvo marca y últimos 4.
--
-- Índices: todos los cruces usan índices existentes (mpi_tenant_idx,
-- payments_tenant_method_idx, payments_sale_idx, mp_refunds_intent_idx /
-- _payment_idx, *_refunds_intent_idx, payment_disputes_intent_idx /
-- _payment_idx, settlement_lines_intent_id_fk_idx / _payment_idx, PK de
-- mp_payment_intents). No se crea ninguno.
--
-- Aditiva: no toca tablas, policies ni funciones existentes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Regla de estado
-- -----------------------------------------------------------------------------
create or replace function public.payment_tx_state(
  p_intent_status   text,
  p_amount          numeric,
  p_refunded        numeric,
  p_open_dispute    boolean,
  p_chargeback_lost boolean,
  p_settled         boolean
)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    -- Sin señal de cobro: el intent no se aprobó y ninguna fuente dice que la
    -- plata se movió.
    when not (coalesce(p_intent_status, 'approved') = 'approved'
              or coalesce(p_settled, false)
              or coalesce(p_open_dispute, false)
              or coalesce(p_chargeback_lost, false)
              or coalesce(p_refunded, 0) > 0)
      then case p_intent_status
             when 'pending'  then 'iniciada'
             when 'rejected' then 'rechazada'
             else 'anulada' -- cancelled / expired
           end
    when coalesce(p_open_dispute, false) then 'en_disputa'
    when coalesce(p_chargeback_lost, false)
      or coalesce(p_refunded, 0) + 0.005 >= coalesce(p_amount, 0) then 'reversada'
    when coalesce(p_settled, false) then 'conciliada'
    else 'autorizada'
  end;
$$;

comment on function public.payment_tx_state(text, numeric, numeric, boolean, boolean, boolean) is
  'PAY-15 (ADR-290): estado central de una transacción (iniciada | autorizada | rechazada | reversada | anulada | conciliada | en_disputa). Espejo de lib/payments/txState.ts.';

revoke all on function public.payment_tx_state(text, numeric, numeric, boolean, boolean, boolean) from public, anon;
grant execute on function public.payment_tx_state(text, numeric, numeric, boolean, boolean, boolean) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- B) Vista
-- -----------------------------------------------------------------------------
create or replace view public.payment_transactions_v
with (security_invoker = true) as
select
  t.source,
  t.id,
  t.tenant_id,
  t.store_id,
  t.intent_id,
  t.payment_id,
  t.sale_id,
  t.provider_key,
  t.method,
  t.amount,
  least(round(r.refunded, 2), t.amount) as refunded,
  public.payment_tx_state(t.intent_status, t.amount, r.refunded, d.open_dispute, d.chargeback_lost,
                          coalesce(s.settled_at, t.reconciled_at) is not null) as state,
  t.intent_status,
  -- Sólo marca y últimos 4: nunca PAN, BIN ni titular.
  coalesce(nullif(t.card_voucher ->> 'marca', ''), s.card_brand) as card_brand,
  (select case when length(x.d) >= 4 then right(x.d, 4) end
     from (select regexp_replace(coalesce(nullif(t.card_voucher ->> 'ultimos4', ''), s.last4, ''), '\D', '', 'g') as d) x
  ) as card_last4,
  d.open_dispute as in_dispute,
  coalesce(s.settled_at, t.reconciled_at) as settled_at,
  t.created_at,
  t.updated_at
from (
  -- Transacciones con intent (la fila del intent manda; el pago es opcional).
  select 'intent'::text as source,
         i.id,
         i.tenant_id,
         coalesce(pay.store_id, i.secret_store_id) as store_id,
         i.id as intent_id,
         pay.id as payment_id,
         i.sale_id,
         i.provider_key,
         pay.method,
         i.amount,
         i.status as intent_status,
         coalesce(pay.card_voucher, '{}'::jsonb) as card_voucher,
         pay.reconciled_at,
         i.created_at,
         i.updated_at
    from public.mp_payment_intents i
    left join lateral (
      select p.id, p.store_id, p.method, p.card_voucher, p.reconciled_at
        from public.payments p
       where i.sale_id is not null
         and p.sale_id = i.sale_id
         and p.reference = i.id::text
       order by p.created_at
       limit 1
    ) pay on true
  union all
  -- Cobros con tarjeta o QR sin intent.
  select 'payment'::text,
         p.id,
         p.tenant_id,
         p.store_id,
         null::uuid,
         p.id,
         p.sale_id,
         coalesce(nullif(lower(p.card_voucher ->> 'adquirente'), ''), p.method),
         p.method,
         p.amount,
         null::text,
         p.card_voucher,
         p.reconciled_at,
         p.created_at,
         p.created_at
    from public.payments p
   where p.method in ('debit', 'credit', 'qr')
     and not exists (
       select 1 from public.mp_payment_intents it
        where it.id = case
                        when p.reference ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                          then p.reference::uuid
                      end)
) t
-- Reintegros hechos (no los pedidos en curso ni los fallidos).
left join lateral (
  select
    -- Patas de devolución (Mercado Pago y el medio original, ADR-067).
    coalesce((select sum(m.amount)
                from public.mp_refunds m
               where m.status in ('approved', 'in_process')
                 and (m.intent_id = t.intent_id or m.payment_id = t.payment_id)), 0)
    -- Devoluciones desde Cobros QR en la tabla del medio, sin contar dos veces
    -- la que pidió una pata ya contada arriba. Talo 'excess' devuelve un
    -- sobrepago: no reduce lo cobrado.
    + coalesce((select sum(x.amount)
                  from (
                    select tr.amount, tr.return_refund_id from public.talo_refunds tr
                     where tr.intent_id = t.intent_id and tr.status = 'refunded' and tr.kind <> 'excess'
                    union all
                    select u.amount, u.return_refund_id from public.ualabis_refunds u
                     where u.intent_id = t.intent_id and u.status = 'refunded'
                    union all
                    select dl.amount, dl.return_refund_id from public.dlocalgo_refunds dl
                     where dl.intent_id = t.intent_id and dl.status = 'refunded'
                    union all
                    select pw.amount, pw.return_refund_id from public.payway_refunds pw
                     where pw.intent_id = t.intent_id and pw.status = 'refunded'
                  ) x
                 where not exists (select 1 from public.mp_refunds m2
                                    where m2.id = x.return_refund_id
                                      and m2.status in ('approved', 'in_process'))), 0)
    -- Devoluciones hechas desde el panel del procesador (las del POS quedan
    -- con origin 'pos' y ya están en mp_refunds).
    + coalesce((select sum(pd.amount)
                  from public.payment_disputes pd
                 where pd.kind = 'refund' and pd.origin = 'provider' and pd.status = 'refunded'
                   and pd.deleted_at is null
                   and (pd.intent_id = t.intent_id or pd.payment_id = t.payment_id)), 0)
    as refunded
) r on true
-- Contracargos y reclamos.
left join lateral (
  select coalesce(bool_or(pd.kind in ('chargeback', 'claim') and pd.status in ('open', 'in_review')), false) as open_dispute,
         coalesce(bool_or(pd.kind = 'chargeback' and pd.status = 'lost'), false) as chargeback_lost
    from public.payment_disputes pd
   where pd.deleted_at is null
     and pd.kind in ('chargeback', 'claim')
     and (pd.intent_id = t.intent_id or pd.payment_id = t.payment_id)
) d on true
-- Liquidación conciliada.
left join lateral (
  select min(coalesce(sl.matched_at, sl.operation_at)) as settled_at,
         max(nullif(sl.card_brand, '')) as card_brand,
         max(nullif(sl.last4, '')) as last4
    from public.settlement_lines sl
   where sl.kind = 'payment'
     and sl.match_status = 'matched'
     and (sl.intent_id = t.intent_id or sl.payment_id = t.payment_id)
) s on true
where (select current_user) <> 'authenticated'
   or (select public.is_tenant_manager())
   or (select public.internal_scope());

comment on view public.payment_transactions_v is
  'PAY-15 (ADR-290): estado central de las transacciones de cobro, derivado de intents, pagos, reintegros, disputas y liquidaciones. security_invoker: filtra la RLS de las tablas base; authenticated sólo dueño / encargado o internal_scope(). Sin datos de tarjeta salvo marca y últimos 4.';

-- -----------------------------------------------------------------------------
-- C) Grants: sólo lectura
-- -----------------------------------------------------------------------------
revoke all on table public.payment_transactions_v from public;
revoke all on table public.payment_transactions_v from anon, authenticated;
grant select on table public.payment_transactions_v to authenticated;
grant select on table public.payment_transactions_v to service_role;
