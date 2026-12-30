-- =============================================================================
-- SEC-53 · Token del link público de presupuestos guardado como hash (ADR-260)
-- =============================================================================
-- quotes.public_token guardaba el token del link público en claro: quien lee
-- la tabla (el equipo del negocio por el Data API, un backup, un volcado)
-- podía abrir y responder el presupuesto como el cliente. Como sale_orders
-- (public_token_hash) y los tokens de la API pública, ahora la base guarda
-- sólo sha256(token) y el token en claro existe sólo en la respuesta de la RPC
-- que lo genera.
--
--   * Tabla quote_public_links (tenant_id, quote_id, public_token_hash,
--     revoked_at): un presupuesto puede tener varios links vigentes. Cada
--     quote_share / quote_email_prepare sin token viejo emite uno nuevo y los
--     anteriores siguen andando (el link que ya se mandó por email o WhatsApp
--     no se rompe al copiar el link otra vez). Tope: 50 vigentes por
--     presupuesto; el 51.º revoca el más viejo. Sin grants para anon ni
--     authenticated (sólo las RPC SECURITY DEFINER): el hash no se expone por
--     el Data API (quotes tiene SELECT de tabla entera para authenticated).
--   * Backfill: cada quotes.public_token existente entra con su hash, así los
--     links ya enviados siguen abriendo.
--   * Expand/contract: quotes.public_token NO se borra ni se vacía acá. Un
--     presupuesto con token viejo en claro sigue devolviendo ese mismo token
--     en quote_share / quote_email_prepare (mismo link que ya tiene el
--     cliente). Los nuevos nunca escriben public_token. El paso de
--     contracción (vaciar y borrar la columna) queda para una migración
--     posterior (ADR-260, seguimiento).
--   * quote_public_get / quote_public_respond buscan sólo por el hash.
--
-- Cuerpos: quote_share (20261120100100_presupuestos), quote_email_prepare
-- (20261121100000_presupuestos_v2), quote_public_get y quote_public_respond
-- (20270208130000_sec54_presupuesto_publico_estado): copias de la última
-- definición con lo cambiado entre "-- SEC-53 >>>" / "-- <<< SEC-53"
-- (tests/unit/sec53Migration.test.ts compara la copia). Firma, volatilidad,
-- search_path, respuesta y grants no cambian (se re-declaran).
--
-- Locks: crea una tabla nueva, lee quotes para el backfill (sin bloquear
-- escrituras) y reemplaza 5 funciones. Segura con la base en uso. Un
-- quote_share con la función vieja que confirme mientras corre la migración
-- podría dejar un token en claro sin hash: el paso de producción re-ejecuta
-- quote_public_links_backfill() (idempotente) apenas aplicada, y el próximo
-- quote_share de ese presupuesto también lo repara.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) quote_public_links
-- -----------------------------------------------------------------------------
create table if not exists quote_public_links (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id) on delete cascade,
  quote_id          uuid not null references quotes(id) on delete cascade,
  public_token_hash text not null check (public_token_hash ~ '^[0-9a-f]{64}$'),
  created_at        timestamptz not null default now(),
  created_by        uuid default auth.uid() references public.users(id) on delete set null,
  revoked_at        timestamptz
);
create unique index if not exists quote_public_links_token_key on quote_public_links (public_token_hash);
create index if not exists quote_public_links_quote_idx on quote_public_links (quote_id, created_at);
create index if not exists quote_public_links_tenant_idx on quote_public_links (tenant_id);
create index if not exists quote_public_links_created_by_idx on quote_public_links (created_by) where created_by is not null;

alter table quote_public_links enable row level security;
-- Sin policies ni grants: sólo las RPC SECURITY DEFINER de presupuestos la usan.
revoke all on table public.quote_public_links from public, anon, authenticated;
grant all on table public.quote_public_links to service_role;

comment on table quote_public_links is
  'SEC-53 (ADR-260): links públicos de presupuestos. Guarda sólo sha256(token) en hex; el token en claro existe sólo en la respuesta de quote_share / quote_email_prepare. revoked_at = baja lógica (tope de 50 vigentes por presupuesto). Sin acceso por el Data API.';
