-- =============================================================================
-- HW-05 · ADR-318: visor de cliente de 2 líneas (2 x 20) por Web Serial o el
-- puente local.
--
-- FLAG-OPERATIVO (no es feature de plan): el dueño lo prende para el negocio
-- en pos_settings.pole_display_enabled (apagado por defecto). El equipo es de
-- cada caja: register_hardware.pole_display (transporte, juego de comandos,
-- baudios y puerto del puente), como la balanza y el cajón (ADR-063).
--
-- Partes:
--   A) pos_settings.pole_display_enabled.
--   B) register_hardware_error(): copia de 20261026100100_balanza_cajon.sql
--      con el tipo 'pole_display'.
--   C) register_hardware.pole_display.
--   D) register_hardware_set(): copia de 20261026100100 con p_pole_display
--      (la firma cambia: se borra la de 3 argumentos).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Flag del negocio
-- -----------------------------------------------------------------------------
alter table pos_settings add column if not exists pole_display_enabled boolean not null default false;
comment on column pos_settings.pole_display_enabled is
  'HW-05 (ADR-318): el POS manda ítem, total, vuelto y gracias al visor de 2 líneas de cada caja. Flag operativo, apagado por defecto.';

-- -----------------------------------------------------------------------------
-- B) Validación de la forma
-- -----------------------------------------------------------------------------
create or replace function register_hardware_error(p_kind text, p jsonb)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  k      text;
  v_keys text[];
  v_bk   text;
