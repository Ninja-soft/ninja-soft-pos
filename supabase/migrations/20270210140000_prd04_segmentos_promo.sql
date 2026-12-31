-- =============================================================================
-- 20270210140000_prd04_segmentos_promo  (PRD-04 · H55 / F9, ADR-286)
--
-- Segmentos de cliente en el motor de promociones (schema y paridad; la UI es
-- PRD-05). Aditivo: una promo sin segmentos (columnas null o vacías) se evalúa
-- exactamente igual que antes.
--
--   · promotions: customer_group_ids uuid[] (grupos de customer_groups),
--     customer_segments text[] ('new', 'frequent', 'birthday', 'registered'),
--     frequent_min_purchases y frequent_days (default del motor: 3 en 90).
--   · Feature `promociones_segmentos` OPTIONAL (is_basic=false), en los mismos
--     planes globales que `promociones`.
--   · Gating real: trigger BEFORE INSERT/UPDATE de promotions
--     (feature_not_in_plan: promociones_segmentos al guardar segmentos sin la
--     feature) y _promo_evaluate, que sin la feature descarta las promos con
--     segmento (nunca las aplica "a todos").
--   · Hechos del cliente: _promo_customer_facts(tenant, cliente, días) arma
--     ctx.customer = {group_id, purchases, birth_month, recent:{"<días>": n}};
--     _promo_evaluate lo calcula en el servidor (pisa lo que venga en p_ctx) y
--     _promo_applies lo evalúa. create_sale NO se recrea: ya le pasa
--     customer_id en el contexto.
--   · promotion_customer_facts(cliente): los mismos hechos para el POS, así la
--     vista previa (lib/promotions/engine.ts) y create_sale dan lo mismo.
--
-- Reglas (espejo de promoApplies en lib/promotions/engine.ts):
--   · Con grupos o segmentos, la venta sin cliente no aplica.
--   · Grupos: el grupo del cliente tiene que estar en la lista.
--   · Segmentos: alcanza con cumplir UNO. new = sin compras completadas
--     previas; frequent = al menos frequent_min_purchases compras completadas
--     en los últimos frequent_days días (la venta en curso no cuenta);
--     birthday = el mes de birth_date es el mes de la fecha AR de la venta;
--     registered = hay cliente.
--   · Grupos y segmentos juntos: tienen que cumplirse los dos.
-- =============================================================================

-- ── Feature de plan ──────────────────────────────────────────────────────────
insert into features (key, label, description, grupo, is_basic, sort) values
  ('promociones_segmentos', 'Promociones por segmento de cliente',
   'Promociones sólo para grupos de clientes (VIP, mayoristas) o segmentos: clientes nuevos, frecuentes (N compras en D días), cumpleañeros del mes o cualquier cliente registrado. El POS y el servidor las aplican solas al elegir el cliente',
   'ventas', false, 61)
on conflict (key) do update
  set label = excluded.label,
      description = excluded.description,
      grupo = excluded.grupo,
      is_basic = false;

-- Mismos planes globales que `promociones` (sólo donde falta la clave).
update plans p
set limits = jsonb_set(
  coalesce(p.limits, '{}'::jsonb), '{modules}',
  coalesce(p.limits -> 'modules', '{}'::jsonb)
    || jsonb_build_object('promociones_segmentos',
         coalesce((p.limits -> 'modules' ->> 'promociones')::boolean, false)), true)
where p.tenant_id is null
  and not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'promociones_segmentos');

-- ── Columnas ─────────────────────────────────────────────────────────────────
alter table promotions
  add column if not exists customer_group_ids     uuid[],
  add column if not exists customer_segments      text[],
  add column if not exists frequent_min_purchases integer,
  add column if not exists frequent_days          integer;

alter table promotions drop constraint if exists promotions_segments_check;
alter table promotions
  add constraint promotions_segments_check
  check (
    (customer_segments is null
     or (customer_segments <@ array['new', 'frequent', 'birthday', 'registered']::text[]
         and cardinality(customer_segments) <= 4))
    and (customer_group_ids is null or cardinality(customer_group_ids) <= 50)
    and (frequent_min_purchases is null or frequent_min_purchases between 1 and 1000)
    and (frequent_days is null or frequent_days between 1 and 3650)
  );