comment on column quotes.public_token is
  'Obsoleta (SEC-53, ADR-260): token en claro de los links anteriores a SEC-53, sólo para devolver el mismo link al re-compartir. Los nuevos no la escriben; se vacía y borra en el paso de contracción.';

-- -----------------------------------------------------------------------------
-- B) Backfill de los tokens en claro existentes
-- -----------------------------------------------------------------------------
-- Idempotente: re-ejecutable (service_role) si hiciera falta.
create or replace function quote_public_links_backfill()
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_n integer;
begin
  insert into quote_public_links (tenant_id, quote_id, public_token_hash, created_at, created_by)
  select q.tenant_id, q.id, encode(sha256(convert_to(q.public_token, 'UTF8')), 'hex'),
         coalesce(q.sent_at, q.created_at), null
    from quotes q
   where q.public_token is not null and q.deleted_at is null
  on conflict (public_token_hash) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke all on function quote_public_links_backfill() from public, anon, authenticated;
grant execute on function quote_public_links_backfill() to service_role;

select quote_public_links_backfill();

-- -----------------------------------------------------------------------------
-- C) _quote_link_issue: devuelve el token del link a compartir
-- -----------------------------------------------------------------------------
-- p_legacy = quotes.public_token (token en claro anterior a SEC-53): si sigue
-- vigente se devuelve el mismo (asegura su hash). Si no, emite un token nuevo
-- y guarda sólo su hash. Tope de 50 links vigentes por presupuesto.
create or replace function _quote_link_issue(p_tenant uuid, p_quote uuid, p_legacy text)
returns text
language plpgsql
volatile
set search_path = public, pg_temp
as $$
declare
  v_token text;
  v_hash  text;
begin
  if p_legacy is not null then
    v_hash := encode(sha256(convert_to(p_legacy, 'UTF8')), 'hex');
    insert into quote_public_links (tenant_id, quote_id, public_token_hash, created_by)
    values (p_tenant, p_quote, v_hash, auth.uid())
    on conflict (public_token_hash) do nothing;
    if exists (select 1 from quote_public_links l
                where l.public_token_hash = v_hash and l.quote_id = p_quote and l.revoked_at is null) then
      return p_legacy;
    end if;
  end if;

  v_token := _quote_token();
  insert into quote_public_links (tenant_id, quote_id, public_token_hash, created_by)
  values (p_tenant, p_quote, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), auth.uid());

  update quote_public_links l
     set revoked_at = now()
   where l.quote_id = p_quote and l.revoked_at is null
     and l.id not in (select k.id from quote_public_links k
                       where k.quote_id = p_quote and k.revoked_at is null
                       order by k.created_at desc, k.id desc
                       limit 50);
  return v_token;
