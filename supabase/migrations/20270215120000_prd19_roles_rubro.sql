-- =============================================================================
-- PRD-19 · H35 / F12 · ADR-314 — Roles mínimos por rubro en los presets.
--
-- apply_industry_preset_roles(p_preset, p_roles) siembra, como roles PROPIOS
-- del negocio (ADR-138), los roles que sugiere el preset de rubro:
--   peluquería / estética            → Profesional
--   restaurante / resto-bar          → Mozo y Cocina
--   rotisería / dark kitchen         → Cocina
--   kiosco / minimarket / retail     → Cajero (ya es rol de sistema) y Repositor
--
-- Reglas:
--   · Sólo el dueño (_perm_owner_tenant): crear roles es del dueño (ADR-138).
--   · Sin la feature `roles_permisos` NO crea nada y lo informa
--     (available = false): siguen los roles de sistema.
--   · Idempotente por nombre: si ya hay un rol propio vivo o uno de sistema con
--     ese nombre, no se crea ni se toca (existing).
--   · Cada rol se crea por permission_role_save (normaliza capacidades con
--     dependencias y nivel, audita permission_role_created). Todos son de nivel
--     Cajero: no escala a nadie; no asigna el rol a ninguna persona.
--   · Respeta el tope de 30 roles propios (skipped_limit) en vez de fallar.
--   · Auditoría extra industry_preset_roles_applied si creó alguno.
--
-- No recrea ninguna función existente (apply_industry_preset queda igual).
-- La semilla JSON es la misma que PRESET_ROLE_DEFS / PRESET_ROLES de
-- modules/onboarding/presets.ts (tests/unit/prd19RolesRubro.test.ts).
-- =============================================================================

create or replace function apply_industry_preset_roles(
  p_preset text,
  p_roles  text[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant   uuid := _perm_owner_tenant();
  v_defs     jsonb := $json${
    "roles": {
      "profesional": {
        "name": "Profesional",
        "description": "Atiende sus turnos, cobra sus servicios y carga clientes. No anula, no devuelve ni retira plata.",
        "base": "cashier", "color": "pink", "icon": "user",
        "capabilities": ["sales.view", "sales.create", "cash.view", "cash.open", "cash.close", "products.view", "customers.view", "customers.create", "customers.edit", "team.view"]
      },
      "mozo": {
        "name": "Mozo",
        "description": "Toma pedidos en las mesas y carga clientes. No cobra, no abre caja ni anula.",
        "base": "cashier", "color": "green", "icon": "tag",
        "capabilities": ["sales.view", "products.view", "stock.view", "customers.view", "customers.create", "team.view"]
      },
      "cocina": {
        "name": "Cocina",
        "description": "Ve los pedidos y el stock para preparar. No vende, no cobra ni ve la caja.",
        "base": "cashier", "color": "gold", "icon": "wrench",
        "capabilities": ["sales.view", "products.view", "stock.view", "team.view"]
      },
      "cajero": {
        "name": "Cajero",
        "description": "Ya viene como rol de sistema: vende y cobra en su turno.",
        "base": "cashier", "color": "blue", "icon": "store",
        "capabilities": [],
        "system": "cashier"
      },
      "repositor": {
        "name": "Repositor",
        "description": "Repone y cuenta el stock. No vende, no cobra ni cambia precios.",
        "base": "cashier", "color": "teal", "icon": "truck",
        "capabilities": ["products.view", "stock.view", "stock.count", "team.view"]
      }
    },
    "presets": {
      "kiosco": ["cajero", "repositor"],
      "minimarket": ["cajero", "repositor"],
      "retail": ["cajero", "repositor"],
      "heladeria": [],
      "cafeteria": [],
      "panaderia": [],
      "peluqueria": ["profesional"],
      "estetica": ["profesional"],
      "lavadero": [],
      "taller": [],
      "servicios": [],
      "restaurante": ["mozo", "cocina"],
      "resto_bar": ["mozo", "cocina"],
      "rotiseria": ["cocina"],
      "dark_kitchen": ["cocina"]
    }
  }$json$::jsonb;
  v_suggested text[];
  v_wanted    text[];
  v_key       text;
  v_def       jsonb;
  v_name      text;
  v_id        uuid;
  v_n         int;
  v_created   jsonb := '[]'::jsonb;
  v_existing  jsonb := '[]'::jsonb;
  v_limit     jsonb := '[]'::jsonb;
begin
  if not (v_defs->'presets') ? coalesce(p_preset, '') then
    raise exception 'invalid_preset' using errcode = '22023';
  end if;
  select coalesce(array_agg(x), '{}') into v_suggested
    from jsonb_array_elements_text(v_defs->'presets'->p_preset) x;

  -- null = todos los sugeridos; si no, sólo los que el dueño confirmó (y que
  -- el preset sugiere: no se siembra un rol ajeno al rubro).
  v_wanted := coalesce(p_roles, v_suggested);
  select k into v_key from unnest(v_wanted) k where not (k = any (v_suggested)) limit 1;
  if v_key is not null then
    raise exception 'invalid_role: %', v_key using errcode = '22023';
  end if;

  -- Sin roles a medida en el plan: se usan los roles de sistema y no se crea nada.
  if not coalesce(tenant_has_feature_for(v_tenant, 'roles_permisos'), false) then
    return jsonb_build_object('available', false, 'created', v_created,
                              'existing', v_existing, 'skipped_limit', v_limit);
  end if;

  foreach v_key in array (select array(select distinct k from unnest(v_wanted) k order by k)) loop
    v_def  := v_defs->'roles'->v_key;
    v_name := v_def->>'name';

    if v_def ? 'system' or exists (
         select 1 from permission_roles r where r.tenant_id is null and lower(r.name) = lower(v_name)) then
      v_existing := v_existing || jsonb_build_object('key', v_key, 'name', v_name, 'kind', 'system');
      continue;
    end if;

    if exists (select 1 from permission_roles r
                where r.tenant_id = v_tenant and r.deleted_at is null
                  and lower(btrim(r.name)) = lower(v_name)) then
      v_existing := v_existing || jsonb_build_object('key', v_key, 'name', v_name, 'kind', 'custom');
      continue;
    end if;

    select count(*) into v_n from permission_roles where tenant_id = v_tenant and deleted_at is null;
    if v_n >= 30 then
      v_limit := v_limit || jsonb_build_object('key', v_key, 'name', v_name);
      continue;
    end if;

    v_id := permission_role_save(
      null, v_name, v_def->>'description', v_def->>'color', v_def->>'icon', v_def->>'base',
      array(select jsonb_array_elements_text(v_def->'capabilities')),
      'preset:' || p_preset);
    v_created := v_created || jsonb_build_object('key', v_key, 'name', v_name, 'id', v_id);
  end loop;

  if jsonb_array_length(v_created) > 0 then
    insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
    values (v_tenant, auth.uid(), 'tenants', v_tenant, 'industry_preset_roles_applied', null,
            jsonb_build_object('preset', p_preset, 'created', v_created,
                               'existing', v_existing, 'skipped_limit', v_limit));
  end if;

  return jsonb_build_object('available', true, 'created', v_created,
                            'existing', v_existing, 'skipped_limit', v_limit);
end;
$$;

comment on function apply_industry_preset_roles(text, text[]) is
  'PRD-19 · ADR-314: siembra los roles propios sugeridos por el preset de rubro (dueño, roles_permisos, idempotente por nombre, auditado).';

revoke execute on function apply_industry_preset_roles(text, text[]) from public, anon;
grant  execute on function apply_industry_preset_roles(text, text[]) to authenticated;
