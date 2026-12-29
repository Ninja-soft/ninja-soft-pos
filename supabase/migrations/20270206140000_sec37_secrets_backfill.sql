-- =============================================================================
-- SEC-37 · ADR-248: backfill de secretos sellados (enc:v1, ADR-206).
--
-- Dos funciones que usa sólo la Edge de un solo uso `secrets_backfill`
-- (service_role). Ninguna devuelve ni recibe un secreto en claro:
--
--   secrets_backfill_backup(p_suffix)  copia cada tabla de secretos a
--     backup_secrets_<yyyymmdd> (create table … as table …). Si la copia del
--     día ya existe NO se pisa: un re-run el mismo día conserva la copia
--     tomada antes del primer sellado.
--
--   secrets_backfill_set(...)  sella UN valor con compare-and-swap: escribe
--     p_new (tiene que empezar con 'enc:v1:') sólo si el valor actual no está
--     sellado y su sha256 es p_old_sha256. La Edge manda el hash del valor que
--     leyó, nunca el valor: si alguien lo cambió en el medio (refresh de un
--     token), no se toca y la Edge lo cuenta como conflicto. Tablas, columnas
--     y claves jsonb en lista cerrada (sin identificadores dinámicos).
-- =============================================================================

create or replace function public.secrets_backfill_backup(p_suffix text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_schema  text;
  v_table   text;
  v_created boolean;
  v_rows    bigint;
  v_out     jsonb := '{}'::jsonb;
begin
  if p_suffix is null or p_suffix !~ '^[0-9]{8}$' then
    raise exception 'invalid_backup_suffix' using errcode = '22023';
  end if;
  v_schema := 'backup_secrets_' || p_suffix;

  execute format('create schema if not exists %I', v_schema);
  -- Fuera del Data API y de los roles de cliente: sólo postgres / service_role
  -- por SQL. Se borra a mano a los 7 días (runbook).
  execute format('revoke all on schema %I from public, anon, authenticated', v_schema);

  foreach v_table in array array[
    'payment_secrets', 'platform_secrets', 'ml_tokens', 'tenant_email_smtp',
    'shipping_secrets', 'nubceo_credentials', 'delivery_channel_secrets'
  ] loop
    v_created := to_regclass(format('%I.%I', v_schema, v_table)) is null;
    if v_created then
      execute format('create table %I.%I as table public.%I', v_schema, v_table, v_table);
      execute format('revoke all on table %I.%I from public, anon, authenticated', v_schema, v_table);
      execute format('alter table %I.%I enable row level security', v_schema, v_table);
    end if;
    execute format('select count(*) from %I.%I', v_schema, v_table) into v_rows;
    v_out := v_out || jsonb_build_object(v_table, jsonb_build_object('rows', v_rows, 'created', v_created));
  end loop;

  return jsonb_build_object('schema', v_schema, 'tables', v_out);
end;
$$;

revoke all on function public.secrets_backfill_backup(text) from public, anon, authenticated;
grant execute on function public.secrets_backfill_backup(text) to service_role;

create or replace function public.secrets_backfill_set(
  p_table      text,
  p_pk         jsonb,
  p_column     text,
  p_field      text,
  p_old_sha256 text,
  p_new        text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- Mismo patrón que isSensitiveKey() de _shared/secretBox.ts (lo verifica
  -- tests/unit/secretsBackfill.test.ts): en los jsonb con scope "sensitive"
  -- sólo se sellan esas claves.
  c_sensitive constant text := '(token|secret|password|passwd|api_?key|private_?key|_pass$|^pass$|^pin$)';
  v_n integer := 0;
begin
  if p_new is null or p_new not like 'enc:v1:%' then
    raise exception 'not_sealed' using errcode = '22023';
  end if;
  if p_old_sha256 is null or p_old_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_hash' using errcode = '22023';
  end if;
  if p_pk is null or jsonb_typeof(p_pk) <> 'object' then
    raise exception 'invalid_pk' using errcode = '22023';
  end if;

  case p_table || '.' || p_column
    -- ── jsonb: un valor de primer nivel por llamada ──────────────────────────
    when 'payment_secrets.secrets' then
      if p_field is null or p_field !~* c_sensitive then
        raise exception 'field_not_allowed' using errcode = '22023';
      end if;
      update payment_secrets
         set secrets = jsonb_set(secrets, array[p_field], to_jsonb(p_new))
       where id = (p_pk ->> 'id')::uuid
         and jsonb_typeof(secrets -> p_field) = 'string'
         and secrets ->> p_field not like 'enc:v1:%'
         and encode(sha256(convert_to(secrets ->> p_field, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    when 'platform_secrets.secrets' then
      if p_field is null or p_field !~* c_sensitive then
        raise exception 'field_not_allowed' using errcode = '22023';
      end if;
      -- internal_cron (y cualquier fila fuera de la lista) la lee SQL en claro.
      update platform_secrets
         set secrets = jsonb_set(secrets, array[p_field], to_jsonb(p_new))
       where key = (p_pk ->> 'key')
         and key in ('mercadopago', 'ai_config', 'email_addon', 'ml_app')
         and jsonb_typeof(secrets -> p_field) = 'string'
         and secrets ->> p_field not like 'enc:v1:%'
         and encode(sha256(convert_to(secrets ->> p_field, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    when 'shipping_secrets.secrets' then
      -- scope "all": todo lo que guarda es secreto.
      if p_field is null then
        raise exception 'field_not_allowed' using errcode = '22023';
      end if;
      update shipping_secrets
         set secrets = jsonb_set(secrets, array[p_field], to_jsonb(p_new))
       where id = (p_pk ->> 'id')::uuid
         and jsonb_typeof(secrets -> p_field) = 'string'
         and secrets ->> p_field not like 'enc:v1:%'
         and encode(sha256(convert_to(secrets ->> p_field, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    when 'delivery_channel_secrets.credentials' then
      if p_field is null or p_field !~* c_sensitive then
        raise exception 'field_not_allowed' using errcode = '22023';
      end if;
      update delivery_channel_secrets
         set credentials = jsonb_set(credentials, array[p_field], to_jsonb(p_new))
       where connection_id = (p_pk ->> 'connection_id')::uuid
         and jsonb_typeof(credentials -> p_field) = 'string'
         and credentials ->> p_field not like 'enc:v1:%'
         and encode(sha256(convert_to(credentials ->> p_field, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    -- ── text: la columna entera ──────────────────────────────────────────────
    when 'ml_tokens.access_token' then
      update ml_tokens set access_token = p_new
       where account_id = (p_pk ->> 'account_id')::uuid
         and access_token not like 'enc:v1:%'
         and encode(sha256(convert_to(access_token, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    when 'ml_tokens.refresh_token' then
      update ml_tokens set refresh_token = p_new
       where account_id = (p_pk ->> 'account_id')::uuid
         and refresh_token not like 'enc:v1:%'
         and encode(sha256(convert_to(refresh_token, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    when 'tenant_email_smtp.password' then
      update tenant_email_smtp set password = p_new
       where tenant_id = (p_pk ->> 'tenant_id')::uuid
         and password not like 'enc:v1:%'
         and encode(sha256(convert_to(password, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    when 'tenant_email_smtp.resend_api_key' then
      update tenant_email_smtp set resend_api_key = p_new
       where tenant_id = (p_pk ->> 'tenant_id')::uuid
         and resend_api_key not like 'enc:v1:%'
         and encode(sha256(convert_to(resend_api_key, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    when 'nubceo_credentials.api_secret' then
      -- api_key queda en claro: SQL arma la pista right(api_key, 4) (ADR-206 §5).
      update nubceo_credentials set api_secret = p_new
       where tenant_id = (p_pk ->> 'tenant_id')::uuid
         and environment = (p_pk ->> 'environment')
         and api_secret not like 'enc:v1:%'
         and encode(sha256(convert_to(api_secret, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    when 'delivery_channel_secrets.webhook_secret' then
      update delivery_channel_secrets set webhook_secret = p_new
       where connection_id = (p_pk ->> 'connection_id')::uuid
         and webhook_secret not like 'enc:v1:%'
         and encode(sha256(convert_to(webhook_secret, 'UTF8')), 'hex') = p_old_sha256;
      get diagnostics v_n = row_count;

    else
      raise exception 'target_not_allowed' using errcode = '22023';
  end case;

  return v_n = 1;
end;
$$;

revoke all on function public.secrets_backfill_set(text, jsonb, text, text, text, text) from public, anon, authenticated;
grant execute on function public.secrets_backfill_set(text, jsonb, text, text, text, text) to service_role;
