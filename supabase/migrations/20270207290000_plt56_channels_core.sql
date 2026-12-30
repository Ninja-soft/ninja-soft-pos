-- =============================================================================
-- PLT-56 · H170: capa genérica de conectores de ecommerce.
--
-- Hasta acá cada canal tenía su propio esquema (ml_* para Mercado Libre,
-- delivery_channel_* para los de delivery). Antes de sumar Tienda Nube
-- (PLT-57) se arma una capa común, a la que se enchufa cada provider con un
-- `ChannelConnector` (supabase/functions/_shared/channels/types.ts) y un
-- worker genérico (`channel_worker`) que despacha por provider.
--
-- A) channel_accounts: cuenta conectada por negocio y provider. Sucursal o
--    depósito del stock que se publica y lista de precios del canal.
--    `writes_enabled` arranca en false: una cuenta NUEVA es de sólo lectura
--    hasta que el dueño la habilita (la regla de PLT-55 / ADR-253 pasa a ser
--    de la capa, no de un canal).
-- B) channel_tokens: credenciales (DENY-ALL, sólo service_role), selladas
--    por la Edge con secretBox (ADR-206), igual que ml_tokens.
-- C) channel_product_links: producto/variante del POS <-> producto/variante
--    del canal.
-- D) channel_jobs: cola con lease (`locked_until`), intentos, dead letter
--    (`status = 'dead'` al agotar `max_attempts`) y coalescing por clave (a lo
--    sumo un pendiente por `dedupe_key`; el último valor gana).
-- E) RLS: lectura del negocio activo (la cola, sólo dueño o encargado); nadie
--    escribe por REST; trg_role_write_guard como en ml_*. Sin is_internal().
-- F) Scope: la sucursal, el depósito, la lista, el producto y la variante
--    tienen que ser del mismo negocio que la cuenta.
-- G) Cola (service_role): _channel_enqueue, channel_any_due,
--    channel_jobs_claim (cancela lo de cuentas dadas de baja, desconectadas o
--    sin la feature del provider), channel_job_finish.
-- H) Worker (service_role): channel_account_writes_enabled,
--    channel_link_snapshot, channel_link_pushed, channel_token_get,
--    channel_token_save, channel_account_upsert.
-- I) channel_account_set_writes: sólo el DUEÑO, auditado; al habilitar
--    reencola stock y precio de lo vinculado.
-- J) Triggers que encolan stock_push / price_push para los productos
--    vinculados (stock_movements, warehouse_stock, products, product_variants,
--    price_list_items y el alta del vínculo). Nunca frenan la operación.
--
-- Gating: la feature de cada provider se llama igual que el provider
-- (`tiendanube` la crea PLT-57). Sin la feature no se da de alta una cuenta
-- (channel_account_upsert), no se habilita la escritura y el worker cancela
-- los trabajos. Hoy ningún provider tiene feature: la capa queda inerte.
--
-- Mercado Libre NO se migra en este PR (sigue en ml_*; ADR-255 lo deja como
-- paso posterior). Sin funciones recreadas: compatible hacia atrás.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Cuentas.
-- -----------------------------------------------------------------------------
create table if not exists channel_accounts (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants(id) on delete cascade,
  provider         text not null check (provider ~ '^[a-z][a-z0-9_]{1,39}$'),
  external_id      text not null check (char_length(external_id) between 1 and 120),
  name             text not null default '' check (char_length(name) <= 160),
  status           text not null default 'active'
                     check (status in ('active', 'reauth_required', 'disconnected')),
  status_reason    text check (status_reason is null or char_length(status_reason) <= 500),
  -- PLT-56: sólo lectura por defecto. Lo cambia sólo el dueño (channel_account_set_writes).
  writes_enabled   boolean not null default false,
  stock_sync       boolean not null default true,
  price_sync       boolean not null default true,
  -- Stock que se publica: depósito (si no es el principal) o sucursal (default: la principal del negocio).
  store_id         uuid references stores(id) on delete set null,
  warehouse_id     uuid references warehouses(id) on delete set null,
  -- Precio del canal: lista propia o el precio del POS.
  price_list_id    uuid references price_lists(id) on delete set null,
  -- Configuración visible para el negocio: NUNCA secretos (van en channel_tokens).
  settings         jsonb not null default '{}'::jsonb
                     check (jsonb_typeof(settings) = 'object' and pg_column_size(settings) <= 16384),
  connected_by     uuid references public.users(id) on delete set null,
  connected_at     timestamptz not null default now(),
  last_sync_at     timestamptz,
  last_error       text check (last_error is null or char_length(last_error) <= 500),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  deleted_at       timestamptz
);
comment on table channel_accounts is
  'PLT-56 (ADR-255): cuentas de canales de ecommerce por negocio (Tienda Nube, WooCommerce…). Una cuenta externa en un solo negocio vigente. writes_enabled=false (default) = sólo lectura.';
comment on column channel_accounts.writes_enabled is
  'PLT-56: false = sólo lectura (el worker no escribe stock ni precio en el canal). Toda cuenta nueva arranca en false; lo cambia sólo el dueño con channel_account_set_writes.';

