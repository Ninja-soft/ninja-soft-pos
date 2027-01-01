-- =============================================================================
-- FIS-015 · FCE MiPyME: emisión de los tipos 201 a 213 (ADR-307)
-- =============================================================================
-- Factura de Crédito Electrónica MiPyMEs (Ley 27.440, RG 4367 y
-- modificatorias) por WSFEv1: tipos 201/206/211 (factura A/B/C), 202/207/212
-- (ND) y 203/208/213 (NC). Emitir un comprobante fiscal es irreversible y la
-- FCE todavía no pasó por homologación (FIS-018, humano): queda detrás del
-- feature flag `arca_fce` (per_tenant, apagado para todos) Y del switch del
-- negocio `arca_settings.fce_enabled` (apagado). Con cualquiera de los dos
-- apagados, nada cambia: se emite la factura común de siempre.
--
--   A) Catálogo: flag `arca_fce` (default false) y parámetro con vigencia
--      `fce_min_amount` (plantilla 0 = sin configurar: el monto mínimo depende
--      de la actividad; el negocio lo carga con vigencia en tax_custom_values).
--   B) Columnas: arca_settings.fce_* (switch, CBU, alias, transferencia
--      SCA/ADC, días de vencimiento), customers.fce_obligado y la decisión
--      congelada en fiscal_documents.fce / fce_* (el worker la lee de la foto:
--      arca_snapshot devuelve la fila entera).
--   C) Helpers: arca_fce_flag_on, arca_fce_cbte_tipo, _arca_fce_applies
--      (espejo de fceApplies en _shared/arca/comprobante.ts), _cbu_valid.
--   D) Trigger fiscal_documents_fce (BEFORE INSERT/UPDATE): decide el tipo al
--      alta. Factura: flag + switch + CBU + letra A/B/C + receptor con CUIT
--      marcado fce_obligado + importe >= mínimo vigente → 201/206/211. NC/ND
--      asociada a una FCE → 203/208/213 o 202/207/212 SIEMPRE (aunque el flag
--      se haya apagado después: una FCE no se acredita con una NC común), con
--      el opcional 22 de anulación en N: "S" sólo corresponde cuando el
--      comprador rechazó la FCE (validación 10154 del manual WSFEv1), un dato
--      de wsfecred que todavía no existe (FIS-016).
--      En el reproceso (arca_document_retry recalcula el tipo común) vuelve a
--      mapear al tipo FCE. La decisión no cambia después del alta.
--   E) RPC arca_fce_settings_save / arca_fce_get / customer_set_fce_obligado:
--      SECURITY DEFINER + search_path, dueño o encargado, plan
--      facturacion_afip, flag arca_fce (apagado → feature_disabled: arca_fce
--      sin escribir) y auditadas. customers_fce_guard: fce_obligado sólo por
--      la RPC (nunca por REST).
--
-- Sin cambios en la idempotencia: el alta sigue por arca_enqueue_sale /
-- arca_enqueue_return / arca_enqueue_void_nc / arca_enqueue_debit_note (sus
-- índices únicos y claves); el trigger sólo cambia el tipo de la misma fila.
-- Rollback: ver ADR-307.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Catálogo
-- -----------------------------------------------------------------------------
insert into feature_flags (key, description, default_enabled)
values ('arca_fce', '[per_tenant] FCE MiPyME ARCA (FIS-015, tipos 201 a 213). Apagada hasta validar en homologación.', false)
on conflict (key) do nothing;

insert into tax_parameters (key, valid_from, value, note)
values ('fce_min_amount', '2000-01-01', 0,
        'FCE MiPyME (FIS-015): monto mínimo desde el que la factura a una empresa obligada es FCE. Depende de la actividad del emisor (consultarlo en ARCA); 0 = sin configurar, no se emite FCE.')
on conflict do nothing;

-- -----------------------------------------------------------------------------
-- B) Columnas
-- -----------------------------------------------------------------------------
alter table arca_settings
  add column if not exists fce_enabled      boolean not null default false,
  add column if not exists fce_cbu          text,
  add column if not exists fce_alias        text,
  add column if not exists fce_transfer     text not null default 'SCA',
  add column if not exists fce_payment_days integer not null default 30;

alter table arca_settings drop constraint if exists arca_settings_fce_ck;
alter table arca_settings add constraint arca_settings_fce_ck check (
  (fce_cbu is null or fce_cbu ~ '^[0-9]{22}$')
  and (fce_alias is null or fce_alias ~ '^[A-Za-z0-9.-]{6,20}$')
  and fce_transfer in ('SCA', 'ADC')
  and fce_payment_days between 0 and 365
  and (not fce_enabled or fce_cbu is not null)
);
comment on column arca_settings.fce_enabled is
  'FIS-015: el negocio es MiPyME y emite FCE (201 a 213) a los clientes obligados. Además exige el flag arca_fce.';

