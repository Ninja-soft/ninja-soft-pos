-- =============================================================================
-- PLT-55 · H170: una cuenta de ecommerce nueva arranca en sólo lectura.
--
-- Riesgo que cubre: al conectar una cuenta de Mercado Libre, el worker empuja
-- stock y precio de todo lo vinculado. Si los vínculos están mal (o la
-- sucursal del stock no es la correcta), `stock_push` pisa el stock de ML con 0.
--
-- A) ml_accounts.writes_enabled
--    - Cuentas EXISTENTES: quedan en true (el `add column ... default true`
--      completa las filas actuales), así no cambia su comportamiento.
--    - Cuentas NUEVAS: el default pasa a false. ml_account_upsert no lo
--      menciona, así que una cuenta que se conecta por primera vez arranca en
--      sólo lectura. Una reconexión (misma fila, también la que estaba dada de
--      baja) conserva el valor que tenía.
-- B) ml_account_writes_enabled(p_account): lo consulta el worker (service_role)
--    antes de stock_push, price_push e item_status. Apagado → el trabajo
--    termina `done` con la nota `writes_disabled` sin llamar a ML.
-- C) ml_writes_preview(p_account): cuántas publicaciones vinculadas quedarían
--    con 0 si se habilita la escritura (lo muestra el botón del Gestor).
-- D) ml_account_set_writes(p_account, p_enabled): sólo el DUEÑO. Auditado
--    (`ml_writes_enabled` / `ml_writes_disabled`). Al habilitar, encola el
--    push de stock y de precio de todo lo vinculado (como al guardar la
--    configuración), porque lo que se descartó mientras estaba apagado no se
--    reintenta, y vuelve a encolar el último pausar/activar (`item_status`) de
--    cada publicación si quedó descartado con `writes_disabled`.
--
-- Compatible hacia atrás: el código de main no lee la columna nueva y las
-- cuentas existentes siguen escribiendo. Sin funciones recreadas.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Columna.
-- -----------------------------------------------------------------------------
alter table ml_accounts add column if not exists writes_enabled boolean not null default true;
alter table ml_accounts alter column writes_enabled set default false;
comment on column ml_accounts.writes_enabled is
  'PLT-55: false = sólo lectura (el worker no escribe stock, precio ni estado en ML). Las cuentas nuevas arrancan en false; las anteriores a PLT-55 quedaron en true. Lo cambia sólo el dueño con ml_account_set_writes.';