create unique index if not exists channel_accounts_external_uq
  on channel_accounts (provider, external_id) where deleted_at is null;
create index if not exists channel_accounts_tenant_idx on channel_accounts (tenant_id, provider) where deleted_at is null;
create index if not exists channel_accounts_store_idx on channel_accounts (store_id) where store_id is not null;
create index if not exists channel_accounts_warehouse_idx on channel_accounts (warehouse_id) where warehouse_id is not null;
create index if not exists channel_accounts_price_list_idx on channel_accounts (price_list_id) where price_list_id is not null;
create index if not exists channel_accounts_connected_by_idx on channel_accounts (connected_by) where connected_by is not null;

drop trigger if exists set_updated_at_channel_accounts on channel_accounts;
create trigger set_updated_at_channel_accounts before update on channel_accounts
  for each row execute function set_updated_at();

-- -----------------------------------------------------------------------------
-- B) Credenciales (DENY-ALL: sólo service_role).
-- -----------------------------------------------------------------------------
create table if not exists channel_tokens (
  account_id     uuid primary key references channel_accounts(id) on delete cascade,
  tenant_id      uuid not null references tenants(id) on delete cascade,
  access_token   text not null,
  refresh_token  text,
  scope          text check (scope is null or char_length(scope) <= 500),
  expires_at     timestamptz,
  last_error     text check (last_error is null or char_length(last_error) <= 500),
  updated_at     timestamptz not null default now(),
  deleted_at     timestamptz
);
create index if not exists channel_tokens_tenant_idx on channel_tokens (tenant_id);
comment on table channel_tokens is
  'PLT-56: credenciales de los canales, selladas por la Edge con secretBox (ADR-206). Sin policies ni grants: sólo service_role (channel_token_get / channel_token_save).';

-- -----------------------------------------------------------------------------
-- C) Vínculos producto POS <-> canal.
-- -----------------------------------------------------------------------------
create table if not exists channel_product_links (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants(id) on delete cascade,
  account_id           uuid not null references channel_accounts(id) on delete cascade,
  product_id           uuid not null references products(id) on delete cascade,
  variant_id           uuid references product_variants(id) on delete cascade,
  external_product_id  text not null check (char_length(external_product_id) between 1 and 120),
  external_variant_id  text check (external_variant_id is null or char_length(external_variant_id) between 1 and 120),
  external_sku         text check (external_sku is null or char_length(external_sku) <= 120),
  linked_by            text not null default 'manual' check (linked_by in ('manual', 'sku', 'barcode', 'publish')),
  last_pushed_stock    numeric(12,3),
  last_pushed_price    numeric(14,2),
  last_pushed_at       timestamptz,
  last_error           text check (last_error is null or char_length(last_error) <= 500),
  created_by           uuid references public.users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  deleted_at           timestamptz
);
comment on table channel_product_links is
  'PLT-56: vínculo producto/variante del POS con el producto/variante de un canal. Baja lógica con deleted_at.';
create unique index if not exists channel_product_links_external_uq
  on channel_product_links (account_id, external_product_id, coalesce(external_variant_id, ''))
  where deleted_at is null;
create index if not exists channel_product_links_tenant_idx on channel_product_links (tenant_id);
create index if not exists channel_product_links_account_idx on channel_product_links (account_id) where deleted_at is null;
create index if not exists channel_product_links_product_idx on channel_product_links (product_id, variant_id) where deleted_at is null;
create index if not exists channel_product_links_product_fk_idx on channel_product_links (product_id);
create index if not exists channel_product_links_variant_idx on channel_product_links (variant_id) where variant_id is not null;
create index if not exists channel_product_links_created_by_idx on channel_product_links (created_by) where created_by is not null;

drop trigger if exists set_updated_at_channel_product_links on channel_product_links;
create trigger set_updated_at_channel_product_links before update on channel_product_links
  for each row execute function set_updated_at();

-- -----------------------------------------------------------------------------
-- D) Cola de trabajos.
-- -----------------------------------------------------------------------------
create table if not exists channel_jobs (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants(id) on delete cascade,
  account_id       uuid not null references channel_accounts(id) on delete cascade,
  provider         text not null check (provider ~ '^[a-z][a-z0-9_]{1,39}$'),
  kind             text not null check (kind in ('stock_push', 'price_push', 'orders_fetch', 'order_ack')),
  dedupe_key       text not null check (char_length(dedupe_key) <= 300),
  ref              text check (ref is null or char_length(ref) <= 120),
  payload          jsonb not null default '{}'::jsonb
                     check (jsonb_typeof(payload) = 'object' and pg_column_size(payload) <= 16384),
  -- dead = dead letter: agotó max_attempts y no se reintenta más.
  status           text not null default 'pending'
                     check (status in ('pending', 'running', 'done', 'error', 'dead', 'cancelled')),
  attempts         integer not null default 0,
  max_attempts     integer not null default 8 check (max_attempts between 1 and 30),
  next_attempt_at  timestamptz not null default now(),
  locked_until     timestamptz,
  last_error       text check (last_error is null or char_length(last_error) <= 500),
  result           jsonb,
  created_by       uuid references public.users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  deleted_at       timestamptz
);
comment on table channel_jobs is
  'PLT-56: cola de los conectores de ecommerce. Lease con locked_until, reintentos con backoff, dead letter (status dead) y coalescing: a lo sumo un pendiente por dedupe_key.';