begin
  if p is null or jsonb_typeof(p) <> 'object' then return 'invalid_type'; end if;
  if p_kind = 'scale' then
    v_keys := array['enabled', 'model', 'transport', 'protocol', 'mode', 'poll_command', 'poll_ms',
                    'regex', 'unit', 'baud', 'data_bits', 'parity', 'stop_bits',
                    'bridge_kind', 'bridge_path', 'bridge_host', 'bridge_port'];
  elsif p_kind = 'drawer' then
    v_keys := array['has_drawer', 'printer_id', 'transport', 'pin', 'on_ms', 'off_ms', 'baud',
                    'bridge_kind', 'bridge_path', 'bridge_host', 'bridge_port'];
  elsif p_kind = 'pole_display' then
    v_keys := array['transport', 'protocol', 'baud', 'bridge_kind', 'bridge_path'];
  else
    return 'invalid_kind';
  end if;
  for k in select jsonb_object_keys(p) loop
    if not (k = any (v_keys)) then return 'invalid_key'; end if;
  end loop;
  if pg_column_size(p) > 4000 then return 'too_long'; end if;

  -- Conexión al puente (común).
  v_bk := nullif(p ->> 'bridge_kind', '');
  if v_bk is not null and v_bk not in ('serial', 'tcp') then return 'invalid_bridge'; end if;
  if v_bk = 'serial' and coalesce(p ->> 'bridge_path', '') !~ '^[A-Za-z0-9_./:-]{1,64}$' then
    return 'invalid_bridge';
  end if;
  if v_bk = 'tcp' and (coalesce(p ->> 'bridge_host', '') !~ '^[A-Za-z0-9.-]{1,253}$'
                       or not _jsonb_num_between(p -> 'bridge_port', 1, 65535)) then
    return 'invalid_bridge';
  end if;
  if p ? 'baud' then
    if jsonb_typeof(p -> 'baud') <> 'number' then return 'out_of_range'; end if;
    if (p ->> 'baud')::numeric not in (1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200) then
      return 'out_of_range';
    end if;
  end if;

  if p_kind = 'scale' then
    if jsonb_typeof(coalesce(p -> 'enabled', 'false'::jsonb)) <> 'boolean' then return 'invalid_type'; end if;
    if char_length(coalesce(p ->> 'model', '')) > 60 then return 'too_long'; end if;
    if coalesce(p ->> 'transport', 'webserial') not in ('webserial', 'bridge', 'simulator') then return 'invalid_transport'; end if;
    if coalesce(p ->> 'protocol', 'generic') not in ('systel', 'kretz', 'moretti', 'generic') then return 'invalid_protocol'; end if;
    if coalesce(p ->> 'mode', 'continuous') not in ('continuous', 'poll') then return 'invalid_mode'; end if;
    if char_length(coalesce(p ->> 'poll_command', '')) > 24 then return 'too_long'; end if;
    if p ? 'poll_ms' and not _jsonb_num_between(p -> 'poll_ms', 100, 5000) then return 'out_of_range'; end if;
    if char_length(coalesce(p ->> 'regex', '')) > 200 then return 'too_long'; end if;
    if coalesce(p ->> 'unit', 'kg') not in ('kg', 'g') then return 'invalid_unit'; end if;
    if p ? 'data_bits' and coalesce(p ->> 'data_bits', '') not in ('7', '8') then return 'out_of_range'; end if;
    if p ? 'stop_bits' and coalesce(p ->> 'stop_bits', '') not in ('1', '2') then return 'out_of_range'; end if;
    if p ? 'parity' and coalesce(p ->> 'parity', '') not in ('none', 'even', 'odd') then return 'out_of_range'; end if;
    if coalesce(p ->> 'transport', 'webserial') = 'bridge' and v_bk is null then return 'invalid_bridge'; end if;
  elsif p_kind = 'pole_display' then
    -- El visor va por un puerto de la PC (serie o USB serie): sin red.
    if coalesce(p ->> 'transport', 'none') not in ('webserial', 'bridge', 'simulator', 'none') then
      return 'invalid_transport';
    end if;
    if coalesce(p ->> 'protocol', 'dmd') not in ('dmd', 'cd5220') then return 'invalid_protocol'; end if;
    if v_bk = 'tcp' then return 'invalid_bridge'; end if;
    if coalesce(p ->> 'transport', 'none') = 'bridge' and v_bk is null then return 'invalid_bridge'; end if;
  else
    if jsonb_typeof(coalesce(p -> 'has_drawer', 'true'::jsonb)) <> 'boolean' then return 'invalid_type'; end if;
    if jsonb_typeof(coalesce(p -> 'printer_id', 'null'::jsonb)) not in ('null', 'string') then return 'invalid_type'; end if;
    if jsonb_typeof(p -> 'printer_id') = 'string'
       and (p ->> 'printer_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      return 'invalid_type';
    end if;
    if coalesce(p ->> 'transport', 'none') not in ('webserial', 'webusb', 'bridge', 'simulator', 'none') then
      return 'invalid_transport';
    end if;
    if coalesce(p ->> 'pin', '2') not in ('2', '5') then return 'out_of_range'; end if;
    if p ? 'on_ms' and not _jsonb_num_between(p -> 'on_ms', 2, 510) then return 'out_of_range'; end if;
    if p ? 'off_ms' and not _jsonb_num_between(p -> 'off_ms', 2, 510) then return 'out_of_range'; end if;
    if coalesce(p ->> 'transport', 'none') = 'bridge' and v_bk is null then return 'invalid_bridge'; end if;
  end if;
  return null;
end;
$$;

-- -----------------------------------------------------------------------------
-- C) Columna del visor por caja
-- -----------------------------------------------------------------------------
alter table register_hardware
  add column if not exists pole_display jsonb not null default '{"transport": "none"}'::jsonb;
alter table register_hardware drop constraint if exists register_hardware_pole_display_check;
alter table register_hardware add constraint register_hardware_pole_display_check
  check (register_hardware_error('pole_display', pole_display) is null);
comment on column register_hardware.pole_display is
  'HW-05 (ADR-318): visor de cliente de 2 x 20 de la caja. Escritura sólo por register_hardware_set().';

-- -----------------------------------------------------------------------------
-- D) register_hardware_set con el visor
-- -----------------------------------------------------------------------------
drop function if exists register_hardware_set(uuid, jsonb, jsonb);

