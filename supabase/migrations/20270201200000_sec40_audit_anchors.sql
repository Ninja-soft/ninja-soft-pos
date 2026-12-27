-- =============================================================================
-- SEC-40 · Ancla diaria de la cadena de auditoría fuera de la base (ADR-207)
-- =============================================================================
-- ADR-083 §6 encadena audit_logs por negocio y guarda la cabeza en
-- audit_chain_heads, pero quien tenga acceso de superusuario a la base puede
-- reescribir la cadena entera y la cabeza a la vez sin que audit_chain_verify
-- lo note. El ancla copia una vez por día las cabezas FUERA de la base:
--
--   * Edge audit_anchor (cron diario 03:00 ART): lee audit_chain_heads, arma
--     { v, anchor_date, heads: [{ tenant, seq, hash }] } en JSON canónico,
--     calcula sha256 y lo manda (1) por email a operaciones y (2) al bucket
--     privado audit-anchors como AAAA/MM/DD.json sin sobrescribir. Deja la
--     fila en audit_anchors y un audit_logs (actor system).
--   * audit_chain_verify_anchor(fecha): lo sellado hasta esa fecha no puede
--     cambiar. Cada cabeza del ancla tiene que seguir en la cadena (fila de
--     audit_logs o lápida de la retención) con el mismo hash, y la cabeza
--     actual no puede estar por detrás. Además recalcula el digest de la fila
--     (detecta que se editó la fila del ancla); el digest devuelto se compara
--     con el del email o el del objeto, que son la copia que no controla la base.
--
-- Carga: una fila por día (y un objeto chico). La verificación hace un index
-- lookup por negocio (audit_logs_chain_idx / PK de lápidas): nada pesado.
-- Aditiva: no toca tablas existentes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Tabla de anclas: sin policies (sólo service_role y las SECURITY DEFINER).
-- -----------------------------------------------------------------------------
create table if not exists public.audit_anchors (
  id           uuid primary key default gen_random_uuid(),
  created_at   timestamptz not null default now(),
  anchor_date  date not null unique,
  digest       text not null check (digest ~ '^[0-9a-f]{64}$'),
  heads        jsonb not null default '[]'::jsonb check (jsonb_typeof(heads) = 'array'),
  destinations jsonb not null default '{}'::jsonb check (jsonb_typeof(destinations) = 'object')
);
comment on table public.audit_anchors is
  'Ancla diaria de las cabezas de audit_chain_heads (digest sha256 del JSON canónico) y resultado de cada destino externo. SEC-40 · ADR-207.';
comment on column public.audit_anchors.heads is
  'Array [{tenant, seq, hash}] ordenado por tenant: lo que se ancló ese día.';
comment on column public.audit_anchors.destinations is
  '{ email: {ok, status, at, detail?}, storage: {...} }. Lo único que se puede actualizar de la fila.';

alter table public.audit_anchors enable row level security;
revoke all on table public.audit_anchors from public;
revoke all on table public.audit_anchors from anon, authenticated;
grant all on table public.audit_anchors to service_role;

-- La fila no se edita (salvo destinations, para registrar reintentos) ni se borra.
create or replace function public.audit_anchors_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'audit_anchors_immutable' using errcode = '42501';
  end if;
  if new.id is distinct from old.id
     or new.created_at is distinct from old.created_at
     or new.anchor_date is distinct from old.anchor_date
     or new.digest is distinct from old.digest
     or new.heads is distinct from old.heads then
    raise exception 'audit_anchors_immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function public.audit_anchors_guard() from public, anon, authenticated;

drop trigger if exists audit_anchors_immutable on public.audit_anchors;
create trigger audit_anchors_immutable
  before update or delete on public.audit_anchors
  for each row execute function public.audit_anchors_guard();

-- -----------------------------------------------------------------------------
-- B) Bucket privado (sin policies en storage.objects: sólo service_role).
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('audit-anchors', 'audit-anchors', false, 5242880, array['application/json'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- -----------------------------------------------------------------------------
-- C) JSON canónico del ancla (mismo texto que _shared/auditAnchor.ts).
-- -----------------------------------------------------------------------------
create or replace function public.audit_anchor_canonical(p_date date, p_heads jsonb)
returns text
language sql
stable
set search_path = ''
as $$
  select '{"anchor_date":"' || to_char(p_date, 'YYYY-MM-DD') || '","heads":['
      || coalesce((
           select string_agg(
                    '{"hash":' || coalesce(to_json(h ->> 'hash')::text, 'null')
                    || ',"seq":' || ((h ->> 'seq')::bigint)::text
                    || ',"tenant":' || to_json(h ->> 'tenant')::text || '}',
                    ',' order by (h ->> 'tenant') collate "C")
             from jsonb_array_elements(coalesce(p_heads, '[]'::jsonb)) h
         ), '')
      || '],"v":1}';
$$;
revoke all on function public.audit_anchor_canonical(date, jsonb) from public, anon, authenticated;
grant execute on function public.audit_anchor_canonical(date, jsonb) to service_role;

-- -----------------------------------------------------------------------------
-- D) Verificación del ancla de un día.
-- Mismo guard que audit_chain_verify (ADR-083): service_role o staff interno
-- en internal_scope() (header del panel interno, ADR-052). El panel interno ya
-- verifica cadenas con esa regla; el ancla es la misma herramienta.
-- -----------------------------------------------------------------------------
create or replace function public.audit_chain_verify_anchor(p_date date)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c_zero constant uuid := '00000000-0000-0000-0000-000000000000';
  v_anchor audit_anchors%rowtype;
  v_digest text;
  v_issues jsonb := '[]'::jsonb;
  v_n integer := 0;
  h jsonb;
  v_key uuid;
  v_seq bigint;
  v_hash text;
  v_found_hash text;
  v_found boolean;
  v_head_seq bigint;
