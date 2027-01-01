-- =============================================================================
-- 20270213120000_prd17_importaciones_reversibles  (PRD-17 · H34 / TX-4, ADR-306)
--
-- Importaciones reversibles de productos y clientes: cada aplicación de
-- import_products / import_customers deja un LOTE (`import_batches`) con la
-- imagen previa de cada fila que tocó (`import_batch_rows`), y
-- `import_revert(p_batch_id, p_apply)` lo deshace.
--
--   • Lote: entidad, archivo, usuario, conteos y estado
--     applied → partially_reverted → reverted. Una llamada a import_* con
--     p_apply = true = un lote (la UI manda el archivo en tramos de 250 filas:
--     un archivo grande deja varios lotes, cada uno reversible).
--   • Fila del lote: entity_id, action (create | update), `before` (imagen de
--     los campos que el import puede tocar; null en create) y `after_hash`
--     (md5 de la misma imagen recién aplicada).
--   • Dry-run de la importación: no crea lote ni filas (no hay lote sin
--     aplicar; y lo que el run escribe se revierte con NJDRY igual que antes).
--
-- Revertir (`import_revert`, dry-run por defecto con la misma técnica NJDRY):
--   • Se recorre el lote de la última fila a la primera (si un mismo producto
--     se creó y después se actualizó en el lote, primero se deshace la
--     actualización).
--   • "Nadie lo tocó después" = la imagen actual tiene el mismo hash que la
--     que dejó el lote. Se compara la imagen de los campos importados y NO
--     `updated_at`, porque una venta o un ajuste de stock tocan la fila (stock,
--     updated_at) sin cambiar nada de lo importado: las ventas posteriores no
--     impiden revertir (decisión por defecto de la tarjeta), pero se avisan.
--   • create → baja lógica (`deleted_at`), nunca DELETE físico. Con ventas
--     posteriores (productos en sale_items, clientes en sales) se revierte
--     igual con el aviso `had_sales`.
--   • update → vuelve cada campo importado a su valor de `before`.
--   • Si la imagen cambió → "omitido: cambiado después" (`skipped_changed`);
--     si la fila ya no existe → `skipped_missing`; si la escritura falla
--     (p. ej. el código de barras lo tomó otro producto) → `error`. Esas filas
--     quedan pendientes: una segunda reversión las vuelve a intentar.
--   • Idempotente: lo ya revertido nunca se vuelve a tocar; un lote
--     `reverted` contesta already_reverted sin escribir. El lote se bloquea
--     (FOR UPDATE) para que dos reversiones a la vez no se pisen.
--   • Plazo: 30 días desde el lote (import_revert_expired).
--   • Auditoría: `import_reverted` (entity_type = entidad, entity_id = lote)
--     con los conteos. La auditoría `imported` del lote ahora lleva batch_id.
--   • Categorías y marcas creadas por el import no se revierten (quedan como
--     catálogo; no tienen baja que valga la pena deshacer).
--
-- Guardas de import_revert: las de _import_guard (negocio activo, dueño o
-- encargado, importacion_excel) ANTES de leer el lote, y la feature de la
-- entidad (productos / clientes), igual que para importar. Sin feature nueva:
-- revertir es parte de la importación.
--
-- Seguridad: lectura por negocio (current_tenant_id() o internal_scope(),
-- ADR-052) + policy RESTRICTIVE de rol (dueño, encargado o staff en el panel
-- interno: `before` trae datos de clientes). Sin policies ni grants de
-- escritura (sin DELETE); todo se escribe por RPC SECURITY DEFINER.
--
-- Recrea (copia de 20261104100100 con bloques `-- PRD-17`, mismas firmas):
--   _import_audit, _import_products_run, _import_customers_run,
--   import_products, import_customers.
-- Funciones nuevas: _import_product_image, _import_customer_image,
--   _import_track, _import_with_batch, _import_revert_run, import_revert.
-- No toca create_sale ni _import_exec.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Tablas
-- -----------------------------------------------------------------------------
create table if not exists import_batches (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null default current_tenant_id() references tenants(id) on delete cascade,
  entity         text not null check (entity in ('products', 'customers')),
  file_name      text check (file_name is null or char_length(file_name) <= 255),
  status         text not null default 'applied'
                   check (status in ('applied', 'partially_reverted', 'reverted')),
  total_rows     int not null default 0 check (total_rows >= 0),
  created_count  int not null default 0 check (created_count >= 0),
  updated_count  int not null default 0 check (updated_count >= 0),
  skipped_count  int not null default 0 check (skipped_count >= 0),
  error_count    int not null default 0 check (error_count >= 0),
  tracked_count  int not null default 0 check (tracked_count >= 0),
  reverted_count int not null default 0 check (reverted_count >= 0),
  created_by     uuid default auth.uid() references public.users(id) on delete set null,
  created_at     timestamptz not null default now(),
  reverted_by    uuid references public.users(id) on delete set null,
  reverted_at    timestamptz,
  revert_result  jsonb,
  updated_at     timestamptz not null default now(),
  deleted_at     timestamptz
);

