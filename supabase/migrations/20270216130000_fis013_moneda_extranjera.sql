-- =============================================================================
-- FIS-013 · Factura en moneda extranjera (MonId / MonCotiz / CanMisMonExt) · ADR-319
-- =============================================================================
-- Hasta hoy todo comprobante sale en pesos (worker.ts: MonId = PES, MonCotiz
-- = 1). Una venta con lista en moneda (ADR-058) se convierte a pesos al
-- vender; ahora el negocio puede pedir que su factura salga en esa moneda.
-- Emitir es irreversible y no pasó por homologación (FIS-018): detrás del
-- feature flag `arca_moneda_extranjera` (per_tenant, apagado para todos). Con
-- el flag apagado, o con la venta sin moneda (invoice_currency null), nada
-- cambia: el comprobante sale en pesos como siempre.
--
--   A) Catálogo: flag `arca_moneda_extranjera` (default false).
--   B) Columnas (aditivas, default null):
--      sales.invoice_currency (código ARCA de FEParamGetTiposMonedas: DOL,
--      060…; null = PES), sales.invoice_fx (cotización cargada, la de la
--      lista), sales.invoice_pay_in_currency (CanMisMonExt = S).
--      fiscal_documents.mon_id / mon_fx / mon_cancela: la moneda congelada
--      en el comprobante (la foto, arca_snapshot, devuelve la fila entera).
--   C) arca_moneda_flag_on(tenant): override → default del catálogo → false.
--   D) Trigger fiscal_documents_moneda (BEFORE INSERT / UPDATE): la factura
--      copia la moneda de la venta si el flag está prendido; la NC / ND sigue
--      a su comprobante asociado SIEMPRE (la misma moneda que la factura que
--      acredita o debita, validación 10181 del manual para la FCE). Después
--      del alta sólo la cambia sale_set_invoice_currency.
--   E) Guard sales_invoice_currency_guard: las columnas invoice_* sólo por la
--      RPC (nunca por REST).
--   F) RPC sale_set_invoice_currency: SECURITY DEFINER + search_path, dueño o
--      encargado, plan facturacion_afip, flag (feature_disabled:
--      arca_moneda_extranjera sin escribir), auditada; si la factura de la
--      venta ya existe y todavía no salió, le actualiza la moneda.
--   G) arca_log_event recreada (-- FIS-013, copia de
--      20270128100000_fis001_offline_cbte_date.sql): acepta la acción
--      informativa 'cotizacion_arca' (la cotización de ARCA que usó el worker).
--
-- El worker (_shared/arca/worker.ts) pide FEParamGetCotizacion del día hábil
-- anterior, compara con la cargada (más del 10 % → requiere acción), y manda
-- MonId, MonCotiz (la de ARCA) y CanMisMonExt con los importes convertidos.
-- fiscal_documents.imp_total sigue en pesos.
-- Idempotencia: sin cambios (mismas claves e índices de alta).
-- Rollback: ver ADR-319.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Catálogo
-- -----------------------------------------------------------------------------
insert into feature_flags (key, description, default_enabled)
values ('arca_moneda_extranjera', '[per_tenant] Factura ARCA en moneda extranjera (FIS-013, MonId / MonCotiz). Apagada hasta validar en homologación.', false)
on conflict (key) do nothing;

-- -----------------------------------------------------------------------------
-- B) Columnas
-- -----------------------------------------------------------------------------
alter table sales
  add column if not exists invoice_currency        text,
  add column if not exists invoice_fx              numeric(18,6),
  add column if not exists invoice_pay_in_currency boolean;

alter table sales drop constraint if exists sales_invoice_currency_ck;
alter table sales add constraint sales_invoice_currency_ck check (
  (invoice_currency is null) = (invoice_fx is null)
  and (invoice_currency is null or (invoice_currency ~ '^[A-Z0-9]{3}$' and invoice_currency <> 'PES'))
  and (invoice_fx is null or invoice_fx > 0)
);
comment on column sales.invoice_currency is
  'FIS-013: moneda en que se pide la factura (código ARCA, FEParamGetTiposMonedas). null = pesos. Sólo por sale_set_invoice_currency.';
