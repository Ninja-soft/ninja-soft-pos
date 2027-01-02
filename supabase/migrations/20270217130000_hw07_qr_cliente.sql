-- =============================================================================
-- HW-07 · ADR-327: credencial QR del cliente (`NSP1:cu:<token>`).
--
-- El QR NO lleva el id del cliente ni datos personales: lleva un token
-- aleatorio (UUID v4, 122 bits) propio de la credencial. Se puede rotar (el QR
-- viejo deja de andar) o revocar. Escaneado en el POS, el token se resuelve con
-- customer_qr_resolve(), que sólo busca dentro del negocio activo del usuario
-- (current_tenant_id() ya valida la membresía, H118) y devuelve id + nombre o
-- null, sin distinguir "no existe" de "es de otro negocio".
--
-- BASE dentro de `clientes` (sin feature nueva): se chequea
-- tenant_has_feature_for(tenant, 'clientes') en el servidor.
--
-- Partes:
--   A) customer_qr_credentials (RLS activa, sin grants a anon/authenticated:
--      todo pasa por las RPC).
--   B) customer_qr_issue(p_customer_id, p_rotate): crea / rota / reactiva.
--   C) customer_qr_revoke(p_customer_id): baja lógica de la credencial.
--   D) customer_qr_resolve(p_token): token → {id, name} o null.
-- No recrea funciones existentes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Tabla
-- -----------------------------------------------------------------------------
create table if not exists customer_qr_credentials (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id) on delete cascade,
  customer_id uuid not null references customers(id) on delete cascade,
  token       uuid not null default gen_random_uuid(),
  created_by  uuid default auth.uid(),
  created_at  timestamptz not null default now(),
  rotated_at  timestamptz,
  deleted_at  timestamptz,
  constraint customer_qr_credentials_customer_key unique (customer_id),
  constraint customer_qr_credentials_token_key unique (token)
);
comment on table customer_qr_credentials is
  'HW-07 (ADR-327): credencial QR del cliente. El QR lleva `token` (aleatorio, rotable), nunca el id del cliente. Sin acceso directo: customer_qr_issue / customer_qr_revoke / customer_qr_resolve. service_role only (RLS sin policy a propósito, SEC-17)';

-- SEC-19: toda FK con su índice (customer_id ya lo tiene por el unique).
create index if not exists customer_qr_credentials_tenant_idx on customer_qr_credentials (tenant_id);

alter table customer_qr_credentials enable row level security;
revoke all on customer_qr_credentials from anon, authenticated;
grant all on customer_qr_credentials to service_role;

-- -----------------------------------------------------------------------------
-- B) Emitir / rotar
-- -----------------------------------------------------------------------------
create or replace function customer_qr_issue(p_customer_id uuid, p_rotate boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_row    customer_qr_credentials%rowtype;
  v_action text;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  -- OPS-27b: el rol se valida antes de buscar la fila (ADR-267).
  if member_role_in(v_tenant) is null then raise exception 'forbidden' using errcode = '42501'; end if;
  if member_role_in(v_tenant) = 'viewer' then
    raise exception 'forbidden_read_only' using errcode = '42501';
  end if;
  if is_driver_member() then raise exception 'forbidden' using errcode = '42501'; end if;
  perform assert_staff_operational();
  if not tenant_has_feature_for(v_tenant, 'clientes') then
    raise exception 'feature_not_in_plan: clientes' using errcode = '42501';
  end if;
  if not exists (select 1 from customers c
                  where c.id = p_customer_id and c.tenant_id = v_tenant and c.deleted_at is null) then
    raise exception 'customer_not_found';
  end if;

  select * into v_row from customer_qr_credentials
   where customer_id = p_customer_id and tenant_id = v_tenant
   for update;

  if not found then
    insert into customer_qr_credentials (tenant_id, customer_id, created_by)
    values (v_tenant, p_customer_id, auth.uid())
    returning * into v_row;
    v_action := 'customer_qr_issued';
  elsif v_row.deleted_at is not null or coalesce(p_rotate, false) then
    update customer_qr_credentials
       set token = gen_random_uuid(), rotated_at = now(), deleted_at = null
     where id = v_row.id
    returning * into v_row;
    v_action := case when coalesce(p_rotate, false) then 'customer_qr_rotated' else 'customer_qr_issued' end;
  end if;

  -- Sólo se audita lo que cambia (ver la credencial vigente no escribe). El
  -- token no va a la auditoría.
  if v_action is not null then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), 'customers', p_customer_id, v_action,
            jsonb_build_object('credential_id', v_row.id));
  end if;

  return jsonb_build_object('token', v_row.token, 'created_at', v_row.created_at, 'rotated_at', v_row.rotated_at);
end;
$$;
revoke all on function customer_qr_issue(uuid, boolean) from public, anon;
grant execute on function customer_qr_issue(uuid, boolean) to authenticated;

-- -----------------------------------------------------------------------------
-- C) Revocar
-- -----------------------------------------------------------------------------
create or replace function customer_qr_revoke(p_customer_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_id     uuid;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  if member_role_in(v_tenant) is null then raise exception 'forbidden' using errcode = '42501'; end if;
  if member_role_in(v_tenant) = 'viewer' then
    raise exception 'forbidden_read_only' using errcode = '42501';
  end if;
  if is_driver_member() then raise exception 'forbidden' using errcode = '42501'; end if;
  perform assert_staff_operational();

  update customer_qr_credentials
     set deleted_at = now()
   where customer_id = p_customer_id and tenant_id = v_tenant and deleted_at is null
  returning id into v_id;
  if v_id is null then return false; end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'customers', p_customer_id, 'customer_qr_revoked',
          jsonb_build_object('credential_id', v_id));
  return true;
end;
$$;
revoke all on function customer_qr_revoke(uuid) from public, anon;
grant execute on function customer_qr_revoke(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- D) Resolver el QR escaneado
-- -----------------------------------------------------------------------------
-- null = no se encontró (token inexistente, revocado, rotado, de otro negocio,
-- cliente dado de baja o sin membresía): el POS muestra "Cliente no
-- encontrado" sin dar más pistas.
create or replace function customer_qr_resolve(p_token uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_out    jsonb;
begin
  if v_tenant is null or auth.uid() is null or p_token is null then return null; end if;
  if member_role_in(v_tenant) is null or is_driver_member() then return null; end if;
  if not tenant_has_feature_for(v_tenant, 'clientes') then return null; end if;
  select jsonb_build_object('id', c.id, 'name', c.name) into v_out
    from customer_qr_credentials q
    join customers c on c.id = q.customer_id and c.tenant_id = q.tenant_id
   where q.token = p_token
     and q.tenant_id = v_tenant
     and q.deleted_at is null
     and c.deleted_at is null;
  return v_out;
end;
$$;
revoke all on function customer_qr_resolve(uuid) from public, anon;
grant execute on function customer_qr_resolve(uuid) to authenticated;