comment on column promotions.customer_group_ids is
  'ADR-286: grupos de clientes (customer_groups) a los que aplica. null o vacío = cualquiera.';
comment on column promotions.customer_segments is
  'ADR-286: new | frequent | birthday | registered (alcanza con uno). null o vacío = sin restricción.';
comment on column promotions.frequent_min_purchases is
  'ADR-286: compras completadas mínimas para "frequent" (null = 3).';
comment on column promotions.frequent_days is
  'ADR-286: ventana en días para "frequent" (null = 90).';

-- ── Gating de escritura ──────────────────────────────────────────────────────
-- Guardar (o cambiar) segmentos exige la feature. Un UPDATE que no toca los
-- segmentos pasa (el dueño que bajó de plan puede pausar o borrar la promo).
create or replace function _promo_segments_gate()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(cardinality(new.customer_group_ids), 0) = 0
     and coalesce(cardinality(new.customer_segments), 0) = 0 then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and new.customer_group_ids is not distinct from old.customer_group_ids
     and new.customer_segments is not distinct from old.customer_segments
     and new.frequent_min_purchases is not distinct from old.frequent_min_purchases
     and new.frequent_days is not distinct from old.frequent_days then
    return new;
  end if;
  if not tenant_has_feature_for(new.tenant_id, 'promociones_segmentos') then
    raise exception 'feature_not_in_plan: promociones_segmentos';
  end if;
  -- Los grupos tienen que ser del mismo negocio.
  if coalesce(cardinality(new.customer_group_ids), 0) > 0 and exists (
       select 1 from unnest(new.customer_group_ids) g(id)
        where not exists (select 1 from customer_groups cg
                           where cg.id = g.id and cg.tenant_id = new.tenant_id)) then
    raise exception 'invalid_customer_group';
  end if;
  return new;
end;
$$;
revoke all on function _promo_segments_gate() from public, anon, authenticated;

drop trigger if exists promotions_segments_gate on promotions;
create trigger promotions_segments_gate
  before insert or update on promotions
  for each row execute function _promo_segments_gate();

-- ── Hechos del cliente ───────────────────────────────────────────────────────
-- {group_id, purchases, birth_month, recent: {"<días>": compras}} o null si el
-- cliente no es del negocio. Cuenta ventas completadas (no anuladas ni en
-- espera) ya grabadas: la venta en curso no cuenta.
create or replace function _promo_customer_facts(p_tenant uuid, p_customer uuid, p_days integer[])
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_c      record;
  v_recent jsonb := '{}'::jsonb;
  v_d      integer;
  v_n      bigint;
begin
  if p_tenant is null or p_customer is null then return null; end if;
  select c.group_id, c.birth_date into v_c
    from customers c
   where c.id = p_customer and c.tenant_id = p_tenant;
  if not found then return null; end if;
  foreach v_d in array coalesce(p_days, '{}'::integer[]) loop
    continue when v_d is null or v_d < 1 or v_recent ? v_d::text;
    select count(*) into v_n
      from sales s
     where s.tenant_id = p_tenant and s.customer_id = p_customer
       and s.status = 'completed'
       and s.created_at >= now() - make_interval(days => v_d);
    v_recent := v_recent || jsonb_build_object(v_d::text, v_n);
  end loop;
  return jsonb_build_object(
    'group_id', v_c.group_id,
    'purchases', (select count(*) from sales s
                   where s.tenant_id = p_tenant and s.customer_id = p_customer
                     and s.status = 'completed'),
    'birth_month', extract(month from v_c.birth_date)::int,
    'recent', v_recent);
end;
$$;
revoke all on function _promo_customer_facts(uuid, uuid, integer[]) from public, anon, authenticated;

-- Ventanas "frecuente" de las promos activas con segmento (default 90).
create or replace function _promo_segment_days(p_promos jsonb)
returns integer[]
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(array_agg(distinct coalesce(nullif(x ->> 'frequent_days', '')::int, 90)), '{}'::integer[])
    from jsonb_array_elements(case when jsonb_typeof(p_promos) = 'array' then p_promos else '[]'::jsonb end) x
   where _promo_txt_arr(x -> 'customer_segments') @> array['frequent'];
$$;
revoke all on function _promo_segment_days(jsonb) from public, anon;
grant execute on function _promo_segment_days(jsonb) to authenticated;