comment on table import_batches is
  'PRD-17 (ADR-306): lote de una importación XLSX aplicada (productos o clientes). Se revierte con import_revert hasta 30 días después. Escritura sólo por RPC.';

create table if not exists import_batch_rows (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id) on delete cascade,
  batch_id       uuid not null references import_batches(id) on delete cascade,
  seq            bigint generated always as identity,
  entity_id      uuid not null,
  action         text not null check (action in ('create', 'update')),
  before         jsonb,
  after_hash     text not null,
  revert_status  text check (revert_status is null or revert_status in
                   ('reverted', 'skipped_changed', 'skipped_missing', 'error')),
  revert_message text,
  reverted_at    timestamptz,
  created_at     timestamptz not null default now(),
  deleted_at     timestamptz,
  constraint import_batch_rows_before check ((action = 'create') = (before is null))
);

comment on table import_batch_rows is
  'PRD-17 (ADR-306): fila tocada por un lote de importación: imagen previa (before, null si se creó) y hash de la imagen aplicada (after_hash) para detectar cambios posteriores.';

-- Índices de las FK (SEC-19 / guard de rendimiento F4).
create index if not exists import_batches_tenant_idx on import_batches (tenant_id, created_at desc);
create index if not exists import_batches_created_by_idx on import_batches (created_by);
create index if not exists import_batches_reverted_by_idx on import_batches (reverted_by);
create index if not exists import_batch_rows_batch_idx on import_batch_rows (batch_id, seq);
create index if not exists import_batch_rows_tenant_entity_idx on import_batch_rows (tenant_id, entity_id);

drop trigger if exists set_updated_at_import_batches on import_batches;
create trigger set_updated_at_import_batches
  before update on import_batches
  for each row execute function set_updated_at();

-- -----------------------------------------------------------------------------
-- B) RLS: lectura por negocio + rol. Sin policies de escritura (sin DELETE).
-- -----------------------------------------------------------------------------
alter table import_batches enable row level security;
alter table import_batch_rows enable row level security;

drop policy if exists import_batches_select on import_batches;
create policy import_batches_select on import_batches
  for select using (tenant_id = (select current_tenant_id()) or (select internal_scope()));

drop policy if exists import_batches_role_scope on import_batches;
create policy import_batches_role_scope on import_batches
  as restrictive for select
  using ((select internal_scope()) or coalesce((select stock_my_role()), '') in ('owner', 'manager'));

drop policy if exists import_batch_rows_select on import_batch_rows;
create policy import_batch_rows_select on import_batch_rows
  for select using (tenant_id = (select current_tenant_id()) or (select internal_scope()));

drop policy if exists import_batch_rows_role_scope on import_batch_rows;
create policy import_batch_rows_role_scope on import_batch_rows
  as restrictive for select
  using ((select internal_scope()) or coalesce((select stock_my_role()), '') in ('owner', 'manager'));

revoke all on import_batches from anon, authenticated;
grant select on import_batches to authenticated;
revoke all on import_batch_rows from anon, authenticated;
grant select on import_batch_rows to authenticated;

-- -----------------------------------------------------------------------------
-- C) Imagen de los campos importables y registro de la fila en el lote
-- -----------------------------------------------------------------------------
-- Campos que import_products puede tocar + deleted_at (una baja manual
-- posterior también cuenta como "cambiado después"). Sin stock ni updated_at.
create or replace function _import_product_image(p products)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'name', p.name, 'sku', p.sku, 'barcode', p.barcode, 'price', p.price, 'cost', p.cost,
    'tax_rate', p.tax_rate, 'unit', p.unit, 'stock_min', p.stock_min, 'track_stock', p.track_stock,
    'category_id', p.category_id, 'brand_id', p.brand_id, 'deleted_at', p.deleted_at);