comment on column sales.invoice_fx is
  'FIS-013: cotización cargada para la factura en moneda (pesos por unidad). Sólo por sale_set_invoice_currency.';
comment on column sales.invoice_pay_in_currency is
  'FIS-013: la venta se cancela en la misma moneda extranjera (CanMisMonExt = S).';

alter table fiscal_documents
  add column if not exists mon_id      text,
  add column if not exists mon_fx      numeric(18,6),
  add column if not exists mon_cancela boolean;

alter table fiscal_documents drop constraint if exists fiscal_documents_moneda_ck;
alter table fiscal_documents add constraint fiscal_documents_moneda_ck check (
  (mon_id is null) = (mon_fx is null)
  and (mon_id is null or (mon_id ~ '^[A-Z0-9]{3}$' and mon_id <> 'PES'))
  and (mon_fx is null or mon_fx > 0)
);
comment on column fiscal_documents.mon_id is
  'FIS-013: moneda del comprobante (MonId). null = PES. Copiada al alta (trigger fiscal_documents_moneda).';

-- -----------------------------------------------------------------------------
-- C) Flag
-- -----------------------------------------------------------------------------
create or replace function arca_moneda_flag_on(p_tenant uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select tff.enabled from tenant_feature_flags tff
       join feature_flags ff on ff.id = tff.feature_flag_id
      where tff.tenant_id = p_tenant and ff.key = 'arca_moneda_extranjera'
      limit 1),
    (select ff.default_enabled from feature_flags ff where ff.key = 'arca_moneda_extranjera'),
    false);
$$;
revoke all on function arca_moneda_flag_on(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) Moneda del comprobante (trigger)
-- -----------------------------------------------------------------------------
create or replace function trg_fiscal_documents_moneda()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sale  sales%rowtype;
  v_assoc fiscal_documents%rowtype;
begin
  if tg_op = 'UPDATE' then
    -- Congelada al alta; sólo la cambia sale_set_invoice_currency, y sólo
    -- mientras el comprobante no salió.
    if coalesce(current_setting('ninja.fis013_set_currency', true), '') <> 'on' then
      new.mon_id := old.mon_id;
      new.mon_fx := old.mon_fx;
      new.mon_cancela := old.mon_cancela;
    end if;
    return new;
  end if;

  new.mon_id := null;
  new.mon_fx := null;
  new.mon_cancela := null;

  if new.origin = 'sale' then
    if new.sale_id is null or not arca_moneda_flag_on(new.tenant_id) then
      return new;
    end if;
    select * into v_sale from sales where id = new.sale_id and tenant_id = new.tenant_id;
    if found and v_sale.invoice_currency is not null and v_sale.invoice_fx > 0 then
      new.mon_id := v_sale.invoice_currency;
      new.mon_fx := v_sale.invoice_fx;
      new.mon_cancela := coalesce(v_sale.invoice_pay_in_currency, false);
    end if;
    return new;
  end if;

  -- NC / ND: la moneda de su comprobante asociado (aunque el flag esté apagado hoy).
  if new.assoc_document_id is not null then
    select * into v_assoc from fiscal_documents
     where id = new.assoc_document_id and tenant_id = new.tenant_id;
    if found and v_assoc.mon_id is not null then
      new.mon_id := v_assoc.mon_id;
      new.mon_fx := v_assoc.mon_fx;
      new.mon_cancela := v_assoc.mon_cancela;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function trg_fiscal_documents_moneda() from public, anon, authenticated;

drop trigger if exists fiscal_documents_moneda on fiscal_documents;
create trigger fiscal_documents_moneda
  before insert or update of mon_id, mon_fx, mon_cancela
  on fiscal_documents
  for each row execute function trg_fiscal_documents_moneda();

