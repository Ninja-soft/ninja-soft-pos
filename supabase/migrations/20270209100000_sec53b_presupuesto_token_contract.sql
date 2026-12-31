-- =============================================================================
-- SEC-53b · Contracción del token en claro de presupuestos (ADR-271, sigue ADR-260)
-- =============================================================================
-- SEC-53 (20270208150000) dejó el token del link público guardado sólo como
-- hash en quote_public_links, pero conservó quotes.public_token (tokens en
-- claro anteriores) para devolver el mismo link al re-compartir. Con SEC-53
-- en producción (v0.2.13) y el backfill verificado, este paso lo saca:
--
--   1. Re-backfill defensivo (mismo insert que quote_public_links_backfill(),
--      idempotente): ningún token en claro queda sin su hash antes de borrar
--      la columna, así todo link ya enviado sigue abriendo.
--   2. _quote_link_issue(p_tenant, p_quote) sin p_legacy: siempre emite un
--      token nuevo y guarda sólo su hash (tope de 50 vigentes, igual que antes).
--   3. quote_share / quote_email_prepare sin el camino legacy. quote_share
--      audita cada link emitido (antes: "si no había token"; desde SEC-53 eso
--      ya era siempre, porque public_token quedaba en null).
--   4. _quote_snapshot sin el "- 'public_token'"; quote_delete ya no escribe
--      public_token = null: revoca los links vigentes (revoked_at, baja
--      lógica). Las lecturas públicas ya exigían quotes.deleted_at is null.
--   5. drop de quotes.public_token (con su unique y su check) y de
--      quote_public_links_backfill() y _quote_link_issue(uuid, uuid, text).
--
-- Cuerpos: quote_share / quote_email_prepare / _quote_link_issue copian
-- 20270208150000_sec53_presupuesto_token_hash; _quote_snapshot / quote_delete
-- copian 20261120100100_presupuestos. Lo cambiado va entre "-- SEC-53b >>>" /
-- "-- <<< SEC-53b" (tests/unit/sec53bMigration.test.ts compara la copia).
-- Firmas públicas, volatilidad, search_path, respuestas y grants no cambian.
--
-- Locks: el drop column toma ACCESS EXCLUSIVE sobre quotes por un instante
-- (sólo catálogo, sin reescritura). Segura con la base en uso.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Re-backfill defensivo
-- -----------------------------------------------------------------------------
insert into quote_public_links (tenant_id, quote_id, public_token_hash, created_at, created_by)
select q.tenant_id, q.id, encode(sha256(convert_to(q.public_token, 'UTF8')), 'hex'),
       coalesce(q.sent_at, q.created_at), null
  from quotes q
 where q.public_token is not null and q.deleted_at is null
on conflict (public_token_hash) do nothing;

-- -----------------------------------------------------------------------------
-- B) _quote_link_issue sin p_legacy (copia de 20270208150000)
-- -----------------------------------------------------------------------------
-- Emite un token nuevo y guarda sólo su hash. Tope de 50 links vigentes por
-- presupuesto: el 51.º revoca el más viejo.
create or replace function _quote_link_issue(p_tenant uuid, p_quote uuid)
returns text
language plpgsql
volatile
set search_path = public, pg_temp
as $$
declare
  v_token text;
begin
  -- SEC-53b >>>
  -- Sin el camino del token viejo en claro (p_legacy): siempre uno nuevo.
  -- <<< SEC-53b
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
revoke all on function _quote_link_issue(uuid, uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- C) quote_share (copia de 20270208150000)
-- -----------------------------------------------------------------------------
-- Link público: genera un token nuevo cada vez y marca enviado un borrador.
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
  -- SEC-53b >>>
  -- Sin token viejo en claro: siempre un link nuevo (sólo el hash queda guardado).
  v_token := _quote_link_issue(v_tenant, p_id);
  -- <<< SEC-53b
  update quotes
     set status = case when status = 'draft' then 'sent' else status end,
         sent_at = coalesce(sent_at, now()),
         updated_by = auth.uid()
   where id = p_id;
  -- SEC-53b >>>
  -- Antes: sólo si no había public_token o era borrador. Cada share emite un
  -- link nuevo, así que siempre se audita.
  perform _quote_audit(v_tenant, p_id, 'quote_shared',
    jsonb_build_object('status', v_q.status), jsonb_build_object('status', case when v_q.status = 'draft' then 'sent' else v_q.status end));
  -- <<< SEC-53b
  return jsonb_build_object('id', p_id, 'token', v_token);
end;
$$;
revoke all on function quote_share(uuid) from public, anon;
grant execute on function quote_share(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- D) quote_email_prepare (copia de 20270208150000)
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

  -- SEC-53b >>>
  -- Sin token viejo en claro: siempre un link nuevo (sólo el hash queda guardado).
  v_token := _quote_link_issue(v_tenant, p_id);
  -- <<< SEC-53b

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
-- E) _quote_snapshot (copia de 20261120100100_presupuestos)
-- -----------------------------------------------------------------------------
-- Foto completa (cabecera + renglones vigentes) para revisiones y auditoría.
create or replace function _quote_snapshot(p_quote uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    -- SEC-53b >>>
    -- Antes: to_jsonb(q) - 'public_token'. La columna ya no existe.
    'quote', to_jsonb(q),
    -- <<< SEC-53b
    'items', coalesce((select jsonb_agg(to_jsonb(i) order by i.sort)
                         from quote_items i where i.quote_id = q.id and i.deleted_at is null), '[]'::jsonb))
    from quotes q where q.id = p_quote
$$;
revoke all on function _quote_snapshot(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- F) quote_delete (copia de 20261120100100_presupuestos)
-- -----------------------------------------------------------------------------
-- Baja lógica. Un presupuesto convertido no se borra (está atado a la venta).
-- El cajero sólo da de baja los que creó él.
create or replace function quote_delete(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := _quote_guard();
  v_q      quotes%rowtype;
begin
  select * into v_q from quotes where id = p_id and tenant_id = v_tenant and deleted_at is null for update;
  if not found then
    raise exception 'quote_not_found';
  end if;
  if v_q.status = 'converted' then
    raise exception 'quote_locked';
  end if;
  if not is_tenant_manager() and v_q.created_by is distinct from auth.uid() then
    raise exception 'forbidden_role' using errcode = '42501';
  end if;
  -- SEC-53b >>>
  -- Antes: public_token = null cortaba el link. Ahora se revocan sus links
  -- vigentes (baja lógica en quote_public_links).
  update quotes set deleted_at = now(), updated_by = auth.uid() where id = p_id;
  update quote_public_links set revoked_at = now()
   where quote_id = p_id and tenant_id = v_tenant and revoked_at is null;
  -- <<< SEC-53b
  perform _quote_audit(v_tenant, p_id, 'quote_deleted', jsonb_build_object('status', v_q.status), null);
  return jsonb_build_object('id', p_id, 'deleted', true);
end;
$$;
revoke all on function quote_delete(uuid) from public, anon;
grant execute on function quote_delete(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- G) Drops: firma vieja del helper, backfill y la columna en claro
-- -----------------------------------------------------------------------------
drop function if exists _quote_link_issue(uuid, uuid, text);
drop function if exists quote_public_links_backfill();
alter table quotes drop column if exists public_token;