create or replace function register_hardware_set(
  p_register_id  uuid,
  p_scale        jsonb default null,
  p_drawer       jsonb default null,
  p_pole_display jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_store  uuid;
  v_before register_hardware%rowtype;
  v_after  register_hardware%rowtype;
  v_err    text;
  v_pid    uuid;
begin
  if v_tenant is null or auth.uid() is null then raise exception 'no_tenant'; end if;
  select store_id into v_store from cash_registers
   where id = p_register_id and tenant_id = v_tenant and deleted_at is null;
  if v_store is null then raise exception 'register_not_found'; end if;
  if not (is_tenant_manager() and user_can_access_store(v_store)) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  if p_scale is not null then
    v_err := register_hardware_error('scale', p_scale);
    if v_err is not null then raise exception 'invalid_scale: %', v_err using errcode = '22023'; end if;
    if coalesce((p_scale ->> 'enabled')::boolean, false) and not tenant_has_feature_for(v_tenant, 'balanza') then
      raise exception 'feature_not_in_plan: balanza' using errcode = '42501';
    end if;
  end if;
  if p_drawer is not null then
    v_err := register_hardware_error('drawer', p_drawer);
    if v_err is not null then raise exception 'invalid_drawer: %', v_err using errcode = '22023'; end if;
    if coalesce((p_drawer ->> 'has_drawer')::boolean, true)
       and coalesce(p_drawer ->> 'transport', 'none') <> 'none'
       and not tenant_has_feature_for(v_tenant, 'cajon_dinero') then
      raise exception 'feature_not_in_plan: cajon_dinero' using errcode = '42501';
    end if;
    -- La impresora que abre el cajón tiene que ser de esta sucursal y de esta
    -- caja (o de la sucursal, sin caja).
    v_pid := nullif(p_drawer ->> 'printer_id', '')::uuid;
    if v_pid is not null and not exists (
         select 1 from printers pr
          where pr.id = v_pid and pr.tenant_id = v_tenant and pr.store_id = v_store
            and pr.deleted_at is null
            and (pr.cash_register_id is null or pr.cash_register_id = p_register_id)) then
      raise exception 'printer_not_found' using errcode = '23503';
    end if;
  end if;
  -- HW-05: el visor es flag operativo (sin feature de plan); sólo la forma.
  if p_pole_display is not null then
    v_err := register_hardware_error('pole_display', p_pole_display);
    if v_err is not null then raise exception 'invalid_pole_display: %', v_err using errcode = '22023'; end if;
  end if;

  select * into v_before from register_hardware where cash_register_id = p_register_id;
  insert into register_hardware as h
    (cash_register_id, tenant_id, store_id, scale, drawer, pole_display, updated_at, updated_by)
  values (p_register_id, v_tenant, v_store,
          coalesce(p_scale, '{"enabled": false}'::jsonb),
          coalesce(p_drawer, '{"has_drawer": true, "transport": "none"}'::jsonb),
          coalesce(p_pole_display, '{"transport": "none"}'::jsonb),
          now(), auth.uid())
  on conflict (cash_register_id) do update
    set scale = coalesce(p_scale, h.scale),
        drawer = coalesce(p_drawer, h.drawer),
        pole_display = coalesce(p_pole_display, h.pole_display),
        store_id = v_store,
        updated_at = now(),
        updated_by = auth.uid()
  returning * into v_after;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data, store_id)
  values (v_tenant, auth.uid(), 'cash_registers', p_register_id, 'register_hardware_changed',
          case when v_before.cash_register_id is null then null
               else jsonb_build_object('scale', v_before.scale, 'drawer', v_before.drawer,
                                       'pole_display', v_before.pole_display) end,
          jsonb_build_object('scale', v_after.scale, 'drawer', v_after.drawer, 'pole_display', v_after.pole_display),
          v_store);
  return to_jsonb(v_after);
end;
$$;
revoke all on function register_hardware_set(uuid, jsonb, jsonb, jsonb) from public, anon;
grant execute on function register_hardware_set(uuid, jsonb, jsonb, jsonb) to authenticated;