alter table customers
  add column if not exists fce_obligado boolean not null default false;
comment on column customers.fce_obligado is
  'FIS-015: empresa obligada a recibir FCE MiPyME (Registro de FCE de ARCA). Cargada a mano (customer_set_fce_obligado).';

alter table fiscal_documents
  add column if not exists fce              boolean not null default false,
  add column if not exists fce_cbu          text,
  add column if not exists fce_alias        text,
  add column if not exists fce_transfer     text,
  add column if not exists fce_payment_days integer,
  add column if not exists fce_anulacion    boolean;

alter table fiscal_documents drop constraint if exists fiscal_documents_fce_ck;
alter table fiscal_documents add constraint fiscal_documents_fce_ck check (
  fce = (coalesce(cbte_tipo, 0) in (201, 202, 203, 206, 207, 208, 211, 212, 213))
  and (fce_cbu is null or fce_cbu ~ '^[0-9]{22}$')
  and (fce_transfer is null or fce_transfer in ('SCA', 'ADC'))
  and (fce_payment_days is null or fce_payment_days between 0 and 365)
);
comment on column fiscal_documents.fce is
  'FIS-015: comprobante FCE MiPyME (201 a 213). Decidido al alta (trigger fiscal_documents_fce); no cambia.';

-- -----------------------------------------------------------------------------
-- C) Helpers
-- -----------------------------------------------------------------------------
-- Flag del negocio: override en tenant_feature_flags → default del catálogo →
-- false (el mismo orden que FIS-012b y resolveTenantFlag).
create or replace function arca_fce_flag_on(p_tenant uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select tff.enabled from tenant_feature_flags tff
       join feature_flags ff on ff.id = tff.feature_flag_id
      where tff.tenant_id = p_tenant and ff.key = 'arca_fce'
      limit 1),
    (select ff.default_enabled from feature_flags ff where ff.key = 'arca_fce'),
    false);
$$;
revoke all on function arca_fce_flag_on(uuid) from public, anon, authenticated;

-- Tipo FCE por letra (espejo de fceTipoFor). FEParamGetTiposCbte: 201/202/203
-- A, 206/207/208 B, 211/212/213 C. Otras letras: null.
create or replace function arca_fce_cbte_tipo(p_letter text, p_kind text)
returns integer
language sql
immutable
set search_path = public, pg_temp
as $$
  select case p_letter
    when 'A' then case p_kind when 'factura' then 201 when 'nd' then 202 when 'nc' then 203 end
    when 'B' then case p_kind when 'factura' then 206 when 'nd' then 207 when 'nc' then 208 end
    when 'C' then case p_kind when 'factura' then 211 when 'nd' then 212 when 'nc' then 213 end
  end;
$$;
revoke all on function arca_fce_cbte_tipo(text, text) from public, anon;
grant execute on function arca_fce_cbte_tipo(text, text) to authenticated, service_role;

-- ¿La factura es FCE? Espejo de fceApplies (tests/unit/fis015Fce.test.ts).
create or replace function _arca_fce_applies(
  p_flag     boolean,
  p_enabled  boolean,
  p_cbu      text,
  p_letter   text,
  p_doc_tipo integer,
  p_obligado boolean,
  p_amount   numeric,
  p_min      numeric
)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(
    p_flag and p_enabled
    and p_cbu ~ '^[0-9]{22}$'
    and p_letter in ('A', 'B', 'C')
    and p_doc_tipo = 80
    and p_obligado
    and p_min > 0
    and p_amount >= p_min,
    false);
$$;
revoke all on function _arca_fce_applies(boolean, boolean, text, text, integer, boolean, numeric, numeric) from public, anon, authenticated;

-- CBU (BCRA): 22 dígitos, dos bloques con dígito verificador (pesos 7139713 y
-- 3971397139713). Espejo de cbuValid.
create or replace function _cbu_valid(p text)
returns boolean
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  w1 int[] := array[7, 1, 3, 9, 7, 1, 3];
  w2 int[] := array[3, 9, 7, 1, 3, 9, 7, 1, 3, 9, 7, 1, 3];
  s  int := 0;
  i  int;
