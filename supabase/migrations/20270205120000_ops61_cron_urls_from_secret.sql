-- OPS-61 (ADR-242): los crons viejos dejan de tener la URL de las Edge fija.
--
-- Prod (2026-12-27): 19 jobs pg_cron hacen
--   net.http_post(url := 'https://<ref>.supabase.co/functions/v1/<fn>', ...)
-- con el host del proyecto escrito en el command (account-reminders,
-- alerts-email, arca-wsfe, audit-anchor, catalog-sync-continue,
-- delivery-channels, dispatch-system-emails, ml-full-sync, ml-reconcile,
-- ml-reputation, ml-tokens, ml-worker, nubceo-sync, pending-charges-sync,
-- platform-fx-sync, platform-mp-amount-sync, platform-mp-reconcile,
-- settlements-sync, shipping-worker). Los headers ya salen de
-- platform_secrets('internal_cron') (apikey / token); sólo la URL es literal.
--
-- Esta migración reescribe en cada uno SÓLO el prefijo de la URL por
--   (select secrets ->> 'url' from platform_secrets where key = 'internal_cron') || '/functions/v1/<fn>'
-- la misma forma que exige ADR-208 a los crons nuevos. El resto del command
-- (headers, body, timeout, el WHERE de guarda) queda igual. Se usa
-- cron.alter_job(jobid, command := ...): conserva jobid, jobname, schedule,
-- active, usuario e historial (es el mismo efecto que unschedule + schedule
-- por jobname, sin la ventana sin job). Idempotente: una segunda corrida no
-- encuentra URLs literales y no hace nada; los jobs que no existen no se tocan.
--
-- FALLA SEGURO. Si falta platform_secrets.internal_cron ->> 'url', los jobs
-- reescritos quedarían sin destino (todos los crons de cobro, facturación y
-- email parados en silencio). Por eso:
--   * En una base con historia (alguna corrida de hace más de 1 h en
--     cron.job_run_details, o algún usuario de auth de hace más de 1 día: prod,
--     o un dev local viejo) y jobs por reescribir,
--     sin `url` la migración aborta con un mensaje claro y no cambia nada.
--   * En una base recién creada (CI, `supabase db reset`, un branch) no hay
--     historia: reescribe igual y esos crons quedan sin URL, es decir, ya no le
--     pegan a las Edge de prod (arregla de raíz lo que ADR-208 tapa con
--     scripts/db/unschedule-prod-crons.mjs).
--   * Si la `url` está pero no tiene forma de origen (`https://host[:puerto]`,
--     sin path ni barra final), aborta siempre.
--   * Si después de reescribir queda algún job con un host *.supabase.co
--     literal (una forma que esta regla no reconoce), aborta: no queda a medias.
--     Las URLs https de terceros no se tocan.
--
-- PASO PREVIO EN PROD: cargar la url (merge jsonb, sin tocar token ni apikey):
--   update platform_secrets
--      set secrets = secrets || jsonb_build_object('url', 'https://<ref>.supabase.co')
--    where key = 'internal_cron';
--
-- Rollback: ver ADR-242 (reemplazo inverso con cron.alter_job).

create or replace function public.cron_edge_urls_from_secret(p_require_url boolean default true)
returns integer
language plpgsql
volatile
security invoker
set search_path = ''
as $function$
declare
  -- Prefijo literal de las Edge de cualquier proyecto Supabase hospedado.
  c_literal constant text := '''https://[a-z0-9-]+\.supabase\.co/functions/v1/';
  c_from_secret constant text :=
    '(select secrets ->> ''url'' from platform_secrets where key = ''internal_cron'') || ''/functions/v1/';
  v_url text;
  v_pending integer;
  v_done integer := 0;
  v_left text;
  r record;
begin
  if pg_catalog.to_regclass('cron.job') is null then
    return 0;
  end if;

  select nullif(pg_catalog.btrim(s.secrets ->> 'url'), '')
    into v_url
    from public.platform_secrets s
   where s.key = 'internal_cron';

  if v_url is not null and v_url !~ '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$' then
    raise exception 'OPS-61: platform_secrets.internal_cron.url no es un origen válido (https://host, sin path ni barra final). No se reescribió ningún cron.';
  end if;

  select count(*) into v_pending from cron.job j where j.command ~ c_literal;

  if v_pending > 0 and v_url is null and p_require_url then
    raise exception 'OPS-61: falta platform_secrets.internal_cron.url y hay % jobs pg_cron con la URL de las Edge fija. Cargá la url antes de aplicar: update platform_secrets set secrets = secrets || jsonb_build_object(''url'', ''https://<ref>.supabase.co'') where key = ''internal_cron''; No se reescribió ningún cron.', v_pending;
  end if;

  for r in
    select j.jobid, j.jobname, j.command from cron.job j where j.command ~ c_literal order by j.jobid
  loop
    perform cron.alter_job(
      job_id := r.jobid,
      command := pg_catalog.regexp_replace(r.command, c_literal, c_from_secret, 'g')
    );
    v_done := v_done + 1;
    raise notice 'OPS-61: % (job %) lee la URL de platform_secrets.internal_cron', r.jobname, r.jobid;
  end loop;

  select pg_catalog.string_agg(j.jobname, ', ' order by j.jobname)
    into v_left
    from cron.job j
   where j.command ~* 'https?://[a-z0-9-]+\.supabase\.co';
  if v_left is not null then
    raise exception 'OPS-61: quedan jobs pg_cron con una URL de Supabase literal que esta regla no reconoce: %. Se revierte todo.', v_left;
  end if;

  if v_done > 0 and v_url is null then
    raise notice 'OPS-61: base sin internal_cron.url (nueva): % jobs quedan sin destino hasta cargarla.', v_done;
  end if;
  return v_done;
end;
$function$;

comment on function public.cron_edge_urls_from_secret(boolean) is
  'OPS-61 (ADR-242): reescribe los jobs pg_cron con la URL de las Edge fija para que la lean de platform_secrets.internal_cron ->> ''url''. Con p_require_url y sin url, aborta. Idempotente.';

revoke all on function public.cron_edge_urls_from_secret(boolean) from public, anon, authenticated, service_role;

do $ops61$
declare
  v_established boolean;
  v_n integer;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'OPS-61: pg_cron no disponible; no hay crons que reescribir.';
    return;
  end if;
  -- Base con historia (prod, dev viejo): la url es obligatoria. Base nueva: no.
  -- Dos señales independientes; basta una para exigir la url (falla cerrado):
  -- corridas de cron de hace más de 1 h, o usuarios de auth de hace más de 1 día.
  v_established := exists (
    select 1 from cron.job_run_details d where d.start_time < now() - interval '1 hour'
  );
  if not v_established and pg_catalog.to_regclass('auth.users') is not null then
    execute 'select exists (select 1 from auth.users where created_at < now() - interval ''1 day'')'
      into v_established;
  end if;
  v_n := public.cron_edge_urls_from_secret(p_require_url := v_established);
  raise notice 'OPS-61: % jobs reescritos (base con historia: %).', v_n, v_established;
end;
$ops61$;