end;
$$;
revoke all on function _quote_link_issue(uuid, uuid, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- D) quote_share (copia de 20261120100100_presupuestos)
-- -----------------------------------------------------------------------------
-- Link público: genera el token (cada vez, salvo un token viejo en claro) y
-- marca enviado un borrador.
create or replace function quote_share(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := _quote_guard();
  v_q      quotes%rowtype;
  v_token  text;
begin
  select * into v_q from quotes where id = p_id and tenant_id = v_tenant and deleted_at is null for update;
  if not found then
    raise exception 'quote_not_found';
  end if;
  if v_q.status in ('converted', 'rejected') then
    raise exception 'quote_status_invalid';
  end if;
  -- SEC-53 >>>
  -- Antes: v_token := coalesce(v_q.public_token, _quote_token()) y se guardaba
  -- en quotes.public_token. Ahora la base guarda sólo el hash
  -- (quote_public_links) y el token en claro vive sólo en esta respuesta.
  v_token := _quote_link_issue(v_tenant, p_id, v_q.public_token);
  -- <<< SEC-53
  update quotes
  -- SEC-53 >>>
  -- Ya no escribe public_token = v_token.
     set status = case when status = 'draft' then 'sent' else status end,
  -- <<< SEC-53
         sent_at = coalesce(sent_at, now()),
         updated_by = auth.uid()
   where id = p_id;
  if v_q.public_token is null or v_q.status = 'draft' then
    perform _quote_audit(v_tenant, p_id, 'quote_shared',
      jsonb_build_object('status', v_q.status), jsonb_build_object('status', case when v_q.status = 'draft' then 'sent' else v_q.status end));
  end if;
  return jsonb_build_object('id', p_id, 'token', v_token);
end;
$$;
revoke all on function quote_share(uuid) from public, anon;
grant execute on function quote_share(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- E) quote_email_prepare (copia de 20261121100000_presupuestos_v2)
-- -----------------------------------------------------------------------------
create or replace function quote_email_prepare(p_id uuid, p_to text[], p_subject text, p_message text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant  uuid := _quote_guard();
  v_q       quotes%rowtype;
  v_to      text[];
  v_subject text := left(btrim(regexp_replace(coalesce(p_subject, ''), '\s+', ' ', 'g')), 200);
  v_message text := nullif(btrim(coalesce(p_message, '')), '');
  v_batch   uuid := gen_random_uuid();
  v_token   text;
  v_used    int;
  v_name    text := _quote_user_name(auth.uid());
begin
  select * into v_q from quotes where id = p_id and tenant_id = v_tenant and deleted_at is null for update;
  if not found then
    raise exception 'quote_not_found';
  end if;
  if v_q.status in ('converted', 'rejected') then
    raise exception 'quote_status_invalid';
  end if;
  v_to := _quote_emails(to_jsonb(coalesce(p_to, '{}'::text[])));
  if cardinality(v_to) = 0 or cardinality(v_to) <> cardinality(coalesce(p_to, '{}'::text[])) then
    raise exception 'quote_email_invalid';
  end if;
  if v_subject = '' then
    raise exception 'quote_email_subject_required';
  end if;
  if v_message is not null and char_length(v_message) > 4000 then
    raise exception 'quote_email_invalid';
  end if;
  select count(*) into v_used from quote_emails
   where tenant_id = v_tenant and created_at > now() - interval '24 hours';
  if v_used + cardinality(v_to) > _quote_email_daily_cap() then
    raise exception 'quote_email_limit';
  end if;

  -- SEC-53 >>>
  -- Antes: v_token := coalesce(v_q.public_token, _quote_token()) y, si no
  -- había, update quotes set public_token = v_token. Ahora: link nuevo con sólo
  -- el hash guardado (o el token viejo en claro, si el presupuesto ya tenía).
  v_token := _quote_link_issue(v_tenant, p_id, v_q.public_token);
  -- <<< SEC-53

  insert into quote_emails (tenant_id, quote_id, batch_id, quote_version, recipient, subject, message, sent_by, sent_by_name)
  select v_tenant, p_id, v_batch, v_q.version, r, v_subject, v_message, auth.uid(), v_name
    from unnest(v_to) as r;

  return jsonb_build_object(
    'batch_id', v_batch,
    'token', v_token,
    'recipients', to_jsonb(v_to),
    'sent_by_name', v_name,
    'quote', jsonb_build_object(
      'id', v_q.id, 'tenant_id', v_tenant, 'pto_vta', v_q.pto_vta, 'number', v_q.number,
      'version', v_q.version, 'total', v_q.total, 'valid_until', v_q.valid_until,
      'customer_name', v_q.customer_name, 'created_by_name', v_q.created_by_name));
end;
$$;
revoke all on function quote_email_prepare(uuid, text[], text, text) from public, anon;
grant execute on function quote_email_prepare(uuid, text[], text, text) to authenticated;

-- -----------------------------------------------------------------------------
-- F) quote_public_get (copia de 20270208130000_sec54_presupuesto_publico_estado)
-- -----------------------------------------------------------------------------
create or replace function quote_public_get(p_token text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_q  quotes%rowtype;
  v_b  record;
  v_t  record;
  v_s  record;
begin
  -- SEC-34: 60/min por IP (sin cabecera de IP no limita).
  if not _public_rate_hit('quote_get:ip', _public_request_ip(), 60, interval '1 minute') then
    raise exception 'rate_limited';
  end if;
  if p_token is null or char_length(p_token) < 32 or char_length(p_token) > 80 then
    return null;
  end if;
  -- SEC-53 >>>
  -- Antes: select * into v_q from quotes where public_token = p_token and deleted_at is null;
  -- Ahora por el hash del token (quote_public_links), nunca por el token en claro.
  select q.* into v_q
    from quote_public_links l
    join quotes q on q.id = l.quote_id
   where l.public_token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
     and l.revoked_at is null and q.deleted_at is null;
  -- <<< SEC-53
  if not found then
    return null;
  end if;
  -- SEC-54 >>>
  -- Negocio activo o en prueba, feature presupuestos y link de lectura vigente:
  -- vencimiento + 30 días, o 180 días sin cambios si no vence. Si no, null.
  if not (exists (select 1 from tenants t
                    where t.id = v_q.tenant_id and t.deleted_at is null and t.status in ('trial', 'active'))
          and tenant_has_feature_for(v_q.tenant_id, 'presupuestos')
          and (case when v_q.valid_until is not null then v_q.valid_until + 30 >= _quote_today()
                    else v_q.updated_at >= now() - interval '180 days' end)) then
    return null;
  end if;
  -- <<< SEC-54
  select b.legal_name, b.logo_url, b.accent, b.cuit, b.address, b.phone, b.iva_condition,
         b.trade_name, b.invoice_style ->> 'trade_name' as style_trade_name
    into v_b from tenant_branding b where b.tenant_id = v_q.tenant_id;
  select t.name into v_t from tenants t where t.id = v_q.tenant_id;
  select s.contact_email, s.contact_phone into v_s from quote_settings s where s.tenant_id = v_q.tenant_id;
  return jsonb_build_object(
    'pto_vta', v_q.pto_vta,
    'number', v_q.number,
    'version', v_q.version,
    'status', quote_effective_status(v_q.status, v_q.valid_until),
    'issue_date', v_q.issue_date,
    'valid_until', v_q.valid_until,
    'no_expiry', v_q.valid_until is null,
    'issued_by_name', v_q.created_by_name,
    'customer_name', v_q.customer_name,
    'customer_doc', v_q.customer_doc,
    'customer_address', v_q.customer_address,
    'customer_iva', v_q.customer_iva,
    'terms', v_q.terms,
    'notes', v_q.notes,
    'service_from', v_q.service_from,
    'service_to', v_q.service_to,
    'subtotal', v_q.subtotal,
    'discount_total', v_q.discount_total,
    'total', v_q.total,
    'show_signature', v_q.show_signature,
    'accepted_at', v_q.accepted_at,
    'accepted_by_name', v_q.accepted_by_name,
    'rejected_at', v_q.rejected_at,
    'issuer', jsonb_build_object(
      'name', coalesce(nullif(btrim(v_b.legal_name), ''), v_t.name),
      -- ADR-124: override del comprobante > fantasía de la marca > nombre de la cuenta.
      'trade_name', coalesce(nullif(btrim(v_b.style_trade_name), ''), nullif(btrim(v_b.trade_name), ''), v_t.name),
      'logo_url', v_b.logo_url,
      'accent', v_b.accent,
      'cuit', v_b.cuit,
      'address', v_b.address,
      'phone', coalesce(nullif(btrim(v_s.contact_phone), ''), v_b.phone),
      'email', nullif(btrim(v_s.contact_email), ''),
      'iva_condition', v_b.iva_condition),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'name', i.name, 'sku', i.sku, 'quantity', i.quantity, 'unit_price', i.unit_price,
               'discount', i.discount, 'subtotal', i.subtotal, 'is_service', i.is_service,
               'unit_label', i.unit_label, 'service_type_name', i.service_type_name,
               'variant_label', i.variant_label, 'line_detail', i.line_detail, 'line_note', i.line_note,
               'line_clarifications', i.line_clarifications) order by i.sort)
        from quote_items i where i.quote_id = v_q.id and i.deleted_at is null), '[]'::jsonb)
  );