-- Coalescing: a lo sumo un pendiente por clave (el último valor gana).
create unique index if not exists channel_jobs_pending_uq
  on channel_jobs (dedupe_key) where status = 'pending';
create index if not exists channel_jobs_queue_idx
  on channel_jobs (next_attempt_at) where status in ('pending', 'error');
create index if not exists channel_jobs_running_idx
  on channel_jobs (locked_until) where status = 'running';
create index if not exists channel_jobs_tenant_idx on channel_jobs (tenant_id, created_at desc);
create index if not exists channel_jobs_account_idx on channel_jobs (account_id, status);
create index if not exists channel_jobs_created_by_idx on channel_jobs (created_by) where created_by is not null;

drop trigger if exists set_updated_at_channel_jobs on channel_jobs;
create trigger set_updated_at_channel_jobs before update on channel_jobs
  for each row execute function set_updated_at();

-- -----------------------------------------------------------------------------
-- E) RLS y permisos.
-- -----------------------------------------------------------------------------
alter table channel_accounts      enable row level security;
alter table channel_tokens        enable row level security;
alter table channel_product_links enable row level security;
alter table channel_jobs          enable row level security;

-- Credenciales: ni lectura ni escritura para clientes.
revoke all on channel_tokens from public, anon, authenticated;

revoke all on channel_accounts, channel_product_links, channel_jobs from public, anon, authenticated;
grant select on channel_accounts, channel_product_links, channel_jobs to authenticated;

drop policy if exists channel_accounts_select on channel_accounts;
create policy channel_accounts_select on channel_accounts
  for select to authenticated
  using (tenant_id = (select current_tenant_id()) and deleted_at is null);

drop policy if exists channel_product_links_select on channel_product_links;
create policy channel_product_links_select on channel_product_links
  for select to authenticated
  using (tenant_id = (select current_tenant_id()) and deleted_at is null);

-- Diagnóstico de la cola: sólo dueño o encargado.
drop policy if exists channel_jobs_select on channel_jobs;
create policy channel_jobs_select on channel_jobs
  for select to authenticated
  using (tenant_id = (select current_tenant_id()) and (select is_tenant_manager()) and deleted_at is null);

-- Permisos por rol (ADR-071), como ml_*.
drop trigger if exists role_write_guard on channel_accounts;
create trigger role_write_guard before insert or update or delete on channel_accounts
  for each row execute function trg_role_write_guard('operate');
drop trigger if exists role_write_guard on channel_product_links;
create trigger role_write_guard before insert or update or delete on channel_product_links
  for each row execute function trg_role_write_guard('operate');
drop trigger if exists role_write_guard on channel_jobs;
create trigger role_write_guard before insert or update or delete on channel_jobs
  for each row execute function trg_role_write_guard('operate');

-- -----------------------------------------------------------------------------
-- F) Scope: todo lo referenciado es del negocio de la cuenta.
-- -----------------------------------------------------------------------------
create or replace function trg_channel_accounts_scope()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.store_id is not null and not exists (
       select 1 from stores s where s.id = new.store_id and s.tenant_id = new.tenant_id) then
    raise exception 'store_not_found' using errcode = '23503';
  end if;
  if new.warehouse_id is not null and not exists (
       select 1 from warehouses w where w.id = new.warehouse_id and w.tenant_id = new.tenant_id) then
    raise exception 'warehouse_not_found' using errcode = '23503';
  end if;
  if new.price_list_id is not null and not exists (
       select 1 from price_lists l where l.id = new.price_list_id and l.tenant_id = new.tenant_id) then
    raise exception 'price_list_not_found' using errcode = '23503';
  end if;
  if tg_op = 'UPDATE' and (new.tenant_id is distinct from old.tenant_id or new.provider is distinct from old.provider) then
    raise exception 'immutable_account' using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function trg_channel_accounts_scope() from public, anon, authenticated;
drop trigger if exists channel_accounts_scope on channel_accounts;
create trigger channel_accounts_scope before insert or update on channel_accounts
  for each row execute function trg_channel_accounts_scope();

create or replace function trg_channel_links_scope()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not exists (select 1 from channel_accounts a where a.id = new.account_id and a.tenant_id = new.tenant_id) then
    raise exception 'account_not_found' using errcode = '23503';
  end if;
  if not exists (select 1 from products p where p.id = new.product_id and p.tenant_id = new.tenant_id) then
    raise exception 'product_not_found' using errcode = '23503';
  end if;
  if new.variant_id is not null and not exists (
       select 1 from product_variants v
        where v.id = new.variant_id and v.tenant_id = new.tenant_id and v.product_id = new.product_id) then
    raise exception 'variant_not_found' using errcode = '23503';
  end if;
  return new;