-- ¿La promo tiene grupos o segmentos?
create or replace function _promo_has_segments(p jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select cardinality(_promo_txt_arr(p -> 'customer_group_ids')) > 0
      or cardinality(_promo_txt_arr(p -> 'customer_segments')) > 0;
$$;
revoke all on function _promo_has_segments(jsonb) from public, anon;
grant execute on function _promo_has_segments(jsonb) to authenticated;

-- Segmentos y grupos (espejo de customerOk en lib/promotions/engine.ts).
create or replace function _promo_customer_ok(p jsonb, p_ctx jsonb)
returns boolean
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_groups text[] := _promo_txt_arr(p -> 'customer_group_ids');
  v_segs   text[] := _promo_txt_arr(p -> 'customer_segments');
  v_f      jsonb := case when jsonb_typeof(p_ctx -> 'customer') = 'object' then p_ctx -> 'customer' end;
  v_month  int := nullif(substr(coalesce(p_ctx ->> 'date', ''), 6, 2), '')::int;
  v_days   int := coalesce(nullif(p ->> 'frequent_days', '')::int, 90);
  v_min    int := coalesce(nullif(p ->> 'frequent_min_purchases', '')::int, 3);
  v_s      text;
begin
  if cardinality(v_groups) = 0 and cardinality(v_segs) = 0 then return true; end if;
  if nullif(p_ctx ->> 'customer_id', '') is null or v_f is null then return false; end if;
  if cardinality(v_groups) > 0
     and not (coalesce(v_f ->> 'group_id', '') = any (v_groups)) then
    return false;
  end if;
  if cardinality(v_segs) = 0 then return true; end if;
  foreach v_s in array v_segs loop
    if v_s = 'registered' then return true; end if;
    if v_s = 'new' and coalesce((v_f ->> 'purchases')::numeric, 0) = 0 then return true; end if;
    if v_s = 'birthday' and v_month is not null
       and nullif(v_f ->> 'birth_month', '')::int = v_month then
      return true;
    end if;
    if v_s = 'frequent'
       and coalesce((v_f -> 'recent' ->> v_days::text)::numeric, 0) >= v_min then
      return true;
    end if;
  end loop;
  return false;
end;
$$;
-- Puro, como el resto del núcleo (_promo_eval_core lo llama con los permisos
-- del que llama).
revoke all on function _promo_customer_ok(jsonb, jsonb) from public, anon;
grant execute on function _promo_customer_ok(jsonb, jsonb) to authenticated;

-- Condiciones de la promo (espejo de promoApplies): igual que
-- 20261102100200_promociones_motor + segmentos de cliente.
create or replace function _promo_applies(
  p jsonb, p_ctx jsonb,
  p_pid text[], p_cat text[], p_brand text[], p_tot numeric[], p_elig boolean[]
)
returns boolean
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  n       int := coalesce(array_length(p_tot, 1), 0);
  v_date  text := p_ctx ->> 'date';
  v_min   int := coalesce((p_ctx ->> 'minutes')::int, 0);
  v_days  text[] := _promo_txt_arr(p -> 'days_of_week');
  v_list  text[];
  v_use   jsonb := p_ctx -> 'usage' -> (p ->> 'id');
  v_sub   numeric := 0;
  i       int;
begin
  if not coalesce((p ->> 'is_active')::boolean, false) then return false; end if;
  if nullif(p ->> 'valid_from', '') is not null and v_date < (p ->> 'valid_from') then return false; end if;
  if nullif(p ->> 'valid_to', '') is not null and v_date > (p ->> 'valid_to') then return false; end if;
  if cardinality(v_days) > 0 and not ((p_ctx ->> 'weekday') = any (v_days)) then return false; end if;
  if nullif(p ->> 'time_from', '') is not null and v_min < (p ->> 'time_from')::int then return false; end if;
  if nullif(p ->> 'time_to', '') is not null and v_min >= (p ->> 'time_to')::int then return false; end if;
  v_list := _promo_txt_arr(p -> 'store_ids');
  if cardinality(v_list) > 0 and not (coalesce(p_ctx ->> 'store_id', '') = any (v_list)) then return false; end if;
  v_list := _promo_txt_arr(p -> 'price_list_ids');
  if cardinality(v_list) > 0 and not (coalesce(p_ctx ->> 'price_list_id', '') = any (v_list)) then return false; end if;
  -- PRD-04 >>>
  if not _promo_customer_ok(p, p_ctx) then return false; end if;
  -- <<< PRD-04
  if not _promo_payments_ok(p, p_ctx) then return false; end if;
  if nullif(p ->> 'max_uses_total', '') is not null
     and coalesce((v_use ->> 'total')::numeric, 0) >= (p ->> 'max_uses_total')::numeric then
    return false;
  end if;
  if nullif(p ->> 'max_uses_per_customer', '') is not null then
    if nullif(p_ctx ->> 'customer_id', '') is null then return false; end if;
    if coalesce((v_use ->> 'customer')::numeric, 0) >= (p ->> 'max_uses_per_customer')::numeric then return false; end if;
  end if;
  for i in 1 .. n loop
    if p_elig[i] then v_sub := v_sub + p_tot[i]; end if;
  end loop;
  if round(v_sub, 2) < round(coalesce((p ->> 'min_amount')::numeric, 0), 2) then return false; end if;
  for i in 1 .. n loop
    if p_elig[i] and _promo_in_scope(p, p_pid[i], p_cat[i], p_brand[i]) then return true; end if;
  end loop;
  return false;
end;
$$;

-- Evaluación con los datos del negocio (la usan create_sale y promotion_preview).
-- Igual que 20261102100200_promociones_motor + segmentos: sin la feature
-- `promociones_segmentos` las promos con segmento se descartan; con ella, los
-- hechos del cliente los calcula el servidor (ctx.customer del que llama se
-- ignora).
create or replace function _promo_evaluate(p_tenant uuid, p_lines jsonb, p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_promos jsonb;
  v_cust   uuid;
  v_facts  jsonb;
begin
  if p_tenant is null or not tenant_has_feature_for(p_tenant, 'promociones') then
    return jsonb_build_object('discount', 0, 'applied', '[]'::jsonb, 'gifts', '[]'::jsonb);
  end if;
  v_promos := _promo_active_json(p_tenant);
  -- PRD-04 >>>
  if exists (select 1 from jsonb_array_elements(v_promos) x where _promo_has_segments(x)) then
    if not tenant_has_feature_for(p_tenant, 'promociones_segmentos') then
      select coalesce(jsonb_agg(x), '[]'::jsonb) into v_promos
        from jsonb_array_elements(v_promos) x
       where not _promo_has_segments(x);
    else
      v_cust := nullif(p_ctx ->> 'customer_id', '')::uuid;
      v_facts := _promo_customer_facts(p_tenant, v_cust, _promo_segment_days(v_promos));
    end if;
  end if;
  -- <<< PRD-04
  if jsonb_array_length(v_promos) = 0 then
    return jsonb_build_object('discount', 0, 'applied', '[]'::jsonb, 'gifts', '[]'::jsonb);
  end if;
  return _promo_eval_core(
    v_promos, p_lines,
    coalesce(p_ctx, '{}'::jsonb) || jsonb_build_object(
      'usage', _promo_usage(p_tenant, nullif(p_ctx ->> 'customer_id', '')::uuid),
      'customer', v_facts));
end;
$$;
revoke all on function _promo_evaluate(uuid, jsonb, jsonb) from public, anon, authenticated;

-- Hechos del cliente para la vista previa del POS (mismo cálculo que
-- _promo_evaluate). null sin cliente, sin la feature o sin promos con segmento.
create or replace function promotion_customer_facts(p_customer uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_promos jsonb;
begin
  if v_tenant is null then raise exception 'no_tenant'; end if;
  if not exists (select 1 from tenant_users me where me.tenant_id = v_tenant
                   and me.user_id = auth.uid() and me.status = 'active') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_customer is null
     or not tenant_has_feature_for(v_tenant, 'promociones')
     or not tenant_has_feature_for(v_tenant, 'promociones_segmentos') then
    return null;
  end if;
  select coalesce(jsonb_agg(x), '[]'::jsonb) into v_promos
    from jsonb_array_elements(_promo_active_json(v_tenant)) x
   where _promo_has_segments(x);
  if jsonb_array_length(v_promos) = 0 then return null; end if;
  return _promo_customer_facts(v_tenant, p_customer, _promo_segment_days(v_promos));
end;
$$;
revoke all on function promotion_customer_facts(uuid) from public, anon;
grant execute on function promotion_customer_facts(uuid) to authenticated;