begin
  if p is null or p !~ '^[0-9]{22}$' then
    return false;
  end if;
  for i in 1..7 loop
    s := s + substr(p, i, 1)::int * w1[i];
  end loop;
  if (10 - s % 10) % 10 <> substr(p, 8, 1)::int then
    return false;
  end if;
  s := 0;
  for i in 1..13 loop
    s := s + substr(p, 8 + i, 1)::int * w2[i];
  end loop;
  return (10 - s % 10) % 10 = substr(p, 22, 1)::int;
end;
$$;
revoke all on function _cbu_valid(text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) Decisión del tipo (trigger)
-- -----------------------------------------------------------------------------
create or replace function trg_fiscal_documents_fce()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_kind  text := case new.origin when 'sale' then 'factura' when 'debit' then 'nd' else 'nc' end;
  v_set   arca_settings%rowtype;
  v_assoc fiscal_documents%rowtype;
  v_rec   jsonb;
  v_at    timestamptz;
  v_cust  uuid;
  v_doc   integer;
  v_oblig boolean;
  v_min   numeric;
begin
  if tg_op = 'UPDATE' then
    -- La decisión se toma al alta y no cambia.
    new.fce := old.fce;
    new.fce_cbu := old.fce_cbu;
    new.fce_alias := old.fce_alias;
    new.fce_transfer := old.fce_transfer;
    new.fce_payment_days := old.fce_payment_days;
    new.fce_anulacion := old.fce_anulacion;
    -- El reproceso recalcula el tipo común (arca_cbte_tipo): vuelve al FCE.
    if old.fce and new.cbte_tipo is distinct from old.cbte_tipo then
      new.cbte_tipo := arca_fce_cbte_tipo(new.cbte_letter, v_kind);
      if new.cbte_tipo is null then
        raise exception 'fce_letter_not_supported';
      end if;
    end if;
    return new;
  end if;

  new.fce := false;
  new.fce_cbu := null;
  new.fce_alias := null;
  new.fce_transfer := null;
  new.fce_payment_days := null;
  new.fce_anulacion := null;

  if new.origin = 'sale' then
    if new.sale_id is null or new.cbte_letter is null or new.cbte_letter not in ('A', 'B', 'C')
       or new.cbte_tipo is distinct from arca_cbte_tipo(new.cbte_letter, 'factura') then
      return new;
    end if;
    select * into v_set from arca_settings where tenant_id = new.tenant_id;
    if not found or not v_set.fce_enabled or not arca_fce_flag_on(new.tenant_id) then
      return new;
    end if;
    select coalesce(new.receptor_override, s.fiscal_snapshot -> 'receptor', '{}'::jsonb), s.created_at
      into v_rec, v_at
      from sales s where s.id = new.sale_id and s.tenant_id = new.tenant_id;
    v_rec := coalesce(v_rec, '{}'::jsonb);
    if (v_rec ->> 'customer_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      v_cust := (v_rec ->> 'customer_id')::uuid;
    end if;
    if (v_rec ->> 'arca_doc_type') ~ '^[0-9]{1,4}$' then
      v_doc := (v_rec ->> 'arca_doc_type')::int;
    end if;
    select c.fce_obligado into v_oblig
      from customers c where c.id = v_cust and c.tenant_id = new.tenant_id and c.deleted_at is null;
    v_min := tax_param_for(new.tenant_id, 'fce_min_amount',
                           (coalesce(v_at, now()) at time zone 'America/Argentina/Buenos_Aires')::date);
    if _arca_fce_applies(true, v_set.fce_enabled, v_set.fce_cbu, new.cbte_letter, v_doc,
                         coalesce(v_oblig, false), new.imp_total, v_min) then
      new.fce := true;
      new.cbte_tipo := arca_fce_cbte_tipo(new.cbte_letter, 'factura');
      new.fce_cbu := v_set.fce_cbu;
      new.fce_alias := v_set.fce_alias;
      new.fce_transfer := v_set.fce_transfer;
      new.fce_payment_days := v_set.fce_payment_days;
    end if;
    return new;
  end if;

  -- NC / ND: siguen a la factura asociada (aunque el flag esté apagado hoy).
  if new.assoc_document_id is not null then
    select * into v_assoc from fiscal_documents
     where id = new.assoc_document_id and tenant_id = new.tenant_id;
    if found and v_assoc.fce and new.cbte_letter is not null then
      new.fce := true;
      new.cbte_tipo := arca_fce_cbte_tipo(new.cbte_letter, v_kind);
      if new.cbte_tipo is null then
        raise exception 'fce_letter_not_supported';
      end if;
      -- Opcional 22 = N: "S" sólo si el comprador rechazó la FCE (FIS-016).
      new.fce_anulacion := false;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function trg_fiscal_documents_fce() from public, anon, authenticated;

drop trigger if exists fiscal_documents_fce on fiscal_documents;
create trigger fiscal_documents_fce
  before insert or update of cbte_tipo, cbte_letter, fce, fce_cbu, fce_alias, fce_transfer, fce_payment_days, fce_anulacion
  on fiscal_documents
  for each row execute function trg_fiscal_documents_fce();

-- fce_obligado sólo por customer_set_fce_obligado (SECURITY DEFINER: ahí
-- current_user no es authenticated). Por REST, rechazado.
create or replace function trg_customers_fce_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user in ('authenticated', 'anon')
     and ((tg_op = 'INSERT' and new.fce_obligado)
          or (tg_op = 'UPDATE' and new.fce_obligado is distinct from old.fce_obligado)) then
    raise exception 'use_customer_set_fce_obligado' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function trg_customers_fce_guard() from public, anon, authenticated;

drop trigger if exists customers_fce_guard on customers;
create trigger customers_fce_guard
  before insert or update of fce_obligado on customers
  for each row execute function trg_customers_fce_guard();

-- -----------------------------------------------------------------------------
-- E) RPC
-- -----------------------------------------------------------------------------
-- Configuración FCE del negocio. El mínimo se guarda como versión con vigencia
-- del parámetro fce_min_amount (tax_custom_values, desde p_min_from o hoy).
create or replace function arca_fce_settings_save(
  p_enabled      boolean,
  p_cbu          text,
  p_alias        text default null,
  p_transfer     text default 'SCA',
  p_payment_days integer default 30,
  p_min_amount   numeric default null,
  p_min_from     date default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant   uuid := current_tenant_id();
  v_before   arca_settings%rowtype;
  v_after    arca_settings%rowtype;
  v_cbu      text := nullif(regexp_replace(coalesce(p_cbu, ''), '\D', '', 'g'), '');
  v_alias    text := nullif(btrim(coalesce(p_alias, '')), '');
  v_transfer text := upper(coalesce(nullif(btrim(p_transfer), ''), 'SCA'));
  v_days     integer := coalesce(p_payment_days, 30);
  v_min      numeric;
  v_from     date := coalesce(p_min_from, (now() at time zone 'America/Argentina/Buenos_Aires')::date);
begin
  if v_tenant is null or auth.uid() is null then
    raise exception 'no_tenant';
  end if;
  if not coalesce(arca_can_manage(), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'facturacion_afip') then
    raise exception 'feature_not_in_plan: facturacion_afip';
  end if;
  if not arca_fce_flag_on(v_tenant) then
    raise exception 'feature_disabled: arca_fce';
  end if;
  perform assert_staff_operational();
  perform assert_account_active(v_tenant);

  select * into v_before from arca_settings where tenant_id = v_tenant for update;
  if not found then
    raise exception 'not_enabled';
  end if;
  if v_cbu is not null and not _cbu_valid(v_cbu) then
    raise exception 'fce_invalid_cbu';
  end if;
  if v_alias is not null and v_alias !~ '^[A-Za-z0-9.-]{6,20}$' then
    raise exception 'fce_invalid_alias';
  end if;
  if v_transfer not in ('SCA', 'ADC') then
    raise exception 'fce_invalid_transfer';
  end if;
  if v_days < 0 or v_days > 365 then
    raise exception 'fce_invalid_payment_days';
  end if;
  if p_min_amount is not null then
    v_min := round(p_min_amount, 2);
    if v_min <= 0 or v_min > 999999999999.99 then
      raise exception 'fce_invalid_min_amount';
    end if;
    insert into tax_custom_values (tenant_id, catalog, item_key, valid_from, data, notes, created_by)
    values (v_tenant, 'parameter', 'fce_min_amount', v_from, jsonb_build_object('value', v_min),
            'FCE MiPyME (FIS-015)', auth.uid())
    on conflict (tenant_id, catalog, item_key, valid_from) where deleted_at is null
    do update set data = excluded.data, is_active = true;
  end if;
  if coalesce(p_enabled, false) then
    if v_cbu is null then
      raise exception 'fce_cbu_required';
    end if;
    if coalesce(tax_param_for(v_tenant, 'fce_min_amount', (now() at time zone 'America/Argentina/Buenos_Aires')::date), 0) <= 0 then
      raise exception 'fce_min_amount_required';
    end if;
  end if;

  update arca_settings set
    fce_enabled = coalesce(p_enabled, false),
    fce_cbu = v_cbu,
    fce_alias = v_alias,
    fce_transfer = v_transfer,
    fce_payment_days = v_days,
    updated_at = now(),
    updated_by = auth.uid()
  where tenant_id = v_tenant
  returning * into v_after;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'arca_settings', v_tenant, 'arca_fce_settings_saved',
          jsonb_build_object('fce_enabled', v_before.fce_enabled, 'fce_cbu', v_before.fce_cbu,
                             'fce_alias', v_before.fce_alias, 'fce_transfer', v_before.fce_transfer,
                             'fce_payment_days', v_before.fce_payment_days),
          jsonb_build_object('fce_enabled', v_after.fce_enabled, 'fce_cbu', v_after.fce_cbu,
                             'fce_alias', v_after.fce_alias, 'fce_transfer', v_after.fce_transfer,
                             'fce_payment_days', v_after.fce_payment_days,
                             'fce_min_amount', v_min, 'fce_min_from', case when v_min is not null then v_from end));

  return jsonb_build_object(
    'ok', true,
    'enabled', v_after.fce_enabled,
    'cbu', v_after.fce_cbu,
    'alias', v_after.fce_alias,
    'transfer', v_after.fce_transfer,
    'payment_days', v_after.fce_payment_days,
    'min_amount', tax_param_for(v_tenant, 'fce_min_amount', (now() at time zone 'America/Argentina/Buenos_Aires')::date));