-- -----------------------------------------------------------------------------
-- B) Worker (service_role).
-- -----------------------------------------------------------------------------
create or replace function ml_account_writes_enabled(p_account uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((select a.writes_enabled from ml_accounts a where a.id = p_account and a.deleted_at is null), false);
$$;
revoke all on function ml_account_writes_enabled(uuid) from public, anon, authenticated;
grant execute on function ml_account_writes_enabled(uuid) to service_role;
comment on function ml_account_writes_enabled(uuid) is
  'PLT-55: el worker de ML no escribe en la cuenta si devuelve false (cuenta inexistente o dada de baja = false).';

-- -----------------------------------------------------------------------------
-- C) Vista previa: publicaciones que quedarían con 0.
-- -----------------------------------------------------------------------------
-- linked: publicaciones con al menos un vínculo (las que el worker empuja).
-- zero:   de esas, las que mandarían algún 0 (algún vínculo o variación con
--         stock publicable 0). No cuenta Full ni multiorigen: ahí el POS no escribe.
-- unlinked: publicaciones sin vínculo (no se tocan).
create or replace function ml_writes_preview(p_account uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant   uuid := ml_assert(true, false);
  v_acc      ml_accounts%rowtype;
  v_map      ml_location_map%rowtype;
  v_linked   integer := 0;
  v_zero     integer := 0;
  v_unlinked integer := 0;
begin
  select * into v_acc from ml_accounts a where a.id = p_account and a.tenant_id = v_tenant and a.deleted_at is null;
  if v_acc.id is null then raise exception 'not_found'; end if;
  select * into v_map from ml_location_map m where m.account_id = p_account and m.location_type = 'item_stock';

  select count(*) into v_unlinked
    from ml_items i
   where i.account_id = p_account and i.deleted_at is null
     and not exists (select 1 from ml_item_links l where l.item_id = i.id);

  with per_item as (
    select i.id,
           coalesce(i.stock_mode, '') in ('full_only', 'seller_warehouse') as ml_managed,
           bool_or(q.qty = 0) as has_zero
      from ml_items i
      join ml_item_links l on l.item_id = i.id
      left join lateral (
        select case when v_map.id is null then null
                    else _ml_available_qty(v_map, l.product_id, l.variant_id) end as qty
      ) q on true
     where i.account_id = p_account and i.deleted_at is null
     group by i.id, i.stock_mode
  )
  select count(*), count(*) filter (where not ml_managed and coalesce(has_zero, false))
    into v_linked, v_zero
    from per_item;

  return jsonb_build_object(
    'writes_enabled', v_acc.writes_enabled,
    'stock_sync', v_acc.stock_sync,
    'price_sync', v_acc.price_sync,
    'linked', v_linked,
    'zero', v_zero,
    'unlinked', v_unlinked);
end;
$$;
revoke all on function ml_writes_preview(uuid) from public, anon;
grant execute on function ml_writes_preview(uuid) to authenticated;
comment on function ml_writes_preview(uuid) is
  'PLT-55: antes de habilitar la escritura, cuántas publicaciones vinculadas quedarían con stock 0 en ML. Dueño o encargado.';

-- -----------------------------------------------------------------------------
-- D) Habilitar / volver a sólo lectura (sólo el dueño, auditado).
-- -----------------------------------------------------------------------------
create or replace function ml_account_set_writes(p_account uuid, p_enabled boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- Apagar la escritura siempre se puede (como desconectar); habilitarla exige la feature.
  v_tenant   uuid := ml_assert(true, coalesce(p_enabled, true));
  v_acc      ml_accounts%rowtype;
  v_preview  jsonb;
  v_enqueued integer := 0;
  r          record;
begin
  if stock_my_role() is distinct from 'owner' then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_enabled is null then raise exception 'invalid_argument'; end if;
  perform assert_account_active(v_tenant);
  select * into v_acc from ml_accounts a
   where a.id = p_account and a.tenant_id = v_tenant and a.deleted_at is null
   for update;
  if v_acc.id is null then raise exception 'not_found'; end if;
  if v_acc.writes_enabled = p_enabled then
    return jsonb_build_object('ok', true, 'changed', false, 'writes_enabled', p_enabled);
  end if;

  v_preview := ml_writes_preview(p_account);
  update ml_accounts set writes_enabled = p_enabled where id = p_account returning * into v_acc;

  -- Lo que el worker descartó mientras estaba apagado se vuelve a mandar.
  if p_enabled then
    for r in select distinct l.item_id from ml_item_links l where l.account_id = p_account loop
      if v_acc.stock_sync then
        perform _ml_enqueue(v_tenant, p_account, 'stock_push', 'stock_push:' || r.item_id::text, null,
                            jsonb_build_object('item_id', r.item_id), 5, auth.uid());
        v_enqueued := v_enqueued + 1;
      end if;
      if v_acc.price_sync then
        perform _ml_enqueue(v_tenant, p_account, 'price_push', 'price_push:' || r.item_id::text, null,
                            jsonb_build_object('item_id', r.item_id), 5, auth.uid());
        v_enqueued := v_enqueued + 1;
      end if;
    end loop;
    -- Pausar / activar pedidos mientras estaba en sólo lectura: el último de cada publicación.
    for r in
      select * from (
        select distinct on (j.dedupe_key) j.dedupe_key, j.ref, j.payload, j.status, j.result
          from ml_sync_jobs j
         where j.account_id = p_account and j.kind = 'item_status'
         order by j.dedupe_key, j.created_at desc
      ) last
       where last.status = 'done' and last.result ->> 'note' = 'writes_disabled'
    loop
      perform _ml_enqueue(v_tenant, p_account, 'item_status', r.dedupe_key, r.ref, r.payload, 5, auth.uid());
      v_enqueued := v_enqueued + 1;
    end loop;
  end if;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'ml_accounts', p_account,
          case when p_enabled then 'ml_writes_enabled' else 'ml_writes_disabled' end,
          jsonb_build_object('writes_enabled', not p_enabled),
          jsonb_build_object('writes_enabled', p_enabled, 'linked', v_preview -> 'linked',
                             'zero', v_preview -> 'zero', 'enqueued', v_enqueued));
  return jsonb_build_object('ok', true, 'changed', true, 'writes_enabled', p_enabled,
                            'zero', v_preview -> 'zero', 'enqueued', v_enqueued);
end;
$$;
revoke all on function ml_account_set_writes(uuid, boolean) from public, anon;
grant execute on function ml_account_set_writes(uuid, boolean) to authenticated;
comment on function ml_account_set_writes(uuid, boolean) is
  'PLT-55: el dueño habilita (o vuelve a apagar) la escritura del worker en la cuenta de ML. Auditado: ml_writes_enabled / ml_writes_disabled.';
