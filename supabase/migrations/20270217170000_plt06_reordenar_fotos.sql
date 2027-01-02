-- =============================================================================
-- PLT-06 · ADR-331: reordenar las fotos del producto (drag & drop + teclado).
--
-- product_images_reorder(p_product_id, p_image_ids) recibe el orden nuevo
-- completo de la galería y, en una sola transacción:
--   * bloquea las fotos activas del producto (FOR UPDATE, dos pestañas no se
--     pisan a medias),
--   * exige que p_image_ids sea exactamente ese conjunto (sin faltantes, sin
--     repetidos, sin fotos de otro producto o de otro negocio),
--   * deja sort = 0..n-1 en ese orden y marca la primera como principal,
--   * sincroniza products.image_url con la primera (misma convención que la
--     estrella de "principal"),
--   * escribe audit_logs (orden anterior y nuevo).
--
-- SECURITY DEFINER: el trigger role_write_guard no valida capacidades dentro
-- de una RPC DEFINER, así que la RPC pide lo mismo que pediría el REST:
-- rol activo no viewer, no repartidor, staff operativo y `products.edit`
-- (products es tabla 'manage'). El negocio sale de current_tenant_id() (ya
-- valida la membresía); producto y fotos se buscan con ese tenant_id.
--
-- BASE dentro de `productos` (sin feature nueva). No recrea funciones
-- existentes.
-- =============================================================================

create or replace function product_images_reorder(p_product_id uuid, p_image_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := current_tenant_id();
  v_role    text;
  v_before  uuid[];
  v_n       int;
  v_url     text;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  -- OPS-27b: el rol se valida antes de buscar filas (ADR-267).
  v_role := member_role_in(v_tenant);
  if v_role is null then raise exception 'forbidden' using errcode = '42501'; end if;
  if v_role = 'viewer' then
    raise exception 'forbidden_read_only' using errcode = '42501';
  end if;
  if is_driver_member() then raise exception 'forbidden' using errcode = '42501'; end if;
  perform assert_staff_operational();
  if not member_has_capability(v_tenant, 'products.edit') then
    raise exception 'forbidden_role' using errcode = '42501', detail = 'capability:products.edit';
  end if;
  if not tenant_has_feature_for(v_tenant, 'productos') then
    raise exception 'feature_not_in_plan: productos' using errcode = '42501';
  end if;

  perform 1 from products p
   where p.id = p_product_id and p.tenant_id = v_tenant and p.deleted_at is null
   for update;
  if not found then raise exception 'product_not_found'; end if;

  -- Orden actual (bloqueado) para validar y auditar.
  select coalesce(array_agg(i.id order by i.sort, i.created_at, i.id), '{}')
    into v_before
    from (select id, sort, created_at from product_images
           where product_id = p_product_id and tenant_id = v_tenant and deleted_at is null
           for update) i;

  v_n := coalesce(cardinality(p_image_ids), 0);
  if v_n = 0
     or v_n <> cardinality(v_before)
     or (select count(distinct x) from unnest(p_image_ids) x) <> v_n
     or exists (select 1 from unnest(p_image_ids) x where x is null or not (x = any (v_before))) then
    raise exception 'invalid_order' using errcode = '22023';
  end if;

  update product_images pi
     set sort = o.ord - 1,
         is_primary = (o.ord = 1)
    from unnest(p_image_ids) with ordinality as o(id, ord)
   where pi.id = o.id and pi.tenant_id = v_tenant and pi.product_id = p_product_id
     and (pi.sort is distinct from o.ord - 1 or pi.is_primary is distinct from (o.ord = 1));

  select url into v_url from product_images
   where id = p_image_ids[1] and tenant_id = v_tenant;
  update products set image_url = v_url
   where id = p_product_id and tenant_id = v_tenant and image_url is distinct from v_url;

  if v_before is distinct from p_image_ids then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
    values (v_tenant, auth.uid(), 'products', p_product_id, 'product_images_reordered',
            jsonb_build_object('order', to_jsonb(v_before)),
            jsonb_build_object('order', to_jsonb(p_image_ids), 'image_url', v_url));
  end if;

  return jsonb_build_object('image_url', v_url, 'order', to_jsonb(p_image_ids));
end;
$$;
comment on function product_images_reorder(uuid, uuid[]) is
  'PLT-06 (ADR-331): reordena la galería del producto en una transacción (sort 0..n-1, la primera es la principal y va a products.image_url). Pide products.edit.';
revoke all on function product_images_reorder(uuid, uuid[]) from public, anon;
grant execute on function product_images_reorder(uuid, uuid[]) to authenticated;