-- -----------------------------------------------------------------------------
-- E) Guard: invoice_* sólo por la RPC
-- -----------------------------------------------------------------------------
create or replace function trg_sales_invoice_currency_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user in ('authenticated', 'anon')
     and ((tg_op = 'INSERT' and (new.invoice_currency is not null or new.invoice_fx is not null
                                 or new.invoice_pay_in_currency is not null))
          or (tg_op = 'UPDATE' and (new.invoice_currency is distinct from old.invoice_currency
                                    or new.invoice_fx is distinct from old.invoice_fx
                                    or new.invoice_pay_in_currency is distinct from old.invoice_pay_in_currency))) then
    raise exception 'use_sale_set_invoice_currency' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function trg_sales_invoice_currency_guard() from public, anon, authenticated;

-- Alta: sólo se evalúa si la venta trae algún dato de moneda (el camino de
-- siempre no paga el trigger). Cambio: sólo si el UPDATE toca esas columnas.
drop trigger if exists sales_invoice_currency_guard on sales;
create trigger sales_invoice_currency_guard
  before insert on sales
  for each row
  when (new.invoice_currency is not null or new.invoice_fx is not null or new.invoice_pay_in_currency is not null)
  execute function trg_sales_invoice_currency_guard();
drop trigger if exists sales_invoice_currency_guard_upd on sales;
create trigger sales_invoice_currency_guard_upd
  before update of invoice_currency, invoice_fx, invoice_pay_in_currency on sales
  for each row
  execute function trg_sales_invoice_currency_guard();

-- -----------------------------------------------------------------------------
-- F) RPC
-- -----------------------------------------------------------------------------
-- Pide (o saca, con p_currency null) la factura en moneda extranjera de una
-- venta. Si su factura ya está en la cola y no salió (sin CAE, sin número
-- guardado de un intento incierto, no enviándose), le cambia la moneda.
create or replace function sale_set_invoice_currency(
  p_sale_id uuid,
  p_currency text,
  p_fx numeric,
  p_pay_in_currency boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_cur    text := nullif(upper(btrim(coalesce(p_currency, ''))), '');
  v_fx     numeric := p_fx;
  v_pay    boolean := coalesce(p_pay_in_currency, false);
  v_sale   sales%rowtype;
  v_doc    fiscal_documents%rowtype;
  v_docs   integer := 0;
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
  if not arca_moneda_flag_on(v_tenant) then
    raise exception 'feature_disabled: arca_moneda_extranjera';
  end if;
  perform assert_staff_operational();
  perform assert_account_active(v_tenant);

  if v_cur = 'PES' then
    v_cur := null;
  end if;
  if v_cur is null then
    v_fx := null;
    v_pay := false;
  else
    if v_cur !~ '^[A-Z0-9]{3}$' then
      raise exception 'invalid_currency';
    end if;
    if v_fx is null or v_fx <= 0 or v_fx >= 1000000000 then
      raise exception 'invalid_fx';
    end if;
    v_fx := round(v_fx, 6);
  end if;

  select * into v_sale from sales
   where id = p_sale_id and tenant_id = v_tenant
   for update;
  if not found then
    raise exception 'sale_not_found';
  end if;
  if v_sale.status = 'voided' then
    raise exception 'sale_voided';
  end if;

  -- La factura de la venta (si ya está en la cola) tiene que poder cambiar.
  for v_doc in
    select * from fiscal_documents
     where sale_id = v_sale.id and tenant_id = v_tenant and origin = 'sale'
       and status <> 'cancelado'
     for update
  loop
    if v_doc.cae is not null or v_doc.status in ('aprobado', 'enviando')
       or (v_doc.cbte_nro is not null and v_doc.status <> 'rechazado') then
      raise exception 'fiscal_document_already_sent';
    end if;
  end loop;

  if v_sale.invoice_currency is not distinct from v_cur
     and v_sale.invoice_fx is not distinct from v_fx
     and coalesce(v_sale.invoice_pay_in_currency, false) = v_pay then
    return jsonb_build_object('ok', true, 'changed', false, 'currency', v_cur, 'fx', v_fx);
  end if;

  update sales
     set invoice_currency = v_cur,
         invoice_fx = v_fx,
         invoice_pay_in_currency = case when v_cur is null then null else v_pay end
   where id = v_sale.id;

  perform set_config('ninja.fis013_set_currency', 'on', true);
  update fiscal_documents
     set mon_id = v_cur,
         mon_fx = v_fx,
         mon_cancela = case when v_cur is null then null else v_pay end
   where sale_id = v_sale.id and tenant_id = v_tenant and origin = 'sale'
     and status <> 'cancelado' and cae is null;
  get diagnostics v_docs = row_count;
  perform set_config('ninja.fis013_set_currency', '', true);

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_tenant, auth.uid(), 'sales', v_sale.id, 'sale_invoice_currency_set',
          jsonb_build_object('currency', v_sale.invoice_currency, 'fx', v_sale.invoice_fx,
                             'pay_in_currency', v_sale.invoice_pay_in_currency),
          jsonb_build_object('currency', v_cur, 'fx', v_fx, 'pay_in_currency', v_pay, 'documents', v_docs));
  return jsonb_build_object('ok', true, 'changed', true, 'currency', v_cur, 'fx', v_fx, 'documents', v_docs);
