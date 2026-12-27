-- =============================================================================
-- SEC-34 · Rate limit en las RPC públicas que no lo tenían (ADR-205)
-- =============================================================================
-- RPC anónimas (anon-allowlist.json) que ya tenían límite: public_catalog_order_create
-- (catalog_order_attempts) y api_token_issue / api_v1_* (api_rate_windows).
-- Esta migración cubre:
--
--   * quote_public_respond: 20/min por IP y 5/min por token.
--   * quote_public_get: 60/min por IP.
--   * public_catalog_order_status: 60/min por token y 300/min por IP. La
--     página de seguimiento la llama desde un Server Component: la IP que ve
--     PostgREST es la de Vercel (compartida por todos los compradores), así
--     que el freno fino va por token y el de IP sólo corta inundaciones.
--
-- NO se limitan en SQL public_catalog ni public_product_sheet: son lecturas de
-- tráfico alto de las tiendas públicas y cada llamada sumaría un upsert (WAL,
-- incidente de Disk IO del 2026-12-26). Su freno queda en el borde (ADR-205).
--
-- Diseño (ventana fija, 1 fila por bucket + clave + ventana):
--   * public_rate_windows(bucket, rate_key = sha256 de la IP o del token,
--     window_start, hits). RLS activa sin policies ni grants. fillfactor 50
--     para que el `hits = hits + 1` sea HOT (hits no está indexado).
--   * _public_rate_hit(bucket, key, limit, window): true si la llamada entra.
--     Ya pasada la cuota NO escribe (sólo lee), así una inundación no genera
--     WAL. Clave null/vacía → true (sin cabecera de IP se limita sólo por
--     token). SECURITY DEFINER, search_path fijo, sin EXECUTE para anon ni
--     authenticated: lo ejecutan las RPC públicas (SECURITY DEFINER, dueño
--     postgres).
--   * _public_request_ip(): primer valor de x-forwarded-for de
--     request.headers (PostgREST). Sin EXECUTE para anon ni authenticated.
--   * public_rate_windows_sweep(): borra ventanas de más de 20 minutos en lotes
--     (pg_cron `public-rate-windows-sweep`, cada 10 minutos, idempotente).
--
-- El error es `raise exception 'rate_limited'`, igual que public_catalog_order_create.
-- quote_public_respond devuelve sus errores de negocio (quote_not_found,
-- quote_already_answered, quote_expired, quote_name_required) con el mismo
-- cuerpo y HTTP 400 vía response.status en vez de raise: un raise revierte la
-- request entera, contador incluido, y los intentos fallidos no sumarían.
-- quote_public_get y public_catalog_order_status pasan de STABLE a VOLATILE
-- (escriben la ventana); el resto del cuerpo, la firma y los grants no
-- cambian (copias de 20261121200000_nombre_fantasia, 20261120100100_presupuestos
-- y 20261125100100_catalogo_pedidos).
--
-- Locks: crea una tabla nueva y reemplaza 3 funciones (lock breve sobre su
-- fila de pg_proc); no toca tablas en uso. Segura con la base en uso.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Tabla de ventanas
-- -----------------------------------------------------------------------------
create table if not exists public.public_rate_windows (
  bucket       text        not null,
  rate_key     text        not null,
  window_start timestamptz not null,
  hits         integer     not null default 0,
  primary key (bucket, rate_key, window_start)
) with (fillfactor = 50);

comment on table public.public_rate_windows is
  'SEC-34 (ADR-205): contadores de rate limit de las RPC públicas (1 fila por bucket, clave hasheada y ventana). Sin acceso por REST; la purga public_rate_windows_sweep (pg_cron).';

alter table public.public_rate_windows enable row level security;
revoke all on table public.public_rate_windows from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- B) Helpers
-- -----------------------------------------------------------------------------
create or replace function public._public_rate_hit(
  p_bucket text,
  p_key    text,
  p_limit  integer,
  p_window interval
)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_secs  double precision;
  v_start timestamptz;
  v_key   text;
  v_hits  integer;
