-- =============================================================================
-- 20270207250000_plt52_import_suppliers  (PLT-52 · H174, ADR-078)
--
-- Importación de proveedores desde XLSX con el motor único (TX-4):
--   import_suppliers(p_rows jsonb, p_apply boolean default false,
--                    p_file_name text default null) returns jsonb
-- Misma firma y mismo contrato que las demás import_* (dry-run con NJDRY,
-- resultado por fila, una entrada de auditoría por lote al aplicar).
--
-- Guardas: las de _import_guard (negocio activo, dueño o encargado,
-- importacion_excel) + la feature `compras` + la capacidad
-- `purchases.manage` (la misma que exige purchase_can_write() para escribir
-- proveedores a mano).
--
-- Coincidencia (qué fila actualiza a qué proveedor):
--   1) CUIT normalizado (sólo dígitos, 11, dígito verificador válido). Una
--      CUIT con otro largo o dígito verificador mal → error en esa fila.
--   2) Sin CUIT en la fila: por razón social (sin distinguir mayúsculas ni
--      espacios) entre todos los proveedores activos.
--      Con una CUIT que todavía no tiene ningún proveedor: por razón social
--      sólo entre los proveedores SIN CUIT (así un proveedor cargado a mano
--      sin CUIT recibe la del archivo en vez de duplicarse, y nunca se pisa
--      la CUIT de otro).
--      Más de un proveedor con ese nombre → error (ambiguo).
--   3) Si no coincide nada → se crea.
-- Columnas vacías en una actualización = no se tocan.
-- El padrón de ARCA NO se consulta durante el import (lento y con cupo): se
-- completa desde la ficha del proveedor.
--
-- Las importaciones de proveedores de un mismo negocio se serializan con un
-- advisory lock de transacción (dos envíos a la vez no duplican por nombre).
--
-- Funciones nuevas: _import_suppliers_run, import_suppliers. Índice nuevo
-- para el cruce por nombre. Recrea _import_exec (copia de 20261204100300 +
-- 'suppliers').
-- =============================================================================

create index if not exists suppliers_tenant_lower_name_idx
  on suppliers (tenant_id, lower(btrim(name))) where deleted_at is null;

create or replace function _import_suppliers_run(p_tenant uuid, p_rows jsonb)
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
  v_cuit  text;
  v_iva   text;
  v_email text;
  v_phone text;
  v_addr  text;
  v_terms_n numeric;
  v_terms int;
  v_id    uuid;
  v_n     int;
  v_old   suppliers;
begin
  if not has_capability('purchases.manage') then
    raise exception 'forbidden_capability' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtext('import_suppliers:' || p_tenant::text));

  for r in select * from jsonb_array_elements(p_rows) loop
    v_row := coalesce(nullif(r ->> '_row', '')::int, 0);
    begin
      v_name  := _import_txt(r, 'name');
      v_cuit  := nullif(regexp_replace(coalesce(_import_txt(r, 'cuit'), ''), '\D', '', 'g'), '');
      v_iva   := _import_txt(r, 'iva_condition');
      v_email := _import_txt(r, 'email');
      v_phone := _import_txt(r, 'phone');
      v_addr  := _import_txt(r, 'address');
      v_terms_n := _import_num(r, 'payment_terms_days');

      if _import_txt(r, 'cuit') is not null and (v_cuit is null or not cuit_is_valid(v_cuit)) then
        raise exception 'import_cuit_invalid';
      end if;
      if v_terms_n is not null and (v_terms_n <> trunc(v_terms_n) or v_terms_n < 0 or v_terms_n > 365) then
        raise exception 'import_terms_invalid';
      end if;
      v_terms := v_terms_n::int;

      v_id := null;
      v_n := 0;
      if v_cuit is not null then
        select id into v_id from suppliers
         where tenant_id = p_tenant and deleted_at is null and cuit = v_cuit
         limit 1;
      end if;
      if v_id is null and v_name is not null then
        select count(*), min(id::text)::uuid into v_n, v_id from suppliers
         where tenant_id = p_tenant and deleted_at is null
           and (v_cuit is null or cuit is null)
           and lower(btrim(name)) = lower(btrim(v_name));
        if v_n > 1 then
          raise exception 'import_supplier_ambiguous';
        end if;
      end if;

      if v_id is null then
        if v_name is null then raise exception 'import_name_required'; end if;
        insert into suppliers (tenant_id, name, cuit, iva_condition, email, phone, address,
                               payment_terms_days)
        values (p_tenant, v_name, v_cuit, coalesce(v_iva, 'responsable_inscripto'), v_email,
                v_phone, v_addr, coalesce(v_terms, 0));
        v_out := _import_out(v_out, v_row, 'create');
      else
        select * into v_old from suppliers where id = v_id and tenant_id = p_tenant for update;
        if (v_old.name, v_old.cuit, v_old.iva_condition, v_old.email, v_old.phone, v_old.address,
            v_old.payment_terms_days)
           is not distinct from
           (coalesce(v_name, v_old.name), coalesce(v_cuit, v_old.cuit),
            coalesce(v_iva, v_old.iva_condition), coalesce(v_email, v_old.email),
            coalesce(v_phone, v_old.phone), coalesce(v_addr, v_old.address),
            coalesce(v_terms, v_old.payment_terms_days)) then
          v_out := _import_out(v_out, v_row, 'skip', 'unchanged');
        else
          update suppliers
             set name               = coalesce(v_name, name),
                 cuit               = coalesce(v_cuit, cuit),
                 iva_condition      = coalesce(v_iva, iva_condition),
                 email              = coalesce(v_email, email),
                 phone              = coalesce(v_phone, phone),
                 address            = coalesce(v_addr, address),
                 payment_terms_days = coalesce(v_terms, payment_terms_days)
           where id = v_id and tenant_id = p_tenant;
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
revoke all on function _import_suppliers_run(uuid, jsonb) from public, anon, authenticated;

-- Copia de 20261204100300_ajustes_stock_aprobacion + 'suppliers'.
create or replace function _import_exec(p_entity text, p_feature text, p_rows jsonb,
                                        p_apply boolean, p_file text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := _import_guard(p_feature, p_rows);
  v_apply  boolean := coalesce(p_apply, false);
  v_out    jsonb;
  v_res    jsonb;
begin
  if p_entity not in ('products', 'customers', 'stock', 'price_lists', 'stores',
                      'warranty_plans', 'return_reasons', 'warehouses', 'warehouse_stock',
                      'stock_adjustments', 'suppliers') then
    raise exception 'invalid_entity' using errcode = '22023';
  end if;
  begin
    execute format('select _import_%s_run($1, $2)', p_entity) into v_out using v_tenant, p_rows;
    if not v_apply then
      -- Dry-run: todo lo escrito arriba se revierte; v_out (variable) queda.
      raise exception 'dry_run' using errcode = 'NJDRY';
    end if;
  exception when sqlstate 'NJDRY' then
    null;
  end;
  v_res := _import_summary(v_out);
  if v_apply then
    perform _import_audit(v_tenant, p_entity, p_file, v_res);
  end if;
  return v_res || jsonb_build_object('applied', v_apply, 'entity', p_entity);
end;
$$;
revoke all on function _import_exec(text, text, jsonb, boolean, text) from public, anon, authenticated;

create or replace function import_suppliers(p_rows jsonb, p_apply boolean default false,
                                            p_file_name text default null)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select _import_exec('suppliers', 'compras', p_rows, p_apply, p_file_name);
$$;
revoke all on function import_suppliers(jsonb, boolean, text) from public, anon;
grant execute on function import_suppliers(jsonb, boolean, text) to authenticated;