end;
$$;
revoke all on function arca_fce_settings_save(boolean, text, text, text, integer, numeric, date) from public, anon;
grant execute on function arca_fce_settings_save(boolean, text, text, text, integer, numeric, date) to authenticated;

-- Estado FCE para la pantalla de ajustes (dueño o encargado). Con el flag
-- apagado devuelve flag = false y nada más.
create or replace function arca_fce_get()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_set    arca_settings%rowtype;
begin
  if v_tenant is null or auth.uid() is null then
    raise exception 'no_tenant';
  end if;
  if not coalesce(arca_can_manage(), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not arca_fce_flag_on(v_tenant) then
    return jsonb_build_object('flag', false);
  end if;
  select * into v_set from arca_settings where tenant_id = v_tenant;
  return jsonb_build_object(
    'flag', true,
    'feature', tenant_has_feature_for(v_tenant, 'facturacion_afip'),
    'configured', found,
    'enabled', coalesce(v_set.fce_enabled, false),
    'cbu', v_set.fce_cbu,
    'alias', v_set.fce_alias,
    'transfer', coalesce(v_set.fce_transfer, 'SCA'),
    'payment_days', coalesce(v_set.fce_payment_days, 30),
    'min_amount', tax_param_for(v_tenant, 'fce_min_amount', (now() at time zone 'America/Argentina/Buenos_Aires')::date));
end;
$$;
revoke all on function arca_fce_get() from public, anon;
grant execute on function arca_fce_get() to authenticated;

-- Marca "obligado a recibir FCE" de un cliente (con CUIT).
create or replace function customer_set_fce_obligado(p_customer_id uuid, p_obligado boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_cust   customers%rowtype;
  v_on     boolean := coalesce(p_obligado, false);
begin
  if v_tenant is null or auth.uid() is null then
    raise exception 'no_tenant';
  end if;
  if not coalesce(arca_can_manage(), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'facturacion_afip') then
    raise exception 'feature_not_in_plan: facturacion_afip';
  end if;
  if not arca_fce_flag_on(v_tenant) then
    raise exception 'feature_disabled: arca_fce';
  end if;
  perform assert_staff_operational();
  perform assert_account_active(v_tenant);

  select * into v_cust from customers
   where id = p_customer_id and tenant_id = v_tenant and deleted_at is null
   for update;
  if not found then
    raise exception 'customer_not_found';
  end if;
  if v_on and doc_type_arca_id(v_cust.document_type) <> 80 then
    raise exception 'customer_without_cuit';
  end if;
  if v_cust.fce_obligado = v_on then
    return jsonb_build_object('ok', true, 'changed', false, 'fce_obligado', v_on);
  end if;

  update customers set fce_obligado = v_on where id = v_cust.id;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'customers', v_cust.id, 'customer_fce_obligado_set',
          jsonb_build_object('fce_obligado', v_cust.fce_obligado),
          jsonb_build_object('fce_obligado', v_on));
  return jsonb_build_object('ok', true, 'changed', true, 'fce_obligado', v_on);
end;
$$;
revoke all on function customer_set_fce_obligado(uuid, boolean) from public, anon;
grant execute on function customer_set_fce_obligado(uuid, boolean) to authenticated;