$$;
revoke all on function _import_product_image(products) from public, anon, authenticated;

create or replace function _import_customer_image(c customers)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'name', c.name, 'document_type', c.document_type, 'document_number', c.document_number,
    'iva_condition', c.iva_condition, 'email', c.email, 'phone', c.phone, 'address', c.address,
    'notes', c.notes, 'is_active', c.is_active, 'deleted_at', c.deleted_at);
$$;
revoke all on function _import_customer_image(customers) from public, anon, authenticated;

-- Registra una fila aplicada en el lote en curso (ninja.import_batch, local a
-- la transacción). Sin lote (dry-run u otras entidades) no hace nada.
create or replace function _import_track(p_tenant uuid, p_id uuid, p_action text,
                                         p_before jsonb, p_after jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch uuid := nullif(current_setting('ninja.import_batch', true), '')::uuid;
begin
  if v_batch is null then return; end if;
  insert into import_batch_rows (tenant_id, batch_id, entity_id, action, before, after_hash)
  values (p_tenant, v_batch, p_id, p_action,
          case when p_action = 'update' then p_before end, md5(p_after::text));
end;
$$;
revoke all on function _import_track(uuid, uuid, text, jsonb, jsonb) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) Auditoría de la importación (copia de 20261104100100 + batch_id)
-- -----------------------------------------------------------------------------
create or replace function _import_audit(p_tenant uuid, p_entity text, p_file text, p_result jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (p_tenant, auth.uid(), p_entity, null, 'imported',
          jsonb_build_object(
            'source', 'xlsx',
            'file', nullif(btrim(coalesce(p_file, '')), ''),
            'total', jsonb_array_length(coalesce(p_result -> 'rows', '[]'::jsonb)),
            'created', (p_result ->> 'created')::int,
            'updated', (p_result ->> 'updated')::int,
            'skipped', (p_result ->> 'skipped')::int,
            'errors', (p_result ->> 'errors')::int,
            -- PRD-17: lote reversible (null en las entidades sin lote).
            'batch_id', nullif(current_setting('ninja.import_batch', true), '')));
end;
$$;
revoke all on function _import_audit(uuid, text, text, jsonb) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- E) Productos (copia de 20261104100100 con bloques PRD-17)
-- -----------------------------------------------------------------------------
create or replace function _import_products_run(p_tenant uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        jsonb;
  v_out    jsonb := '[]'::jsonb;
  v_row    int;
  v_name   text;
  v_sku    text;
  v_code   text;
  v_price  numeric;
  v_cost   numeric;
  v_tax    numeric;
  v_unit   text;
  v_stock  numeric;
  v_min    numeric;
  v_track  boolean;
  v_cat    uuid;
  v_brand  uuid;
  v_id     uuid;
  v_old    products;
  v_new    products; -- PRD-17
  v_msg    text;
begin
  perform set_config('ninja.price_source', 'import', true);
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_name  := _import_txt(r, 'name');
      v_sku   := _import_txt(r, 'sku');
      v_code  := _import_txt(r, 'barcode');
      v_price := _import_num(r, 'price');
      v_cost  := _import_num(r, 'cost');
      v_tax   := _import_num(r, 'tax_rate');
      v_unit  := _import_txt(r, 'unit');
      v_stock := _import_num(r, 'stock');
      v_min   := _import_num(r, 'stock_min');
      v_track := _import_bool(r, 'track_stock');
      v_msg   := null;

      if v_price is not null and v_price < 0 then raise exception 'import_price_invalid'; end if;
      if v_cost is not null and v_cost < 0 then raise exception 'import_cost_invalid'; end if;
      if v_tax is not null and (v_tax < 0 or v_tax > 100) then raise exception 'import_tax_invalid'; end if;

      v_id := null;
      if v_sku is not null then
        select id into v_id from products
         where tenant_id = p_tenant and deleted_at is null and lower(sku) = lower(v_sku) limit 1;
      end if;
      if v_id is null and v_code is not null then
        select id into v_id from products
         where tenant_id = p_tenant and deleted_at is null and barcode = v_code limit 1;
      end if;
      if v_id is not null and v_code is not null and exists (
        select 1 from products where tenant_id = p_tenant and deleted_at is null
           and barcode = v_code and id <> v_id) then
        raise exception 'import_barcode_taken';
      end if;

      v_cat   := _import_category(p_tenant, _import_txt(r, 'category'));
      v_brand := _import_brand(p_tenant, _import_txt(r, 'brand'));

      if v_id is null then
        if v_name is null then raise exception 'import_name_required'; end if;
        if v_price is null then raise exception 'import_price_required'; end if;
        insert into products (tenant_id, name, sku, barcode, price, cost, stock, stock_min, unit,
                              tax_rate, track_stock, category_id, brand_id, created_by, updated_by)
        values (p_tenant, v_name, v_sku, v_code, round(v_price, 2), v_cost, coalesce(v_stock, 0),
                coalesce(v_min, 0), coalesce(v_unit, 'un'), coalesce(v_tax, 21), coalesce(v_track, true),
                v_cat, v_brand, auth.uid(), auth.uid())
        returning id into v_id; -- PRD-17
        -- PRD-17: fila creada en el lote (imagen tal como quedó, triggers incluidos).
        select * into v_new from products where id = v_id;
        perform _import_track(p_tenant, v_id, 'create', null, _import_product_image(v_new));
        v_out := _import_out(v_out, v_row, 'create');
      else
        select * into v_old from products where id = v_id for update;
        if v_stock is not null and v_stock is distinct from v_old.stock then
          v_msg := 'stock_ignored';
        end if;
        if (v_old.name, v_old.price, v_old.cost, v_old.barcode, v_old.tax_rate, v_old.unit,
            v_old.stock_min, v_old.track_stock, v_old.category_id, v_old.brand_id)
           is not distinct from
           (coalesce(v_name, v_old.name), coalesce(round(v_price, 2), v_old.price), coalesce(v_cost, v_old.cost),
            coalesce(v_code, v_old.barcode), coalesce(v_tax, v_old.tax_rate), coalesce(v_unit, v_old.unit),
            coalesce(v_min, v_old.stock_min), coalesce(v_track, v_old.track_stock),
            coalesce(v_cat, v_old.category_id), coalesce(v_brand, v_old.brand_id)) then
          v_out := _import_out(v_out, v_row, 'skip', coalesce(v_msg, 'unchanged'));
        else
          update products
             set name        = coalesce(v_name, name),
                 price       = coalesce(round(v_price, 2), price),
                 cost        = coalesce(v_cost, cost),
                 barcode     = coalesce(v_code, barcode),
                 tax_rate    = coalesce(v_tax, tax_rate),
                 unit        = coalesce(v_unit, unit),
                 stock_min   = coalesce(v_min, stock_min),
                 track_stock = coalesce(v_track, track_stock),
                 category_id = coalesce(v_cat, category_id),
                 brand_id    = coalesce(v_brand, brand_id),
                 updated_by  = auth.uid(),
                 updated_at  = now()
           where id = v_id and tenant_id = p_tenant;
          -- PRD-17: imagen previa + hash de la imagen aplicada.
          select * into v_new from products where id = v_id;
          perform _import_track(p_tenant, v_id, 'update', _import_product_image(v_old), _import_product_image(v_new));
          v_out := _import_out(v_out, v_row, 'update', v_msg);
        end if;
      end if;
    exception when others then
      v_out := _import_out(v_out, v_row, 'error', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_products_run(uuid, jsonb) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- F) Clientes (copia de 20261104100100 con bloques PRD-17)
-- -----------------------------------------------------------------------------
create or replace function _import_customers_run(p_tenant uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r       jsonb;
  v_out   jsonb := '[]'::jsonb;
  v_row   int;
  v_name  text;
  v_dtype text;
  v_doc   text;
  v_key   text;
  v_iva   text;
  v_email text;
  v_phone text;
  v_addr  text;
  v_notes text;
  v_id    uuid;
  v_old   customers;
  v_new   customers; -- PRD-17
begin
  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_name  := _import_txt(r, 'name');
      v_dtype := _import_txt(r, 'document_type');
      v_doc   := _import_txt(r, 'document_number');
      v_iva   := _import_txt(r, 'iva_condition');
      v_email := _import_txt(r, 'email');
      v_phone := _import_txt(r, 'phone');
      v_addr  := _import_txt(r, 'address');
      v_notes := _import_txt(r, 'notes');

      v_id := null;
      v_key := upper(regexp_replace(coalesce(v_doc, ''), '[^0-9A-Za-z]', '', 'g'));
      if v_key <> '' then
        select id into v_id from customers
         where tenant_id = p_tenant and deleted_at is null
           and upper(regexp_replace(coalesce(document_number, ''), '[^0-9A-Za-z]', '', 'g')) = v_key
         order by created_at
         limit 1;
      end if;

      if v_id is null then
        if v_name is null then raise exception 'import_name_required'; end if;
        insert into customers (tenant_id, name, document_type, document_number, iva_condition,
                               email, phone, address, notes, is_active)
        values (p_tenant, v_name, v_dtype, v_doc, v_iva, v_email, v_phone, v_addr, v_notes, true)
        returning id into v_id; -- PRD-17
        select * into v_new from customers where id = v_id;
        perform _import_track(p_tenant, v_id, 'create', null, _import_customer_image(v_new));
        v_out := _import_out(v_out, v_row, 'create');
      else
        select * into v_old from customers where id = v_id for update;
        if (v_old.name, v_old.document_type, v_old.iva_condition, v_old.email, v_old.phone,
            v_old.address, v_old.notes)
           is not distinct from
           (coalesce(v_name, v_old.name), coalesce(v_dtype, v_old.document_type),
            coalesce(v_iva, v_old.iva_condition), coalesce(v_email, v_old.email),
            coalesce(v_phone, v_old.phone), coalesce(v_addr, v_old.address),
            coalesce(v_notes, v_old.notes)) then
          v_out := _import_out(v_out, v_row, 'skip', 'unchanged');
        else
          update customers
             set name          = coalesce(v_name, name),
                 document_type = coalesce(v_dtype, document_type),
                 iva_condition = coalesce(v_iva, iva_condition),
                 email         = coalesce(v_email, email),
                 phone         = coalesce(v_phone, phone),
                 address       = coalesce(v_addr, address),
                 notes         = coalesce(v_notes, notes)
           where id = v_id and tenant_id = p_tenant;
          -- PRD-17: imagen previa + hash de la imagen aplicada.
          select * into v_new from customers where id = v_id;
          perform _import_track(p_tenant, v_id, 'update', _import_customer_image(v_old), _import_customer_image(v_new));
          v_out := _import_out(v_out, v_row, 'update');
        end if;
      end if;
    exception when others then
      v_out := _import_out(v_out, v_row, 'error', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_customers_run(uuid, jsonb) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- G) Aplicar con lote: abre el lote, corre _import_exec y guarda los conteos.
--    Dry-run: igual que antes, sin lote.
-- -----------------------------------------------------------------------------
create or replace function _import_with_batch(p_entity text, p_feature text, p_rows jsonb,
                                              p_apply boolean, p_file text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid;
  v_batch  uuid;
  v_res    jsonb;
begin
  if p_entity not in ('products', 'customers') then
    raise exception 'invalid_entity' using errcode = '22023';
  end if;
  if not coalesce(p_apply, false) then
    return _import_exec(p_entity, p_feature, p_rows, false, p_file);
  end if;
  -- Guardas antes de escribir el lote (_import_exec las vuelve a correr).
  v_tenant := _import_guard(p_feature, p_rows);
  insert into import_batches (tenant_id, entity, file_name, created_by, total_rows)
  values (v_tenant, p_entity, left(nullif(btrim(coalesce(p_file, '')), ''), 255), auth.uid(),
          jsonb_array_length(p_rows))
  returning id into v_batch;

  perform set_config('ninja.import_batch', v_batch::text, true);
  v_res := _import_exec(p_entity, p_feature, p_rows, true, p_file);
  perform set_config('ninja.import_batch', '', true);

  update import_batches
     set created_count = coalesce((v_res ->> 'created')::int, 0),
         updated_count = coalesce((v_res ->> 'updated')::int, 0),
         skipped_count = coalesce((v_res ->> 'skipped')::int, 0),
         error_count   = coalesce((v_res ->> 'errors')::int, 0),
         tracked_count = (select count(*) from import_batch_rows where batch_id = v_batch)
   where id = v_batch;
  return v_res || jsonb_build_object('batch_id', v_batch);
end;
$$;
revoke all on function _import_with_batch(text, text, jsonb, boolean, text) from public, anon, authenticated;

create or replace function import_products(p_rows jsonb, p_apply boolean default false, p_file_name text default null)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select _import_with_batch('products', 'productos', p_rows, p_apply, p_file_name);
$$;
revoke all on function import_products(jsonb, boolean, text) from public, anon;
grant execute on function import_products(jsonb, boolean, text) to authenticated;

create or replace function import_customers(p_rows jsonb, p_apply boolean default false, p_file_name text default null)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select _import_with_batch('customers', 'clientes', p_rows, p_apply, p_file_name);
$$;
revoke all on function import_customers(jsonb, boolean, text) from public, anon;
grant execute on function import_customers(jsonb, boolean, text) to authenticated;

-- -----------------------------------------------------------------------------
-- H) Revertir un lote
-- -----------------------------------------------------------------------------
-- Recorre las filas pendientes (no revertidas) de la última a la primera.
-- Devuelve [{ entity_id, action, status, message }].
create or replace function _import_revert_run(p_batch uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  b        import_batches;
  r        import_batch_rows;
  v_p      products;
  v_c      customers;
  v_img    jsonb;
  v_out    jsonb := '[]'::jsonb;
  v_status text;
  v_msg    text;
begin
  select * into b from import_batches where id = p_batch;
  for r in
    select * from import_batch_rows
     where batch_id = p_batch and deleted_at is null
       and revert_status is distinct from 'reverted'
     order by seq desc
  loop
    v_status := null;
    v_msg := null;
    begin
      if b.entity = 'products' then
        select * into v_p from products where id = r.entity_id and tenant_id = b.tenant_id for update;
        if not found then
          v_status := 'skipped_missing';
        else
          v_img := _import_product_image(v_p);
          if md5(v_img::text) <> r.after_hash then
            v_status := 'skipped_changed';
          elsif r.action = 'create' then
            if exists (select 1 from sale_items si where si.product_id = r.entity_id) then
              v_msg := 'had_sales';
            end if;
            update products
               set deleted_at = now(), updated_by = auth.uid(), updated_at = now()
             where id = r.entity_id and tenant_id = b.tenant_id;
            v_status := 'reverted';
          else
            update products
               set name        = r.before ->> 'name',
                   sku         = r.before ->> 'sku',
                   barcode     = r.before ->> 'barcode',
                   price       = (r.before ->> 'price')::numeric,
                   cost        = (r.before ->> 'cost')::numeric,
                   tax_rate    = (r.before ->> 'tax_rate')::numeric,
                   unit        = r.before ->> 'unit',
                   stock_min   = (r.before ->> 'stock_min')::numeric,
                   track_stock = (r.before ->> 'track_stock')::boolean,
                   category_id = (r.before ->> 'category_id')::uuid,
                   brand_id    = (r.before ->> 'brand_id')::uuid,
                   updated_by  = auth.uid(),
                   updated_at  = now()
             where id = r.entity_id and tenant_id = b.tenant_id;
            v_status := 'reverted';
          end if;
        end if;
      else
        select * into v_c from customers where id = r.entity_id and tenant_id = b.tenant_id for update;
        if not found then
          v_status := 'skipped_missing';
        else
          v_img := _import_customer_image(v_c);
          if md5(v_img::text) <> r.after_hash then
            v_status := 'skipped_changed';
          elsif r.action = 'create' then
            if exists (select 1 from sales s where s.customer_id = r.entity_id) then
              v_msg := 'had_sales';
            end if;
            update customers set deleted_at = now()
             where id = r.entity_id and tenant_id = b.tenant_id;
            v_status := 'reverted';
          else
            update customers
               set name            = r.before ->> 'name',
                   document_type   = r.before ->> 'document_type',
                   document_number = r.before ->> 'document_number',
                   iva_condition   = r.before ->> 'iva_condition',
                   email           = r.before ->> 'email',
                   phone           = r.before ->> 'phone',
                   address         = r.before ->> 'address',
                   notes           = r.before ->> 'notes'
             where id = r.entity_id and tenant_id = b.tenant_id;
            v_status := 'reverted';
          end if;
        end if;
      end if;
    exception when others then
      v_status := 'error';
      v_msg := sqlerrm;
    end;
    update import_batch_rows
       set revert_status  = v_status,
           revert_message = v_msg,
           reverted_at    = case when v_status = 'reverted' then now() end
     where id = r.id;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'entity_id', r.entity_id, 'action', r.action, 'status', v_status, 'message', v_msg));
  end loop;
  return v_out;
end;
$$;
revoke all on function _import_revert_run(uuid) from public, anon, authenticated;

-- import_revert(p_batch_id, p_apply = false):
--   { applied, batch_id, entity, status, already_reverted, reverted, skipped_changed,
--     skipped_missing, errors, warnings, rows: [{ entity_id, action, status, message }] }
create or replace function import_revert(p_batch_id uuid, p_apply boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- Guardas primero (negocio, rol, importacion_excel), antes de leer el lote.
  v_tenant uuid := _import_guard(null, '[]'::jsonb);
  v_apply  boolean := coalesce(p_apply, false);
  b        import_batches;
  v_out    jsonb;
  v_res    jsonb;
  v_done   int;
  v_total  int;
  v_status text;
begin
  select * into b from import_batches
   where id = p_batch_id and tenant_id = v_tenant and deleted_at is null
   for update;
  if not found then
    raise exception 'import_batch_not_found' using errcode = 'P0002';
  end if;
  if not tenant_has_feature_for(v_tenant, case b.entity when 'products' then 'productos' else 'clientes' end) then
    raise exception 'feature_not_in_plan: %', case b.entity when 'products' then 'productos' else 'clientes' end
      using errcode = 'check_violation';
  end if;

  if b.status = 'reverted' then
    return jsonb_build_object(
      'applied', false, 'already_reverted', true, 'batch_id', b.id, 'entity', b.entity,
      'status', b.status, 'reverted', 0, 'skipped_changed', 0, 'skipped_missing', 0,
      'errors', 0, 'warnings', 0, 'rows', '[]'::jsonb);
  end if;
  if b.created_at < now() - interval '30 days' then
    raise exception 'import_revert_expired' using errcode = 'P0001';
  end if;

  perform set_config('ninja.price_source', 'import', true);
  begin
    v_out := _import_revert_run(b.id);
    if not v_apply then
      raise exception 'dry_run' using errcode = 'NJDRY';
    end if;
  exception when sqlstate 'NJDRY' then
    null;
  end;

  select jsonb_build_object(
    'reverted',        count(*) filter (where e ->> 'status' = 'reverted'),
    'skipped_changed', count(*) filter (where e ->> 'status' = 'skipped_changed'),
    'skipped_missing', count(*) filter (where e ->> 'status' = 'skipped_missing'),
    'errors',          count(*) filter (where e ->> 'status' = 'error'),
    'warnings',        count(*) filter (where e ->> 'message' = 'had_sales'),
    'rows',            coalesce(jsonb_agg(e), '[]'::jsonb))
    into v_res
    from jsonb_array_elements(coalesce(v_out, '[]'::jsonb)) e;

  v_status := b.status;
  if v_apply then
    select count(*) filter (where revert_status = 'reverted'), count(*)
      into v_done, v_total
      from import_batch_rows where batch_id = b.id and deleted_at is null;
    v_status := case when v_done = v_total then 'reverted'
                     when v_done > 0 then 'partially_reverted'
                     else b.status end;
    update import_batches
       set status         = v_status,
           reverted_count = v_done,
           reverted_by    = case when (v_res ->> 'reverted')::int > 0 or v_status <> b.status
                                 then auth.uid() else reverted_by end,
           reverted_at    = case when (v_res ->> 'reverted')::int > 0 or v_status <> b.status
                                 then now() else reverted_at end,
           revert_result  = v_res - 'rows'
     where id = b.id;
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
    values (v_tenant, auth.uid(), b.entity, b.id, 'import_reverted',
            jsonb_build_object(
              'batch_id', b.id,
              'file', b.file_name,
              'status', v_status,
              'reverted', (v_res ->> 'reverted')::int,
              'skipped_changed', (v_res ->> 'skipped_changed')::int,
              'skipped_missing', (v_res ->> 'skipped_missing')::int,
              'errors', (v_res ->> 'errors')::int,
              'warnings', (v_res ->> 'warnings')::int));
  end if;

  return v_res || jsonb_build_object(
    'applied', v_apply, 'already_reverted', false, 'batch_id', b.id,
    'entity', b.entity, 'status', v_status);
end;
$$;
revoke all on function import_revert(uuid, boolean) from public, anon;
grant execute on function import_revert(uuid, boolean) to authenticated;
