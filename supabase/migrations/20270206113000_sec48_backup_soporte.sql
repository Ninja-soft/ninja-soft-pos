-- =============================================================================
-- SEC-48 · `backup` y `soporte_prioritario` pasan a ser funciones reales (ADR-247)
-- =============================================================================
-- Hasta acá las dos keys se prometían en la comparación de planes sin existir
-- (MARKETING-FUTURO, SEC-47). Decisión de Lucas:
--
--   * backup = export diario descargable de los datos del negocio.
--       - Edge tenant_backup_run (cron `tenant-backup`, 04:09 a 05:59 ART cada
--         10 min): por cada negocio con la feature que todavía no tiene el
--         backup del día (tenant_backup_due_tenants), arma un ZIP con CSV por
--         tabla y lo sube al bucket PRIVADO tenant-backups en
--         <tenant_id>/<AAAA-MM-DD>.zip. Deja la fila en tenant_backups.
--         Retención 7 días: borra el objeto y da de baja lógica la fila.
--       - Panel del dueño (Configuración › Backups): tenant_backups_list()
--         lista los últimos 7; la Edge tenant_backup_download firma una URL
--         corta (60 s) después de tenant_backup_authorize_download(), que
--         valida rol + feature y escribe audit_logs.
--   * soporte_prioritario = soporte por WhatsApp con respuesta en menos de
--     4 h hábiles.
--       - El número es un setting de plataforma (system_settings
--         'support_whatsapp', vacío por defecto). Lo carga el staff desde el
--         panel interno (internal_support_whatsapp_save, audita).
--       - tenant_priority_support() devuelve el número SÓLO si el negocio
--         tiene la feature (gating server-side).
--
-- Gating real: tenant_has_feature_for(tenant, 'backup' | 'soporte_prioritario')
-- en tenant_backup_due_tenants, tenant_backups_list,
-- tenant_backup_authorize_download y tenant_priority_support.
-- Multi-tenant: tenant_backups sin acceso del Data API (sólo RPC / service_role);
-- el tenant sale siempre de current_tenant_id(), nunca de un argumento.
-- Aditiva e idempotente: no toca tablas ni funciones existentes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Bucket privado (sin policies en storage.objects: sólo service_role).
--    El dueño descarga con una URL firmada que arma la Edge.
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tenant-backups', 'tenant-backups', false, 52428800, array['application/zip'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- -----------------------------------------------------------------------------
-- B) Registro de backups por negocio.
-- -----------------------------------------------------------------------------
create table if not exists public.tenant_backups (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenants(id) on delete cascade,
  -- Día (hora Argentina) que respalda: uno por negocio y por día.
  backup_date date not null,
  -- Ruta dentro del bucket tenant-backups; siempre bajo la carpeta del negocio.
  object_path text not null check (object_path like tenant_id::text || '/%'),
  size_bytes  bigint not null default 0 check (size_bytes >= 0),
  -- { "productos": 120, "ventas": 3400, ... } filas exportadas por archivo.
  row_counts  jsonb not null default '{}'::jsonb check (jsonb_typeof(row_counts) = 'object'),
  -- Archivos que llegaron al tope de filas (el export se cortó ahí).
  truncated   text[] not null default '{}',
  created_at  timestamptz not null default now(),
  -- Baja lógica al vencer la retención (el objeto se borra del bucket).
  deleted_at  timestamptz,
  constraint tenant_backups_tenant_date_key unique (tenant_id, backup_date)
);

comment on table public.tenant_backups is
  'SEC-48 (ADR-247): export diario de los datos del negocio (feature backup). Un ZIP por negocio y por día en el bucket privado tenant-backups. Retención 7 días (deleted_at). Sin acceso del Data API: sólo RPC y service_role.';

create index if not exists tenant_backups_tenant_idx
  on public.tenant_backups (tenant_id, backup_date desc) where deleted_at is null;

alter table public.tenant_backups enable row level security;
revoke all on table public.tenant_backups from public, anon, authenticated;
grant all on table public.tenant_backups to service_role;