end;
$$;
revoke all on function quote_public_get(text) from public;
grant execute on function quote_public_get(text) to anon, authenticated;

-- -----------------------------------------------------------------------------
-- G) quote_public_respond (copia de 20270208130000_sec54_presupuesto_publico_estado)
-- -----------------------------------------------------------------------------
create or replace function quote_public_respond(p_token text, p_accept boolean, p_name text default null, p_comment text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_q    quotes%rowtype;
  v_name text := left(nullif(btrim(coalesce(p_name, '')), ''), 160);
  v_err  text;
begin
  -- SEC-34: 20/min por IP y 5/min por token (sin cabecera de IP, sólo token).
  if not _public_rate_hit('quote_respond:ip', _public_request_ip(), 20, interval '1 minute') then
    raise exception 'rate_limited';
  end if;
  if p_token is not null and char_length(p_token) between 32 and 80
     and not _public_rate_hit('quote_respond:token', p_token, 5, interval '1 minute') then
    raise exception 'rate_limited';
  end if;

  if p_token is null or char_length(p_token) < 32 or char_length(p_token) > 80 or p_accept is null then
    v_err := 'quote_not_found';
  else
    -- SEC-53 >>>
    -- Antes: select * into v_q from quotes where public_token = p_token and deleted_at is null for update;
    -- Ahora por el hash del token (quote_public_links), nunca por el token en claro.
    select q.* into v_q
      from quote_public_links l
      join quotes q on q.id = l.quote_id
     where l.public_token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
       and l.revoked_at is null and q.deleted_at is null
       for update of q;
    -- <<< SEC-53
    if not found then
      v_err := 'quote_not_found';
    -- SEC-54 >>>
    -- Mismo criterio que quote_public_get: negocio, feature y link vigente.
    elsif not (exists (select 1 from tenants t
                    where t.id = v_q.tenant_id and t.deleted_at is null and t.status in ('trial', 'active'))
               and tenant_has_feature_for(v_q.tenant_id, 'presupuestos')
               and (case when v_q.valid_until is not null then v_q.valid_until + 30 >= _quote_today()
                         else v_q.updated_at >= now() - interval '180 days' end)) then
      v_err := 'quote_not_found';
    -- <<< SEC-54
    elsif v_q.status not in ('draft', 'sent') then
      v_err := 'quote_already_answered';
    -- SEC-55 >>>
    -- Sólo un presupuesto enviado se responde: un borrador (nunca enviado o en
    -- edición después de enviarlo) todavía no es la oferta del negocio.
    elsif v_q.status <> 'sent' then
      v_err := 'quote_not_found';
    -- <<< SEC-55
    elsif quote_effective_status(v_q.status, v_q.valid_until) = 'expired' then
      v_err := 'quote_expired';
    elsif p_accept and v_name is null then
      v_err := 'quote_name_required';
    end if;
  end if;
  if v_err is not null then
    perform set_config('response.status', '400', true);
    return jsonb_build_object('code', 'P0001', 'message', v_err, 'details', null, 'hint', null);
  end if;

  if p_accept then
    update quotes
       set status = 'accepted', accepted_at = now(), accepted_via = 'link', accepted_by_name = v_name
     where id = v_q.id;
  else
    update quotes
       set status = 'rejected', rejected_at = now(),
           rejection_reason = left(concat_ws(': ', v_name, nullif(btrim(coalesce(p_comment, '')), '')), 500)
     where id = v_q.id;
  end if;
  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, before_data, after_data)
  values (v_q.tenant_id, null, 'quote', v_q.id,
          case when p_accept then 'quote_accepted_by_link' else 'quote_rejected_by_link' end,
          jsonb_build_object('status', v_q.status),
          jsonb_build_object('status', case when p_accept then 'accepted' else 'rejected' end,
                             'name', v_name, 'comment', left(p_comment, 500)));
  return jsonb_build_object('status', case when p_accept then 'accepted' else 'rejected' end);
end;
$$;
revoke all on function quote_public_respond(text, boolean, text, text) from public;
grant execute on function quote_public_respond(text, boolean, text, text) to anon, authenticated;
