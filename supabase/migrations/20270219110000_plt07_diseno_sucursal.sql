-- =============================================================================
-- 20270219110000_plt07_diseno_sucursal  (PLT-07 · ADR-336 · H9 / H92, F6 / F17)
--
-- Diseño del comprobante por sucursal. Hasta ahora el modelo, el acento y el
-- logo del comprobante (tenant_branding.invoice_style) eran sólo del negocio;
-- config_overrides del dominio "ticket" admitía sólo textos.
--
--   1. config_field_type: el dominio "ticket" suma, SÓLO a nivel sucursal
--      (scope = 'store'; ni grupo ni caja), los campos de texto
--        invoice_model     modelo A4 (lista de lib/invoices/models.ts)
--        ticket_model      modelo de ticket térmico (ídem)
--        invoice_accent    color de resalte propio (#rrggbb)
--        invoice_logo_url  logo propio del comprobante (https)
--      Se llama invoice_logo_url (no logo_url) porque _config_base arma la
--      base del dominio con to_jsonb(tenant_branding): "logo_url" heredaría el
--      logo de la marca y se mezclaría con el logo de la sucursal (ADR-049).
--   2. config_field_error: valida los valores cerrados (modelos, hex, https).
--   3. Gating server-side: trigger config_overrides_invoice_style_guard arma
--      el invoice_style equivalente del override y llama a
--      invoice_style_needs_pro (el MISMO criterio del trigger de
--      tenant_branding): un modelo Pro, un acento o un logo propios por
--      sucursal exigen tickets_pro. Cubre config_override_set y
--      config_override_copy (ambos escriben config_overrides). Sólo mira las
--      claves que cambian: un negocio que perdió el plan puede seguir
--      editando los textos de la sucursal (el render ya vuelve al default).
--
-- Orden de resolución (cliente, lib/invoices/style.ts
-- applyBranchInvoiceStyle): override de la sucursal → invoice_style del
-- negocio → default. Sin override, el comportamiento es el de siempre.
--
-- Funciones redefinidas (copiadas de la ÚLTIMA migración que las define):
--   · config_field_type(text, text, text)          -- PLT-07, copia de 20261121200000_nombre_fantasia.sql
--   · config_field_error(text, text, text, jsonb)  -- PLT-07, copia de 20261026100100_balanza_cajon.sql
-- Función nueva:
--   · config_overrides_invoice_style_guard()       -- PLT-07 (trigger)
-- El acceso por sucursal del que edita ya lo exige _config_scope_check
-- (user_allowed_store_ids) dentro de config_override_set / _copy.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Whitelist — PLT-07: copia de 20261121200000_nombre_fantasia.sql + campos
--    de diseño por sucursal.
-- -----------------------------------------------------------------------------
create or replace function config_field_type(p_domain text, p_scope text, p_field text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_domain = 'payment_method' then
      case
        when p_field = 'enabled' then 'bool'
        -- Transferencia (ADR-055): la caja puede mostrar u omitir la pantalla.
        when p_field = 'transfer_show_screen' then 'bool'
        when p_scope = 'register' then null
        when p_field = 'surcharge_pct' then 'num'
        when p_field = 'plan_mode' then 'text'
        when p_field = 'merchant_numbers' then 'map_text'
        when p_field = 'sort' then 'num'
        when p_field = 'transfer_require_reference' then 'bool'
        when p_field = 'transfer_accounts' then 'map_any'
        when p_field = 'transfer_default_account' then 'text'
        else null
      end
    when p_domain = 'pos_settings' then
      case
        when p_field in ('blind_close', 'require_close_reason', 'allow_free_sale',
                         'display_show_unit_prices') then 'bool'
        when p_field = 'close_tolerance' then 'num'
        when p_field in ('display_welcome_message', 'display_thanks_message') then 'text'
        -- ADR-054: reglas del cupón, también por caja (el posnet es de la caja).
        when p_field in ('print_profiles', 'pos_layout', 'card_voucher_rules') then 'map_any'
        when p_scope = 'register' then null
        when p_field in ('allow_negative_stock', 'require_customer', 'require_card_voucher',
                         'offer_warranty', 'auto_email_receipt') then 'bool'
        when p_field = 'rounding_multiple' then 'num'
        when p_field in ('max_discount', 'max_free_sale') then 'map_num'
        -- ADR-063: balanza y cajón por negocio, grupo o sucursal.
        when p_field in ('scale_enabled', 'drawer_open_on_cash') then 'bool'
        when p_field = 'drawer_no_sale' then 'text'
        when p_field = 'scale_label' then 'map_any'
        else null
      end
    when p_domain = 'ticket' then
      case
        when p_scope = 'register' then null
        when p_field = 'use_store_contact' then 'bool'
        -- ADR-124: nombre de fantasía por grupo o sucursal.
        when p_field in ('trade_name', 'legal_name', 'cuit', 'phone', 'address', 'ticket_title',
                         'ticket_legend', 'ticket_footer') then 'text'
        -- PLT-07 (ADR-336): diseño del comprobante SÓLO por sucursal (ni grupo
        -- ni caja). Valores cerrados en config_field_error.
        when p_scope = 'store' and p_field in ('invoice_model', 'ticket_model', 'invoice_accent',
                                               'invoice_logo_url') then 'text'
        else null
      end
    else null
  end;
$$;
grant execute on function config_field_type(text, text, text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. Validación — PLT-07: copia de 20261026100100_balanza_cajon.sql + valores
--    cerrados del diseño por sucursal.
-- -----------------------------------------------------------------------------
create or replace function config_field_error(p_domain text, p_field text, p_type text, p_value jsonb)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_num numeric;
  k     text;
  v     jsonb;
  c_uuid constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
begin
  -- Transferencia (ADR-055): mapa id de cuenta → visible y cuenta por defecto.
  if p_domain = 'payment_method' and p_field = 'transfer_accounts' then
    if jsonb_typeof(p_value) <> 'object' then return 'invalid_type'; end if;
    for k, v in select * from jsonb_each(p_value) loop
      if k !~ c_uuid then return 'invalid_key'; end if;
      if jsonb_typeof(v) <> 'boolean' then return 'invalid_type'; end if;
    end loop;
    return null;
  end if;
  if p_domain = 'payment_method' and p_field = 'transfer_default_account' then
    if jsonb_typeof(p_value) = 'null' then return null; end if;
    if jsonb_typeof(p_value) <> 'string' or (p_value #>> '{}') !~ c_uuid then return 'invalid_type'; end if;
    return null;
  end if;
  -- ADR-063: política del cajón sin venta y formato de etiqueta de balanza.
  if p_domain = 'pos_settings' and p_field = 'drawer_no_sale' then
    if jsonb_typeof(p_value) <> 'string' or (p_value #>> '{}') not in ('allow', 'pin', 'deny') then
      return 'out_of_range';
    end if;
    return null;
  end if;
  if p_domain = 'pos_settings' and p_field = 'scale_label' then
    return scale_label_error(p_value);
  end if;
  -- PLT-07 (ADR-336): diseño del comprobante por sucursal. null = sin dato
  -- (el resolver lo ignora y hereda); para volver a heredar se usa p_clear.
  if p_domain = 'ticket' and p_field in ('invoice_model', 'ticket_model', 'invoice_accent', 'invoice_logo_url') then
    if jsonb_typeof(p_value) = 'null' then return null; end if;
    if jsonb_typeof(p_value) <> 'string' then return 'invalid_type'; end if;
    -- Misma lista que lib/invoices/models.ts (A4_MODELS / TICKET_MODELS).
    if p_field = 'invoice_model' and (p_value #>> '{}') not in
       ('clasico', 'moderno', 'minimal', 'corporativo', 'ejecutivo', 'elegante', 'bloques', 'compacto', 'catalogo') then
      return 'out_of_range';
    end if;
    if p_field = 'ticket_model' and (p_value #>> '{}') not in
       ('clasico', 'compacto', 'destacado', 'moderno', 'minimal') then
      return 'out_of_range';
    end if;
    if p_field = 'invoice_accent' and (p_value #>> '{}') !~ '^#[0-9a-fA-F]{6}$' then
      return 'out_of_range';
    end if;
    if p_field = 'invoice_logo_url' then
      if char_length(p_value #>> '{}') > 500 then return 'too_long'; end if;
      if (p_value #>> '{}') !~ '^https://[^[:space:]]+$' then return 'out_of_range'; end if;
    end if;
    return null;
  end if;

  if p_type = 'bool' then
    if jsonb_typeof(p_value) <> 'boolean' then return 'invalid_type'; end if;
  elsif p_type = 'num' then
    if jsonb_typeof(p_value) <> 'number' then return 'invalid_type'; end if;
    v_num := (p_value #>> '{}')::numeric;
    if p_field = 'surcharge_pct' and (v_num < -100 or v_num > 100) then return 'out_of_range'; end if;
    if p_field in ('rounding_multiple', 'close_tolerance') and (v_num < 0 or v_num > 100000000) then
      return 'out_of_range';
    end if;
    if p_field = 'sort' and (v_num < -10000 or v_num > 10000) then return 'out_of_range'; end if;
  elsif p_type = 'text' then
    if jsonb_typeof(p_value) not in ('string', 'null') then return 'invalid_type'; end if;
    if char_length(coalesce(p_value #>> '{}', '')) > 500 then return 'too_long'; end if;
    if p_field = 'plan_mode' and (p_value #>> '{}') not in ('global', 'plans') then return 'out_of_range'; end if;
  elsif p_type in ('map_text', 'map_num', 'map_any') then
    if jsonb_typeof(p_value) <> 'object' then return 'invalid_type'; end if;
    -- ADR-054: la forma de las reglas del cupón se valida igual que en pos_settings.
    if p_field = 'card_voucher_rules' then return card_voucher_rules_error(p_value); end if;
    if p_type <> 'map_any' then
      for k, v in select * from jsonb_each(p_value) loop
        if char_length(k) > 40 then return 'invalid_key'; end if;
        if p_type = 'map_text' then
          if jsonb_typeof(v) <> 'string' then return 'invalid_type'; end if;
          -- n° de comercio: sólo letras y números, hasta 20 (vacío = sin número).
          if p_field = 'merchant_numbers' and (v #>> '{}') !~ '^[0-9A-Za-z]{0,20}$' then
            return 'invalid_merchant_number';
          end if;
        else
          if jsonb_typeof(v) <> 'number' then return 'invalid_type'; end if;
          if p_field = 'max_discount' and ((v #>> '{}')::numeric < 0 or (v #>> '{}')::numeric > 100) then
            return 'out_of_range';
          end if;
          if p_field = 'max_free_sale' and ((v #>> '{}')::numeric < 0 or (v #>> '{}')::numeric > 100000000) then
            return 'out_of_range';
          end if;
        end if;
      end loop;
    elsif pg_column_size(p_value) > 32000 then
      return 'too_long';
    end if;
  else
    return 'field_not_allowed';
  end if;
  return null;
end;
$$;
grant execute on function config_field_error(text, text, text, jsonb) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. Gating — PLT-07: mismo criterio que trg_assert_invoice_style_feature
--    (invoice_style_needs_pro → tickets_pro).
-- -----------------------------------------------------------------------------
create or replace function config_overrides_invoice_style_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_style jsonb := '{}'::jsonb;
  k       text;
begin
  if new.domain <> 'ticket' or new.deleted_at is not null then return new; end if;
  for k in select jsonb_object_keys(new.patch) loop
    if k not in ('invoice_model', 'ticket_model', 'invoice_accent', 'invoice_logo_url') then continue; end if;
    if tg_op = 'UPDATE' and (new.patch -> k) is not distinct from (old.patch -> k) then continue; end if;
    if jsonb_typeof(new.patch -> k) <> 'string' then continue; end if;
    v_style := v_style || case k
      when 'invoice_model'    then jsonb_build_object('a4_model', new.patch ->> k)
      when 'ticket_model'     then jsonb_build_object('ticket_model', new.patch ->> k)
      when 'invoice_accent'   then jsonb_build_object('accent_mode', 'custom', 'accent_custom', new.patch ->> k)
      when 'invoice_logo_url' then jsonb_build_object('logo_mode', 'custom', 'logo_custom_url', new.patch ->> k)
    end;
  end loop;
  if v_style <> '{}'::jsonb
     and invoice_style_needs_pro(v_style)
     and not tenant_has_feature_for(new.tenant_id, 'tickets_pro') then
    raise exception 'feature_not_in_plan: tickets_pro' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function config_overrides_invoice_style_guard() from public, anon, authenticated;

drop trigger if exists config_overrides_invoice_style_guard on config_overrides;
create trigger config_overrides_invoice_style_guard
  before insert or update on config_overrides
  for each row execute function config_overrides_invoice_style_guard();