begin
  if p_key is null or btrim(p_key) = '' then
    return true;
  end if;
  if p_bucket is null or btrim(p_bucket) = ''
     or p_limit is null or p_limit < 1
     or p_window is null or p_window < interval '1 second' or p_window > interval '10 minutes' then
    raise exception 'public_rate_invalid_args' using errcode = '22023';
  end if;

  v_secs := extract(epoch from p_window);
  v_start := to_timestamp(floor(extract(epoch from now()) / v_secs) * v_secs);
  v_key := encode(sha256(convert_to(p_key, 'UTF8')), 'hex');

  -- Ya pasado el tope: rechazar sin escribir.
  select w.hits into v_hits
    from public_rate_windows w
   where w.bucket = p_bucket and w.rate_key = v_key and w.window_start = v_start;
  if v_hits is not null and v_hits >= p_limit then
    return false;
  end if;

  insert into public_rate_windows as w (bucket, rate_key, window_start, hits)
  values (p_bucket, v_key, v_start, 1)
  on conflict (bucket, rate_key, window_start) do update set hits = w.hits + 1
  returning w.hits into v_hits;

  return v_hits <= p_limit;
end;
$$;

comment on function public._public_rate_hit(text, text, integer, interval) is
  'SEC-34 (ADR-205): suma una llamada a la ventana fija (bucket, sha256(key)) y devuelve true si entra en p_limit. Key null → true. Sin EXECUTE para anon/authenticated.';

revoke all on function public._public_rate_hit(text, text, integer, interval) from public, anon, authenticated;

create or replace function public._public_request_ip()
returns text
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_hdr jsonb;
begin
  begin
    v_hdr := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    return null;
  end;
  return nullif(btrim(split_part(coalesce(v_hdr ->> 'x-forwarded-for', ''), ',', 1)), '');
end;
$$;

comment on function public._public_request_ip() is
  'SEC-34 (ADR-205): primer valor de x-forwarded-for de la request de PostgREST (null sin cabecera).';

revoke all on function public._public_request_ip() from public, anon, authenticated;

create or replace function public.public_rate_windows_sweep(
  p_batch       integer default 5000,
  p_max_batches integer default 20
)
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch int := least(greatest(coalesce(p_batch, 5000), 100), 20000);
  v_max   int := least(greatest(coalesce(p_max_batches, 20), 1), 100);
  v_n     int;
  v_total int := 0;
  v_i     int := 0;
begin
  loop
    delete from public_rate_windows w
     where w.ctid = any (array(
       select x.ctid from public_rate_windows x
        where x.window_start < now() - interval '20 minutes'
        limit v_batch));
    get diagnostics v_n = row_count;
    v_total := v_total + v_n;
    v_i := v_i + 1;
    exit when v_n < v_batch or v_i >= v_max;
  end loop;
  return v_total;
end;
$$;

comment on function public.public_rate_windows_sweep(integer, integer) is
  'SEC-34 (ADR-205): purga ventanas de public_rate_windows de más de 20 minutos, en lotes. pg_cron cada 10 minutos.';

revoke all on function public.public_rate_windows_sweep(integer, integer) from public, anon, authenticated;
grant execute on function public.public_rate_windows_sweep(integer, integer) to service_role;

do $cron$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'public-rate-windows-sweep') then
      perform cron.unschedule('public-rate-windows-sweep');
    end if;
    perform cron.schedule('public-rate-windows-sweep', '*/10 * * * *', 'select public.public_rate_windows_sweep();');
  else
    raise notice 'pg_cron no disponible; se omite el job public-rate-windows-sweep.';
  end if;
end;
$cron$;