-- -----------------------------------------------------------------------------
-- C) Negocios que necesitan el backup del día (lo llama la Edge del cron).
--    Gating: sólo negocios vivos con la feature `backup` en su plan / addon /
--    flag. Sólo service_role.
-- -----------------------------------------------------------------------------
create or replace function public.tenant_backup_due_tenants(p_limit integer default 10)
returns table (tenant_id uuid, tenant_name text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select t.id, t.name
    from tenants t
   where t.deleted_at is null
     and t.status in ('trial', 'active', 'past_due')
     and tenant_has_feature_for(t.id, 'backup')
     and not exists (
           select 1 from tenant_backups b
            where b.tenant_id = t.id
              and b.backup_date = platform_ar_date(now()))
   order by t.id
   limit greatest(1, least(coalesce(p_limit, 10), 50));
$$;

comment on function public.tenant_backup_due_tenants(integer) is
  'SEC-48 (ADR-247): negocios vivos con la feature backup sin el backup de hoy (fecha AR). Sólo la Edge tenant_backup_run (service_role).';

revoke all on function public.tenant_backup_due_tenants(integer) from public, anon, authenticated;
grant execute on function public.tenant_backup_due_tenants(integer) to service_role;

-- -----------------------------------------------------------------------------
-- D) Panel del dueño: listar y autorizar la descarga.
--    Sólo owner / manager activos del negocio del JWT, con la feature.
-- -----------------------------------------------------------------------------
create or replace function public.tenant_backups_list()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
begin
  -- Rol: dueño o encargado del negocio actual (is_tenant_manager usa current_tenant_id()).
  if auth.uid() is null or v_tenant is null or not is_tenant_manager() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  -- Gating server-side: sin la feature no hay backups que listar.
  if not tenant_has_feature_for(v_tenant, 'backup') then
    raise exception 'feature_not_enabled' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'retention_days', 7,
    'backups', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', b.id,
               'backup_date', b.backup_date,
               'created_at', b.created_at,
               'size_bytes', b.size_bytes,
               'row_counts', b.row_counts,
               'truncated', to_jsonb(b.truncated)
             ) order by b.backup_date desc)
        from (select * from tenant_backups x
               where x.tenant_id = v_tenant and x.deleted_at is null
               order by x.backup_date desc
               limit 7) b
    ), '[]'::jsonb)
  );
end;
$$;

comment on function public.tenant_backups_list() is
  'SEC-48 (ADR-247): últimos 7 backups del negocio actual. Owner/manager con la feature backup.';

revoke all on function public.tenant_backups_list() from public, anon;
grant execute on function public.tenant_backups_list() to authenticated, service_role;

create or replace function public.tenant_backup_authorize_download(p_backup_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid    uuid := auth.uid();
  v_tenant uuid := current_tenant_id();
  v_row    tenant_backups%rowtype;
begin
  -- Mismo guard que el listado, y en el mismo orden (rol antes que datos).
  if v_uid is null or v_tenant is null or not is_tenant_manager() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'backup') then
    raise exception 'feature_not_enabled' using errcode = '42501';
  end if;

  -- Sólo un backup vigente del negocio actual (otro negocio = no existe).
  select * into v_row
    from tenant_backups b
   where b.id = p_backup_id
     and b.tenant_id = v_tenant
     and b.deleted_at is null;
  if not found then
    raise exception 'backup_not_found' using errcode = 'P0002';
  end if;

  -- Auditoría antes de responder (CLAUDE.md §3): quién bajó qué backup.
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, v_uid, 'tenant_backups', v_row.id, 'tenant_backup_downloaded',
          jsonb_build_object('backup_date', v_row.backup_date, 'size_bytes', v_row.size_bytes));

  return jsonb_build_object(
    'object_path', v_row.object_path,
    'file_name', 'backup-ninjapos-' || to_char(v_row.backup_date, 'YYYY-MM-DD') || '.zip'
  );
end;
$$;

comment on function public.tenant_backup_authorize_download(uuid) is
  'SEC-48 (ADR-247): valida owner/manager + feature backup y que el backup sea del negocio actual, escribe audit_logs y devuelve la ruta. La URL firmada la arma la Edge tenant_backup_download.';

revoke all on function public.tenant_backup_authorize_download(uuid) from public, anon;
grant execute on function public.tenant_backup_authorize_download(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- E) Soporte prioritario: número de WhatsApp de plataforma.
--    system_settings no tiene policies de escritura: sólo estas RPC.
-- -----------------------------------------------------------------------------
insert into public.system_settings (key, value)
values ('support_whatsapp', '""'::jsonb)
on conflict (key) do nothing;

-- Lo que ve el negocio. El número sale SÓLO con la feature en el plan.
create or replace function public.tenant_priority_support()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid     uuid := auth.uid();
  v_tenant  uuid := current_tenant_id();
  v_enabled boolean;
  v_number  text;
  v_name    text;