end;
$$;
revoke all on function sale_set_invoice_currency(uuid, text, numeric, boolean) from public, anon;
grant execute on function sale_set_invoice_currency(uuid, text, numeric, boolean) to authenticated;
comment on function sale_set_invoice_currency(uuid, text, numeric, boolean) is
  'FIS-013: pide la factura de la venta en moneda extranjera (código ARCA + cotización cargada). Flag arca_moneda_extranjera. Dueño o encargado. Auditada.';

-- -----------------------------------------------------------------------------
-- G) arca_log_event · FIS-013: recreada desde
--    20270128100000_fis001_offline_cbte_date.sql (última definición) con la
--    acción 'cotizacion_arca'. Resto igual.
-- -----------------------------------------------------------------------------
create or replace function arca_log_event(p_doc uuid, p jsonb)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_doc    fiscal_documents%rowtype;
  v_action text := p ->> 'action';
  v_code   text := left(p ->> 'error_code', 64);
  v_msg    text := left(p ->> 'error_msg', 500);
begin
  -- FIS-013: + 'cotizacion_arca'.
  if v_action is null or v_action not in ('fecha_ajustada', 'cotizacion_arca') then
    raise exception 'invalid_action' using errcode = '22023';
  end if;
  select * into v_doc from fiscal_documents where id = p_doc;
  if not found then
    return false;
  end if;
  -- Un reintento del mismo comprobante con la misma fecha no duplica el evento
  -- (lock de transacción por documento + acción + motivo: dos llamadas
  -- concurrentes no pasan las dos el chequeo).
  perform pg_advisory_xact_lock(hashtext(v_doc.id::text || '|' || v_action || '|' || coalesce(v_code, '')));
  if exists (select 1 from fiscal_document_events e
              where e.document_id = v_doc.id and e.action = v_action
                and e.error_code is not distinct from v_code
                and e.error_msg is not distinct from v_msg) then
    return false;
  end if;
  insert into fiscal_document_events (tenant_id, document_id, environment, action, outcome, attempt, error_code, error_msg)
  values (v_doc.tenant_id, v_doc.id, v_doc.environment, v_action, 'ok', v_doc.attempts, v_code, v_msg);
  return true;
end;
$$;
revoke all on function arca_log_event(uuid, jsonb) from public, anon, authenticated;
grant execute on function arca_log_event(uuid, jsonb) to service_role;
comment on function arca_log_event(uuid, jsonb) is
  'FIS-001 / FIS-013: evento informativo del worker de ARCA (fecha_ajustada: la fecha del comprobante no es la de la venta; cotizacion_arca: la cotización de ARCA usada en una factura en moneda extranjera). Idempotente. Sólo service_role.';