-- -----------------------------------------------------------------------------
-- C) quote_public_get: 60/min por IP (copia de 20261121200000_nombre_fantasia)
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
  select * into v_q from quotes where public_token = p_token and deleted_at is null;
  if not found then
    return null;
  end if;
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
-- D) quote_public_respond: 20/min por IP y 5/min por token (copia de 20261120100100_presupuestos)
-- -----------------------------------------------------------------------------
-- Los errores de negocio (token inválido, ya respondido, vencido, sin nombre)
-- ya no se lanzan con raise: un raise revierte toda la request de PostgREST,
-- también el contador, y los intentos fallidos nunca sumarían. Se devuelve el
-- MISMO cuerpo que PostgREST arma para un raise (code P0001, message = código)
-- con HTTP 400 vía response.status, así que el cliente (supabase-js) ve el
-- mismo `error.message` que antes y la ventana queda escrita.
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
    select * into v_q from quotes where public_token = p_token and deleted_at is null for update;
    if not found then
      v_err := 'quote_not_found';
    elsif v_q.status not in ('draft', 'sent') then
      v_err := 'quote_already_answered';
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

-- -----------------------------------------------------------------------------
-- E) public_catalog_order_status: 60/min por token y 300/min por IP (copia de 20261125100100_catalogo_pedidos)
-- -----------------------------------------------------------------------------
create or replace function public_catalog_order_status(p_token text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_o sale_orders;
  v_d record;
begin
  -- SEC-34: 300/min por IP (la página de seguimiento llama desde el servidor:
  -- la IP es la de Vercel) y 60/min por token.
  if not _public_rate_hit('order_status:ip', _public_request_ip(), 300, interval '1 minute') then
    raise exception 'rate_limited';
  end if;
  if coalesce(p_token, '') !~ '^[A-Za-z0-9_-]{32,128}$' then
    return null;
  end if;
  if not _public_rate_hit('order_status:token', p_token, 60, interval '1 minute') then
    raise exception 'rate_limited';
  end if;
  select * into v_o from sale_orders o
   where o.public_token_hash = encode(digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex')
     and o.source = 'catalogo_publico' and o.deleted_at is null;
  if v_o.id is null then
    return null;
  end if;
  select d.status, d.tracking, d.ready_at, d.delivered_at, d.sent_at, d.arrived_at into v_d
    from dispatches d
   where d.sale_order_id = v_o.id and d.deleted_at is null
   order by (d.status <> 'cancelado') desc, d.created_at desc
   limit 1;

  return jsonb_build_object(
    'number', v_o.number,
    'status', v_o.status,
    'delivery_type', v_o.delivery_type,
    'created_at', v_o.created_at,
    'paid_at', v_o.paid_at,
    'total', v_o.total,
    'item_count', v_o.item_count,
    'customer_name', v_o.customer_name,
    'ship_address', v_o.ship_address,
    'payment_preference', v_o.payment_preference,
    'reserved_until', v_o.reserved_until,
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'name', l ->> 'name', 'variant', l ->> 'variantLabel',
               'qty', (l ->> 'quantity')::numeric, 'unit_price', (l ->> 'unitPrice')::numeric,
               'unit', coalesce(l ->> 'unit', 'un')) order by o)
        from jsonb_array_elements(case when jsonb_typeof(v_o.cart -> 'lines') = 'array' then v_o.cart -> 'lines' else '[]'::jsonb end)
             with ordinality as a(l, o)
    ), '[]'::jsonb),
    'dispatch', case when v_d.status is not null then jsonb_build_object(
      'status', v_d.status, 'tracking', v_d.tracking, 'ready_at', v_d.ready_at,
      'sent_at', v_d.sent_at, 'arrived_at', v_d.arrived_at, 'delivered_at', v_d.delivered_at) end,
    'pickup_store', (
      select jsonb_build_object('name', coalesce(nullif(btrim(s.short_name), ''), s.name), 'address', s.address, 'phone', s.phone)
        from stores s where s.id = v_o.fulfillment_store_id),
    'business', (
      select jsonb_build_object('name', t.name, 'slug', t.slug, 'logo_url', b.logo_url, 'accent', b.accent,
                                'legal_name', b.legal_name, 'trade_name', nullif(btrim(b.trade_name), ''),
                                'phone', b.phone)
        from tenants t left join tenant_branding b on b.tenant_id = t.id
       where t.id = v_o.tenant_id)
  );
end;
$$;
revoke all on function public_catalog_order_status(text) from public;
grant execute on function public_catalog_order_status(text) to anon, authenticated;