begin
  -- Cualquier miembro activo del negocio actual.
  if v_uid is null or v_tenant is null or not exists (
       select 1 from tenant_users tu
        where tu.tenant_id = v_tenant and tu.user_id = v_uid and tu.status = 'active') then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  v_enabled := tenant_has_feature_for(v_tenant, 'soporte_prioritario');
  select t.name into v_name from tenants t where t.id = v_tenant;

  if v_enabled then
    select nullif(s.value #>> '{}', '') into v_number
      from system_settings s where s.key = 'support_whatsapp';
  end if;

  return jsonb_build_object(
    'enabled', v_enabled,
    'whatsapp', v_number,
    'tenant_name', v_name,
    'tenant_short', left(v_tenant::text, 8),
    'response_hours', 4
  );
end;
$$;

comment on function public.tenant_priority_support() is
  'SEC-48 (ADR-247): soporte prioritario del negocio actual. whatsapp sólo si tiene la feature soporte_prioritario y el número está cargado.';

revoke all on function public.tenant_priority_support() from public, anon;
grant execute on function public.tenant_priority_support() to authenticated, service_role;

-- Panel interno: leer y guardar el número (staff con internal_scope()).
create or replace function public.internal_support_whatsapp_get()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or not internal_scope() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'whatsapp', coalesce((select s.value #>> '{}' from system_settings s where s.key = 'support_whatsapp'), ''),
    'updated_at', (select s.updated_at from system_settings s where s.key = 'support_whatsapp')
  );
end;
$$;

comment on function public.internal_support_whatsapp_get() is
  'SEC-48 (ADR-247): número de WhatsApp del soporte prioritario (system_settings support_whatsapp). Staff con internal_scope().';

revoke all on function public.internal_support_whatsapp_get() from public, anon;
grant execute on function public.internal_support_whatsapp_get() to authenticated, service_role;

create or replace function public.internal_support_whatsapp_save(p_number text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid    uuid := auth.uid();
  v_digits text := regexp_replace(coalesce(p_number, ''), '\D', '', 'g');
  v_before text;
begin
  -- Staff interno que no sea support (support ve, no cambia).
  if v_uid is null or not internal_scope() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if coalesce(internal_level(), 'admin') = 'support' then
    raise exception 'forbidden: read_only' using errcode = '42501';
  end if;
  -- Formato internacional sin '+' (wa.me): código de país + número, 10 a 15
  -- dígitos. Vacío = sin número (la tarjeta muestra "Próximamente").
  if v_digits <> '' and length(v_digits) not between 10 and 15 then
    raise exception 'invalid_whatsapp' using errcode = '22023';
  end if;

  select s.value #>> '{}' into v_before from system_settings s where s.key = 'support_whatsapp' for update;
  insert into system_settings (key, value, updated_at)
  values ('support_whatsapp', to_jsonb(v_digits), now())
  on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (null, v_uid, 'system_settings', null, 'support_whatsapp_saved',
          jsonb_build_object('whatsapp', coalesce(v_before, '')),
          jsonb_build_object('whatsapp', v_digits));

  return internal_support_whatsapp_get();
end;
$$;

comment on function public.internal_support_whatsapp_save(text) is
  'SEC-48 (ADR-247): guarda el WhatsApp del soporte prioritario (sólo dígitos, 10-15; vacío = sin número). Staff no support. Escribe audit_logs.';

revoke all on function public.internal_support_whatsapp_save(text) from public, anon;
grant execute on function public.internal_support_whatsapp_save(text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- F) Copy del catálogo de features (lo que se promete ahora es real).
-- -----------------------------------------------------------------------------
update public.features
   set description = 'Backup diario descargable de los datos del negocio (últimos 7 días)'
 where key = 'backup';
update public.features
   set description = 'Soporte por WhatsApp con respuesta en menos de 4 h hábiles'
 where key = 'soporte_prioritario';

-- -----------------------------------------------------------------------------
-- G) Cron: cada 10 min entre 07:09 y 08:59 UTC (04:09 a 05:59 ART), fuera de
--    los minutos de los otros jobs nocturnos. Cada corrida procesa hasta 10
--    negocios pendientes; la siguiente sigue con los que falten (idempotente:
--    unique (tenant_id, backup_date)). Mismo patrón que los demás crons
--    internos (X-Cron-Secret y anon key desde platform_secrets 'internal_cron').
--    La URL se arma en cada corrida desde platform_secrets('internal_cron')
--    ->> 'url' (ADR-208 / ADR-242): el job no lleva el host fijo. Sin `url`
--    cargada el http_post falla y no sale nada (prod ya la necesita por OPS-61).
--    Sin pg_cron o pg_net (CI, local) se omite.
-- -----------------------------------------------------------------------------
do $cron$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron no disponible; se omite tenant-backup.';
    return;
  end if;
  perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'tenant-backup';
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    raise notice 'pg_net no disponible; se omite tenant-backup.';
    return;
  end if;
  perform cron.schedule('tenant-backup', '9-59/10 7-8 * * *', $job$
    select net.http_post(
      url := (select secrets ->> 'url' from platform_secrets where key = 'internal_cron') || '/functions/v1/tenant_backup_run',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'apikey', (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'X-Cron-Secret', (select secrets ->> 'token' from platform_secrets where key = 'internal_cron')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
  $job$);
end;
$cron$;
