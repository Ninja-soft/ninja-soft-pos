-- =============================================================================
-- PAY-26 · El barrido de intents vencidos suma los proveedores restantes
-- =============================================================================
-- PAY-01 (20270119100200) dejó afuera de payment_intents_expire_sweep() a
-- Talo, Ualá Bis, Viumi, Directo, GO Cuotas, Getnet, Pagos360, Nave / Nave
-- Point y Mercado Pago Point porque sus Edges sólo acreditaban un pago sobre un
-- intent 'pending': vencerlos perdía el pago tardío.
--
-- Con PAY-26 (ADR-282) esas Edges aceptan 'expired' como estado de origen de
-- una aprobación verificada (_shared/intentTransitions.ts): los from-lists de
-- *_server.ts, getnet_webhook / getnet / getnet_checkout, el sync de Pagos360,
-- el gate de syncIntent de Nave y el poll de mp_point. Una aprobación tardía
-- queda 'approved' (Cobros QR la muestra como "aprobado sin venta"); un vencido
-- nunca pasa a rejected / cancelled. Ahora se pueden vencer.
--
-- Se recrea la función con el MISMO cuerpo de PAY-01: sólo cambia la lista de
-- proveedores y Talo (transferencia a CVU) usa la ventana de 4 días del cupón.
-- Mismos SECURITY DEFINER, search_path fijo y grants (sólo service_role). El
-- cron `payment-intents-expire` llama a la función por nombre: no se toca.
-- =============================================================================

create or replace function public.payment_intents_expire_sweep()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_counts jsonb;
  v_total int;
begin
  with cand as (
    select i.id
      from mp_payment_intents i
     where i.status = 'pending'
       -- PAY-26: desde 'talo' en adelante, sus Edges ya acreditan una
       -- aprobación tardía sobre un intent vencido.
       and i.provider_key in ('mercadopago', 'mp_cupon', 'mobbex', 'modo', 'dlocalgo', 'payway', 'clover',
                              'talo', 'ualabis', 'viumi', 'directo', 'gocuotas', 'getnet',
                              'pagos360', 'nave', 'nave_point', 'mercadopago_point')
       and i.created_at < now() - case
             when i.provider_key in ('mp_cupon', 'talo') then interval '4 days'
             else interval '72 hours'
           end
       and not exists (
             select 1 from pending_charges pc
              where pc.intent_id = i.id
                and pc.deleted_at is null
                and pc.status in ('waiting', 'paid'))
       and not exists (
             select 1 from paused_sale_payments psp
              where psp.intent_id = i.id
                and psp.status <> 'used')
       and not exists (
             select 1 from ml_perception_charges mpc
              where mpc.intent_id = i.id
                and mpc.status = 'link_sent')
     for update of i skip locked
  ),
  expired as (
    update mp_payment_intents i
       set status = 'expired', updated_at = now()
      from cand
     where i.id = cand.id
       and i.status = 'pending'
    returning i.provider_key
  )
  select coalesce(jsonb_object_agg(provider_key, n), '{}'::jsonb), coalesce(sum(n), 0)::int
    into v_counts, v_total
    from (select provider_key, count(*) as n from expired group by provider_key) s;

  if v_total > 0 then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (null, null, 'payment_intents', null, 'payment_intents_expired',
            jsonb_build_object('total', v_total, 'by_provider', v_counts));
  end if;

  return jsonb_build_object('total', v_total, 'by_provider', v_counts);
end;
$$;

revoke all on function public.payment_intents_expire_sweep() from public, anon, authenticated;
grant execute on function public.payment_intents_expire_sweep() to service_role;