end;
$$;
revoke all on function trg_channel_links_scope() from public, anon, authenticated;
drop trigger if exists channel_links_scope on channel_product_links;
create trigger channel_links_scope before insert or update on channel_product_links
  for each row execute function trg_channel_links_scope();

create or replace function trg_channel_tokens_scope()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not exists (select 1 from channel_accounts a where a.id = new.account_id and a.tenant_id = new.tenant_id) then
    raise exception 'account_not_found' using errcode = '23503';
  end if;
  return new;
end;
$$;
revoke all on function trg_channel_tokens_scope() from public, anon, authenticated;
drop trigger if exists channel_tokens_scope on channel_tokens;
create trigger channel_tokens_scope before insert or update on channel_tokens
  for each row execute function trg_channel_tokens_scope();

-- -----------------------------------------------------------------------------
-- G) Cola.
-- -----------------------------------------------------------------------------
-- Encola (o actualiza el pendiente con la misma clave: el último valor gana).
create or replace function _channel_enqueue(
  p_account uuid, p_kind text, p_dedupe text, p_ref text,
  p_payload jsonb, p_delay_seconds integer default 0, p_user uuid default null)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_acc channel_accounts%rowtype;
  v_id  uuid;
begin
  select * into v_acc from channel_accounts a where a.id = p_account and a.deleted_at is null;
  if v_acc.id is null then return null; end if;
  insert into channel_jobs (tenant_id, account_id, provider, kind, dedupe_key, ref, payload, next_attempt_at, created_by)
  values (v_acc.tenant_id, v_acc.id, v_acc.provider, p_kind, p_dedupe, p_ref, coalesce(p_payload, '{}'::jsonb),
          now() + make_interval(secs => greatest(coalesce(p_delay_seconds, 0), 0)), p_user)
  on conflict (dedupe_key) where status = 'pending'
  do update set payload = excluded.payload,
                ref = coalesce(excluded.ref, channel_jobs.ref),
                next_attempt_at = least(channel_jobs.next_attempt_at, excluded.next_attempt_at)
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function _channel_enqueue(uuid, text, text, text, jsonb, integer, uuid) from public, anon, authenticated;
grant execute on function _channel_enqueue(uuid, text, text, text, jsonb, integer, uuid) to service_role;
comment on function _channel_enqueue(uuid, text, text, text, jsonb, integer, uuid) is
  'PLT-56: encola un trabajo con coalescing por dedupe_key (un pendiente por clave; gana el último payload). Cuenta dada de baja = no encola.';

-- ¿Hay algo para el worker? (el cron de PLT-57 no llama a la Edge si no).
create or replace function channel_any_due()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (select 1 from channel_jobs where status in ('pending', 'error') and next_attempt_at <= now())
      or exists (select 1 from channel_jobs where status = 'running' and locked_until < now());
$$;
revoke all on function channel_any_due() from public, anon, authenticated;
grant execute on function channel_any_due() to service_role;

-- Toma un lote con lease de 3 minutos. Antes cancela lo que ya no corresponde:
-- cuenta dada de baja o desconectada, o el negocio sin la feature del provider.
create or replace function channel_jobs_claim(p_limit integer default 25)
returns setof channel_jobs
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update channel_jobs j
     set status = 'cancelled', locked_until = null,
         result = jsonb_build_object('note', case when a.deleted_at is not null or a.status = 'disconnected'
                                                  then 'account_inactive' else 'feature_not_in_plan' end)
    from channel_accounts a
   where a.id = j.account_id
     and ((j.status in ('pending', 'error') and j.next_attempt_at <= now())
          or (j.status = 'running' and j.locked_until < now()))
     and (a.deleted_at is not null or a.status = 'disconnected'
          or not tenant_has_feature_for(a.tenant_id, a.provider));

  -- Un trabajo que agotó los intentos y quedó colgado (la Edge se cayó o se
  -- pasó de tiempo) va a dead letter en vez de volver a tomarse para siempre.
  update channel_jobs j
     set status = 'dead', locked_until = null,
         last_error = left(coalesce(j.last_error, 'lease_expired'), 500)
   where j.status = 'running' and j.locked_until < now() and j.attempts >= j.max_attempts;

  return query
  with c as (
    select j.id from channel_jobs j
     where ((j.status in ('pending', 'error') and j.next_attempt_at <= now())
        or (j.status = 'running' and j.locked_until < now()))
       and j.deleted_at is null
     order by j.next_attempt_at
     limit least(greatest(coalesce(p_limit, 25), 1), 200)
     for update skip locked
  ), u as (
    update channel_jobs j
       set status = 'running', locked_until = now() + interval '3 minutes', attempts = j.attempts + 1
      from c
     where j.id = c.id
    returning j.*
  )
  select * from u;
end;
$$;
revoke all on function channel_jobs_claim(integer) from public, anon, authenticated;
grant execute on function channel_jobs_claim(integer) to service_role;

