-- SEC-70b (ADR-280): platform_request_mp_amount_sync() deja de tener la URL de
-- las Edge de producción escrita en el cuerpo.
--
-- 20270106100000_billing_robusto definió la función con el host del proyecto de
-- prod literal en net.http_post(url := ...). El trigger
-- platform_payments_mp_amount_sync la llama al aprobarse un platform_payments de
-- un negocio con suscripción MP, así que en dev local, staging o una base de CI
-- ese pago le pegaba a la Edge mp_update_subscription_amount de PRODUCCIÓN.
-- OPS-61 (ADR-242) sólo reescribió los jobs de cron.job; esta era la única
-- función (última definición de cada función en supabase/migrations/, y
-- pg_proc.prosrc de prod en lectura) con ese host.
--
-- Ahora arma la URL como los crons de OPS-61:
--   platform_secrets.internal_cron ->> 'url' || '/functions/v1/mp_update_subscription_amount'
-- con los mismos headers (apikey / token del mismo secreto). En prod la `url`
-- ya está cargada (paso previo de OPS-61) y es el mismo origen que estaba fijo:
-- el pedido es idéntico.
--
-- Sin `url` (base nueva, dev local) o con una `url` que no es un origen
-- (https://host[:puerto], sin path ni barra final): no llama, avisa con
-- WARNING y devuelve null, como ya hacía sin token / apikey. Nunca lanza: el
-- trigger sigue sin poder hacer fallar la aprobación del pago.
--
-- Misma firma, SECURITY DEFINER, search_path y grants (create or replace
-- conserva el ACL; el revoke se repite igual que en billing_robusto).
--
-- Rollback: recrear la definición de 20270106100000_billing_robusto.sql.

create or replace function public.platform_request_mp_amount_sync(p_reason text default null)
returns bigint
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sec jsonb;
  v_url text;
  v_id  bigint;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    return null;
  end if;
  select secrets into v_sec from platform_secrets where key = 'internal_cron';
  if coalesce(v_sec ->> 'token', '') = '' or coalesce(v_sec ->> 'apikey', '') = '' then
    return null;
  end if;
  v_url := nullif(btrim(v_sec ->> 'url'), '');
  if v_url is null then
    raise warning 'SEC-70b: falta platform_secrets.internal_cron.url; no se pide la sincronización del monto de MP (%).', coalesce(p_reason, 'manual');
    return null;
  end if;
  if v_url !~ '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$' then
    raise warning 'SEC-70b: platform_secrets.internal_cron.url no es un origen válido (https://host, sin path ni barra final); no se pide la sincronización del monto de MP (%).', coalesce(p_reason, 'manual');
    return null;
  end if;
  select net.http_post(
    url := v_url || '/functions/v1/mp_update_subscription_amount',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (v_sec ->> 'apikey'),
      'apikey', v_sec ->> 'apikey',
      'X-Cron-Secret', v_sec ->> 'token'),
    body := jsonb_build_object('mode', 'cron', 'reason', coalesce(p_reason, 'manual')),
    timeout_milliseconds := 60000) into v_id;
  return v_id;
end;
$function$;
revoke all on function public.platform_request_mp_amount_sync(text) from public, anon, authenticated;