begin
  if not (coalesce(auth.jwt() ->> 'role', '') = 'service_role' or internal_scope()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select * into v_anchor from audit_anchors a where a.anchor_date = p_date;
  if not found then
    return jsonb_build_object('ok', false, 'anchor_date', p_date, 'error', 'anchor_not_found');
  end if;

  v_digest := encode(sha256(convert_to(audit_anchor_canonical(v_anchor.anchor_date, v_anchor.heads), 'UTF8')), 'hex');
  if v_digest is distinct from v_anchor.digest then
    v_issues := v_issues || jsonb_build_object('kind', 'digest_mismatch', 'stored', v_anchor.digest, 'computed', v_digest);
  end if;

  for h in select value from jsonb_array_elements(v_anchor.heads) loop
    v_n := v_n + 1;
    v_key := (h ->> 'tenant')::uuid;
    v_seq := (h ->> 'seq')::bigint;
    v_hash := h ->> 'hash';

    -- La fila sellada con ese seq (o su lápida si la retención la borró).
    -- (dos consultas en vez de un OR: cada una usa audit_logs_chain_idx)
    if v_key = c_zero then
      select a.hash into v_found_hash
        from audit_logs a
       where a.tenant_id is null and a.chain_seq = v_seq
       limit 1;
    else
      select a.hash into v_found_hash
        from audit_logs a
       where a.tenant_id = v_key and a.chain_seq = v_seq
       limit 1;
    end if;
    v_found := found;
    if not v_found then
      select t.hash into v_found_hash
        from audit_log_tombstones t
       where t.tenant_key = v_key and t.chain_seq = v_seq;
      v_found := found;
    end if;

    if not v_found then
      v_issues := v_issues || jsonb_build_object('kind', 'anchor_missing', 'tenant', v_key, 'seq', v_seq);
    elsif v_found_hash is distinct from v_hash then
      v_issues := v_issues || jsonb_build_object('kind', 'anchor_mismatch', 'tenant', v_key, 'seq', v_seq);
    end if;

    select hd.last_seq into v_head_seq from audit_chain_heads hd where hd.tenant_key = v_key;
    if v_head_seq is null or v_head_seq < v_seq then
      v_issues := v_issues || jsonb_build_object('kind', 'head_regressed', 'tenant', v_key, 'seq', v_seq, 'head_seq', v_head_seq);
    end if;

    exit when jsonb_array_length(v_issues) >= 100;
  end loop;

  return jsonb_build_object(
    'ok', jsonb_array_length(v_issues) = 0,
    'anchor_date', v_anchor.anchor_date,
    'digest', v_anchor.digest,
    'heads', jsonb_array_length(v_anchor.heads),
    'checked', v_n,
    'destinations', v_anchor.destinations,
    'issues', v_issues,
    'verified_at', now()
  );
end;
$$;
revoke all on function public.audit_chain_verify_anchor(date) from public, anon;
grant execute on function public.audit_chain_verify_anchor(date) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- E) Cron diario 03:00 ART (06:00 UTC). Sin pg_cron o pg_net (CI) se omite.
-- Idempotente: re-crea el job; la Edge no duplica (anchor_date unique).
-- -----------------------------------------------------------------------------
do $cron$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron no disponible; se omite audit-anchor.';
    return;
  end if;
  perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'audit-anchor';
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    raise notice 'pg_net no disponible; se omite audit-anchor.';
    return;
  end if;
  perform cron.schedule('audit-anchor', '0 6 * * *', $job$
    select net.http_post(
      url := 'https://hrkditzrsavehnhngakb.supabase.co/functions/v1/audit_anchor',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'apikey', (select secrets ->> 'apikey' from platform_secrets where key = 'internal_cron'),
        'X-Cron-Secret', (select secrets ->> 'token' from platform_secrets where key = 'internal_cron')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 55000
    );
  $job$);
end;
$cron$;