create or replace function channel_job_finish(p_id uuid, p_status text, p_error text default null,
                                              p_result jsonb default null, p_retry_ms integer default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v channel_jobs%rowtype;
begin
  if p_status not in ('done', 'error', 'cancelled', 'retry') then
    raise exception 'invalid_status';
  end if;
  select * into v from channel_jobs where id = p_id for update;
  -- Sólo se cierra lo que está tomado (un cierre tardío no pisa un trabajo ya cerrado).
  if not found or v.status <> 'running' then return; end if;
  if p_status in ('done', 'cancelled') then
    update channel_jobs
       set status = p_status, locked_until = null, result = p_result, last_error = left(p_error, 500)
     where id = p_id;
  elsif p_status = 'retry' then
    -- Esperar sin gastar un intento (límite de llamadas del canal).
    update channel_jobs
       set status = 'error', locked_until = null, attempts = greatest(v.attempts - 1, 0),
           last_error = left(coalesce(p_error, 'retry'), 500),
           next_attempt_at = now() + make_interval(secs => greatest(coalesce(p_retry_ms, 10000), 500) / 1000.0)
     where id = p_id;
  else
    -- Al agotar los intentos pasa a dead letter.
    update channel_jobs
       set status = case when v.attempts >= v.max_attempts then 'dead' else 'error' end,
           locked_until = null, result = p_result,
           last_error = left(coalesce(p_error, 'error'), 500),
           next_attempt_at = now() + make_interval(secs => greatest(coalesce(p_retry_ms, 60000), 1000) / 1000.0)
     where id = p_id;
  end if;
end;
$$;
revoke all on function channel_job_finish(uuid, text, text, jsonb, integer) from public, anon, authenticated;
grant execute on function channel_job_finish(uuid, text, text, jsonb, integer) to service_role;

-- -----------------------------------------------------------------------------
-- H) Worker (service_role).
-- -----------------------------------------------------------------------------
-- Sólo true habilita: cuenta inexistente, dada de baja o no activa = false.
create or replace function channel_account_writes_enabled(p_account uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((select a.writes_enabled from channel_accounts a
                    where a.id = p_account and a.deleted_at is null and a.status = 'active'), false);
$$;
revoke all on function channel_account_writes_enabled(uuid) from public, anon, authenticated;
grant execute on function channel_account_writes_enabled(uuid) to service_role;
comment on function channel_account_writes_enabled(uuid) is
  'PLT-56: el worker genérico no escribe en el canal si devuelve false (cuenta inexistente, dada de baja, no activa o en sólo lectura).';

-- Stock publicable (entero, >= 0) de un producto/variante para la cuenta.
-- null = no se publica (el producto no lleva stock o no hay sucursal).
create or replace function _channel_available_qty(p_acc channel_accounts, p_product uuid, p_variant uuid)
returns integer
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_track  boolean;
  v_store  uuid := coalesce(p_acc.store_id, stock_default_store(p_acc.tenant_id));
  v_wh     warehouses%rowtype;
  v_qty    numeric;
begin
  select coalesce(p.track_stock, true) into v_track from products p
   where p.id = p_product and p.tenant_id = p_acc.tenant_id and p.deleted_at is null;
  if v_track is null or not v_track or v_store is null then
    return null;
  end if;
  if p_acc.warehouse_id is not null then
    select * into v_wh from warehouses w
     where w.id = p_acc.warehouse_id and w.tenant_id = p_acc.tenant_id and w.deleted_at is null;
  end if;
  if v_wh.id is not null and v_wh.kind <> 'principal' then
    v_qty := coalesce((select ws.qty from warehouse_stock ws
                        where ws.warehouse_id = v_wh.id and ws.product_id = p_product
                          and ws.variant_id is not distinct from p_variant), 0);
  elsif v_wh.id is not null then
    v_qty := warehouse_principal_qty(v_wh.store_id, p_product, p_variant)
             - stock_reserved_qty(v_wh.store_id, p_product, p_variant, null);
  else
    v_qty := coalesce((select ps.qty from product_stock ps
                        where ps.store_id = v_store and ps.product_id = p_product
                          and ps.variant_id is not distinct from p_variant), 0)
             - stock_reserved_qty(v_store, p_product, p_variant, null);
  end if;
  return greatest(floor(coalesce(v_qty, 0)), 0)::integer;
end;
$$;
revoke all on function _channel_available_qty(channel_accounts, uuid, uuid) from public, anon, authenticated;

create or replace function _channel_price_for(p_acc channel_accounts, p_product uuid, p_variant uuid)
returns numeric
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v numeric;
begin
  v := _resolve_unit_price(p_acc.tenant_id, p_product, p_variant, 1, null, null, p_acc.price_list_id, now());
  if v is null then return null; end if;
  return round(v, 2);
end;
$$;
revoke all on function _channel_price_for(channel_accounts, uuid, uuid) from public, anon, authenticated;

-- Lo que el worker manda para un vínculo: ids externos y el valor ABSOLUTO
-- calculado al enviar (stock o precio). push_enabled=false si la cuenta no
-- sincroniza ese dato o el vínculo ya no existe.
create or replace function channel_link_snapshot(p_link uuid, p_kind text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_link channel_product_links%rowtype;
  v_acc  channel_accounts%rowtype;
begin
  if p_kind not in ('stock_push', 'price_push') then raise exception 'invalid_kind'; end if;
  select * into v_link from channel_product_links l where l.id = p_link and l.deleted_at is null;
  if v_link.id is null then
    return jsonb_build_object('push_enabled', false, 'reason', 'link_not_found');
  end if;
  select * into v_acc from channel_accounts a where a.id = v_link.account_id and a.deleted_at is null;
  if v_acc.id is null then
    return jsonb_build_object('push_enabled', false, 'reason', 'account_not_found');
  end if;
  return jsonb_build_object(
    'link_id', v_link.id,
    'account_id', v_acc.id,
    'provider', v_acc.provider,
    'external_product_id', v_link.external_product_id,
    'external_variant_id', v_link.external_variant_id,
    'push_enabled', case when p_kind = 'stock_push' then v_acc.stock_sync else v_acc.price_sync end,
    'qty', case when p_kind = 'stock_push' then _channel_available_qty(v_acc, v_link.product_id, v_link.variant_id) end,
    'price', case when p_kind = 'price_push' then _channel_price_for(v_acc, v_link.product_id, v_link.variant_id) end,
    'last_pushed_stock', v_link.last_pushed_stock,
    'last_pushed_price', v_link.last_pushed_price);
end;
$$;
revoke all on function channel_link_snapshot(uuid, text) from public, anon, authenticated;
grant execute on function channel_link_snapshot(uuid, text) to service_role;

create or replace function channel_link_pushed(p_link uuid, p jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update channel_product_links l
     set last_pushed_stock = case when p ? 'stock' then (p ->> 'stock')::numeric else l.last_pushed_stock end,
         last_pushed_price = case when p ? 'price' then (p ->> 'price')::numeric else l.last_pushed_price end,
         last_pushed_at    = case when p ? 'stock' or p ? 'price' then now() else l.last_pushed_at end,
         last_error        = left(p ->> 'error', 500)
   where l.id = p_link and l.deleted_at is null;
end;
$$;
revoke all on function channel_link_pushed(uuid, jsonb) from public, anon, authenticated;
grant execute on function channel_link_pushed(uuid, jsonb) to service_role;

-- Credenciales (los valores llegan sellados por la Edge; la base no los usa).
create or replace function channel_token_get(p_account uuid)
returns table (account_id uuid, access_token text, refresh_token text, scope text, expires_at timestamptz)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select t.account_id, t.access_token, t.refresh_token, t.scope, t.expires_at
    from channel_tokens t
    join channel_accounts a on a.id = t.account_id and a.deleted_at is null
   where t.account_id = p_account and t.deleted_at is null;
$$;
revoke all on function channel_token_get(uuid) from public, anon, authenticated;
grant execute on function channel_token_get(uuid) to service_role;

create or replace function channel_token_save(p_account uuid, p_access text, p_refresh text,
                                              p_scope text, p_expires timestamptz)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid;
begin
  if coalesce(p_access, '') = '' then raise exception 'invalid_token'; end if;
  select a.tenant_id into v_tenant from channel_accounts a where a.id = p_account and a.deleted_at is null;
  if v_tenant is null then raise exception 'account_not_found'; end if;
  insert into channel_tokens (account_id, tenant_id, access_token, refresh_token, scope, expires_at, updated_at)
  values (p_account, v_tenant, p_access, p_refresh, p_scope, p_expires, now())
  on conflict (account_id) do update
     set access_token = excluded.access_token, refresh_token = excluded.refresh_token,
         scope = excluded.scope, expires_at = excluded.expires_at, last_error = null,
         updated_at = now(), deleted_at = null;
end;
$$;
revoke all on function channel_token_save(uuid, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function channel_token_save(uuid, text, text, text, timestamptz) to service_role;

-- Alta o reconexión de una cuenta (lo llama el callback OAuth del provider).
-- Exige la feature del provider. Cuenta NUEVA = sólo lectura; la reconexión
-- (misma cuenta externa en el mismo negocio) conserva writes_enabled.
create or replace function channel_account_upsert(p_tenant uuid, p_user uuid, p_provider text, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ext  text := nullif(btrim(coalesce(p ->> 'external_id', '')), '');
  v_name text := left(coalesce(p ->> 'name', ''), 160);
  v_id   uuid;
  v_new  boolean := false;
  v_acc  channel_accounts%rowtype;
  r      record;
begin
  if p_tenant is null or p_provider is null or v_ext is null then raise exception 'invalid_argument'; end if;
  if not tenant_has_feature_for(p_tenant, p_provider) then
    raise exception 'feature_not_in_plan: %', p_provider using errcode = '42501';
  end if;
  perform assert_account_active(p_tenant);
  if exists (select 1 from channel_accounts a
              where a.provider = p_provider and a.external_id = v_ext and a.deleted_at is null
                and a.tenant_id <> p_tenant) then
    raise exception 'account_in_other_tenant' using errcode = '23505';
  end if;

  select a.id into v_id from channel_accounts a
   where a.tenant_id = p_tenant and a.provider = p_provider and a.external_id = v_ext
   order by (a.deleted_at is null) desc, a.created_at desc
   limit 1
   for update;
  if v_id is null then
    insert into channel_accounts (tenant_id, provider, external_id, name, connected_by)
    values (p_tenant, p_provider, v_ext, v_name, p_user)
    returning id into v_id;
    v_new := true;
  else
    update channel_accounts
       set name = coalesce(nullif(v_name, ''), name), status = 'active', status_reason = null,
           deleted_at = null, connected_by = coalesce(p_user, connected_by), connected_at = now(), last_error = null
     where id = v_id
    returning * into v_acc;
    -- Lo descartado mientras la cuenta no estaba activa se vuelve a mandar
    -- (si tiene la escritura habilitada; si no, el worker lo corta igual).
    for r in select l.id from channel_product_links l where l.account_id = v_id and l.deleted_at is null loop
      if v_acc.stock_sync then
        perform _channel_enqueue(v_id, 'stock_push', 'stock_push:' || r.id::text, null,
                                 jsonb_build_object('link_id', r.id), 5, p_user);
      end if;
      if v_acc.price_sync then
        perform _channel_enqueue(v_id, 'price_push', 'price_push:' || r.id::text, null,
                                 jsonb_build_object('link_id', r.id), 5, p_user);
      end if;
    end loop;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (p_tenant, p_user, 'channel_accounts', v_id,
          case when v_new then 'channel_account_connected' else 'channel_account_reconnected' end,
          jsonb_build_object('provider', p_provider, 'external_id', v_ext));
  return v_id;
end;
$$;
revoke all on function channel_account_upsert(uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function channel_account_upsert(uuid, uuid, text, jsonb) to service_role;

-- -----------------------------------------------------------------------------
-- I) Habilitar / volver a sólo lectura (sólo el dueño, auditado).
-- -----------------------------------------------------------------------------
create or replace function channel_account_set_writes(p_account uuid, p_enabled boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant   uuid := current_tenant_id();
  v_acc      channel_accounts%rowtype;
  v_enqueued integer := 0;
  r          record;
begin
  if v_tenant is null or stock_my_role() is distinct from 'owner' then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_enabled is null then raise exception 'invalid_argument'; end if;
  perform assert_account_active(v_tenant);
  select * into v_acc from channel_accounts a
   where a.id = p_account and a.tenant_id = v_tenant and a.deleted_at is null
   for update;
  if v_acc.id is null then raise exception 'not_found'; end if;
  -- Apagar la escritura siempre se puede; habilitarla exige la feature del provider.
  if p_enabled and not tenant_has_feature_for(v_tenant, v_acc.provider) then
    raise exception 'feature_not_in_plan: %', v_acc.provider using errcode = '42501';
  end if;
  if v_acc.writes_enabled = p_enabled then
    return jsonb_build_object('ok', true, 'changed', false, 'writes_enabled', p_enabled);
  end if;

  update channel_accounts set writes_enabled = p_enabled where id = p_account returning * into v_acc;

  -- Lo que el worker descartó mientras estaba apagado se vuelve a mandar.
  if p_enabled then
    for r in select l.id from channel_product_links l where l.account_id = p_account and l.deleted_at is null loop
      if v_acc.stock_sync then
        perform _channel_enqueue(p_account, 'stock_push', 'stock_push:' || r.id::text, null,
                                 jsonb_build_object('link_id', r.id), 5, auth.uid());
        v_enqueued := v_enqueued + 1;
      end if;
      if v_acc.price_sync then
        perform _channel_enqueue(p_account, 'price_push', 'price_push:' || r.id::text, null,
                                 jsonb_build_object('link_id', r.id), 5, auth.uid());
        v_enqueued := v_enqueued + 1;
      end if;
    end loop;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'channel_accounts', p_account,
          case when p_enabled then 'channel_writes_enabled' else 'channel_writes_disabled' end,
          jsonb_build_object('writes_enabled', not p_enabled),
          jsonb_build_object('writes_enabled', p_enabled, 'provider', v_acc.provider, 'enqueued', v_enqueued));
  return jsonb_build_object('ok', true, 'changed', true, 'writes_enabled', p_enabled, 'enqueued', v_enqueued);
end;
$$;
revoke all on function channel_account_set_writes(uuid, boolean) from public, anon;
grant execute on function channel_account_set_writes(uuid, boolean) to authenticated;
comment on function channel_account_set_writes(uuid, boolean) is
  'PLT-56: el dueño habilita (o vuelve a apagar) la escritura del worker en una cuenta de canal. Auditado: channel_writes_enabled / channel_writes_disabled.';

-- -----------------------------------------------------------------------------
-- J) Triggers que encolan para los productos vinculados.
-- -----------------------------------------------------------------------------
-- Un trabajo por vínculo (coalescido por `<kind>:<link>`). p_variant null =
-- cambio del producto: alcanza a todos sus vínculos.
create or replace function _channel_enqueue_link_pushes(p_tenant uuid, p_product uuid, p_variant uuid,
                                                        p_kind text, p_price_list uuid default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
begin
  for r in
    select l.id, l.account_id
      from channel_product_links l
      join channel_accounts a on a.id = l.account_id
     where l.tenant_id = p_tenant and l.product_id = p_product and l.deleted_at is null
       and (p_variant is null or l.variant_id is null or l.variant_id = p_variant)
       and a.deleted_at is null and a.status = 'active'
       and (case when p_kind = 'stock_push' then a.stock_sync else a.price_sync end)
       and (p_price_list is null or a.price_list_id = p_price_list)
  loop
    perform _channel_enqueue(r.account_id, p_kind, p_kind || ':' || r.id::text, null,
                             jsonb_build_object('link_id', r.id), 5, null);
  end loop;
end;
$$;
revoke all on function _channel_enqueue_link_pushes(uuid, uuid, uuid, text, uuid) from public, anon, authenticated;

-- Triggers: nunca frenan la operación del POS.
create or replace function trg_channel_stock_change()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid;
  v_product uuid;
  v_variant uuid;
begin
  if tg_op = 'DELETE' then
    v_tenant := old.tenant_id; v_product := old.product_id; v_variant := old.variant_id;
  else
    v_tenant := new.tenant_id; v_product := new.product_id; v_variant := new.variant_id;
  end if;
  if not exists (select 1 from channel_product_links l where l.product_id = v_product and l.deleted_at is null) then
    return null;
  end if;
  begin
    perform _channel_enqueue_link_pushes(v_tenant, v_product, v_variant, 'stock_push', null);
  exception when others then
    raise warning 'trg_channel_stock_change: %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function trg_channel_stock_change() from public, anon, authenticated;
drop trigger if exists channel_stock_movement_push on stock_movements;
create trigger channel_stock_movement_push
  after insert or delete on stock_movements
  for each row execute function trg_channel_stock_change();
drop trigger if exists channel_warehouse_stock_push on warehouse_stock;
create trigger channel_warehouse_stock_push
  after insert or update of qty or delete on warehouse_stock
  for each row execute function trg_channel_stock_change();

create or replace function trg_channel_price_change()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid;
  v_product uuid;
  v_variant uuid;
  v_list    uuid;
begin
  if tg_table_name = 'products' then
    v_tenant := new.tenant_id; v_product := new.id; v_variant := null;
  elsif tg_table_name = 'product_variants' then
    v_tenant := new.tenant_id; v_product := new.product_id; v_variant := new.id;
  else
    if tg_op = 'DELETE' then
      v_tenant := old.tenant_id; v_product := old.product_id; v_variant := old.variant_id; v_list := old.price_list_id;
    else
      v_tenant := new.tenant_id; v_product := new.product_id; v_variant := new.variant_id; v_list := new.price_list_id;
    end if;
    if v_list is null then return null; end if;
  end if;
  if not exists (select 1 from channel_product_links l where l.product_id = v_product and l.deleted_at is null) then
    return null;
  end if;
  begin
    perform _channel_enqueue_link_pushes(v_tenant, v_product, v_variant, 'price_push', v_list);
  exception when others then
    raise warning 'trg_channel_price_change: %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function trg_channel_price_change() from public, anon, authenticated;
drop trigger if exists channel_price_push on products;
create trigger channel_price_push
  after update of price on products
  for each row when (new.price is distinct from old.price)
  execute function trg_channel_price_change();
drop trigger if exists channel_price_push on product_variants;
create trigger channel_price_push
  after update of price_override on product_variants
  for each row when (new.price_override is distinct from old.price_override)
  execute function trg_channel_price_change();
drop trigger if exists channel_price_push on price_list_items;
create trigger channel_price_push
  after insert or update or delete on price_list_items
  for each row execute function trg_channel_price_change();

-- Alta (o reactivación) de un vínculo: el primer push de stock y de precio.
create or replace function trg_channel_link_push()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_acc channel_accounts%rowtype;
begin
  if new.deleted_at is not null then return null; end if;
  if tg_op = 'UPDATE' and old.deleted_at is null
     and new.product_id = old.product_id and new.variant_id is not distinct from old.variant_id then
    return null;
  end if;
  select * into v_acc from channel_accounts a where a.id = new.account_id and a.deleted_at is null;
  if v_acc.id is null or v_acc.status <> 'active' then return null; end if;
  begin
    if v_acc.stock_sync then
      perform _channel_enqueue(new.account_id, 'stock_push', 'stock_push:' || new.id::text, null,
                               jsonb_build_object('link_id', new.id), 5, new.created_by);
    end if;
    if v_acc.price_sync then
      perform _channel_enqueue(new.account_id, 'price_push', 'price_push:' || new.id::text, null,
                               jsonb_build_object('link_id', new.id), 5, new.created_by);
    end if;
  exception when others then
    raise warning 'trg_channel_link_push: %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function trg_channel_link_push() from public, anon, authenticated;
drop trigger if exists channel_link_push on channel_product_links;
create trigger channel_link_push
  after insert or update of product_id, variant_id, deleted_at on channel_product_links
  for each row execute function trg_channel_link_push();
