# SEC-37 · Backfill de secretos sellados (runbook)

**Alcance:** sellar con `enc:v1:` (ADR-206, `_shared/secretBox.ts`) los secretos de terceros que quedaron en claro de antes de SEC-35. Edge de un solo uso `secrets_backfill` y migración `20270206140000_sec37_secrets_backfill.sql`. Decisión: ADR-248.
**Responsable:** staff de NinjaSoft con nivel `admin` o `super_admin` (el nivel `support` sólo puede correr `status`).

## Qué se sella

| Tabla.columna | Qué |
|---|---|
| `payment_secrets.secrets` | claves sensibles del jsonb (`token`, `secret`, `password`, `api_key`, `private_key`, `pin`…) |
| `platform_secrets.secrets` | igual, sólo filas `mercadopago`, `ai_config`, `email_addon`, `ml_app` |
| `ml_tokens.access_token` / `refresh_token` | la columna entera |
| `tenant_email_smtp.password` / `resend_api_key` | la columna entera |
| `shipping_secrets.secrets` | todos los valores string del jsonb |
| `nubceo_credentials.api_secret` | la columna entera |
| `delivery_channel_secrets.webhook_secret` | la columna entera |
| `delivery_channel_secrets.credentials` | claves sensibles del jsonb |

No se tocan: `platform_secrets.internal_cron` (la leen los crons en SQL), `nubceo_credentials.api_key` (SQL arma la pista con los últimos 4), `email_providers` (sus lectores todavía no abren `enc:v1`) ni los secretos del PIN (SEC-38, Vault).

## Antes de empezar

1. `SECRETS_ENC_KEY` cargada en los secrets de Edge y con **copia offline** en el gestor de contraseñas (SEC-36). Si se pierde la clave, se pierde todo lo sellado.
2. **Todas las Edges lectoras de SEC-35 desplegadas** con la versión que abre `enc:v1` (tabla de ADR-206 §4). Una Edge vieja leería `enc:v1:…` como si fuera el token.
3. Migración `20270206140000_sec37_secrets_backfill.sql` aplicada y Edge `secrets_backfill` desplegada (`supabase functions deploy secrets_backfill`).
4. JWT de una sesión de staff (con aal2 si `internal_mfa_required` está prendido). Se copia del panel interno (DevTools → Application → la cookie o el `access_token` de la sesión de Supabase). No lo pegues en ningún chat ni ticket.

## 1. Status (sólo lectura)

```bash
export FN="https://<project-ref>.supabase.co/functions/v1/secrets_backfill"
export STAFF_JWT="<access_token de la sesión de staff>"
curl -sS -X POST "$FN" \
  -H "Authorization: Bearer $STAFF_JWT" \
  -H "Content-Type: application/json" \
  -d '{"action":"status"}'
```

Respuesta (sólo conteos):

```json
{ "key": "ok", "roundtrip": true,
  "pending": { "payment_secrets.secrets": 12, "ml_tokens.access_token": 3, "…": 0 },
  "sealed":  { "payment_secrets.secrets": 0, "…": 0 } }
```

- `key`: `ok`, `missing` (no está el secret) o `invalid` (no decodifica a 32 bytes). `roundtrip`: seal→open de un valor de prueba en memoria.
- Con `key` distinto de `ok` o `roundtrip: false`, **no seguir**: `seal` lo rechaza igual (409 `key_not_ready`).
- Los conteos son **valores** (en los jsonb, una fila puede aportar varios).

## 2. Seal

```bash
curl -sS -X POST "$FN" \
  -H "Authorization: Bearer $STAFF_JWT" \
  -H "Content-Type: application/json" \
  -d '{"action":"seal","confirm":"SELLAR"}'
```

Qué hace, en orden:

1. Verifica la clave y el round-trip (si fallan, no toca nada).
2. Copia cada tabla a `backup_secrets_<yyyymmdd>` (fecha UTC) con `create table … as table …`. Si la copia del día ya existe **no se pisa** (un re-run el mismo día conserva la copia previa al primer sellado). Si el backup falla, no sella nada (500 `backup_failed`).
3. Sella valor por valor sólo lo que no empieza con `enc:v1:`. Cada escritura es un compare-and-swap en SQL (`secrets_backfill_set`) con el sha256 del valor leído: si el valor cambió en el medio (p. ej. un refresh de token), no se pisa y cuenta como `conflicts`.
4. Recuenta y escribe `audit_logs` (`action = 'secrets_sealed'`, `entity_type = 'secrets'`, conteos por tabla, sin valores).

Respuesta: `backup_schema`, `backup` (filas copiadas por tabla), `results` (`sealed` / `conflicts` / `errors` por tabla.columna), `pending_before`, `pending_after`, `sealed_after`, `audited`.

**Es seguro re-ejecutarla.** Si `pending_after` no quedó en 0 (conflictos o errores), correr `seal` otra vez. Un `errors` persistente en `nubceo_credentials.api_secret` puede ser el check de largo (500 caracteres): revisarlo a mano.

## 3. Verificación por SQL (SQL editor)

Tiene que dar 0 en todas las filas:

```sql
with sens as (select '(token|secret|password|passwd|api_?key|private_?key|_pass$|^pass$|^pin$)'::text as re)
select 'payment_secrets' t, count(*) from payment_secrets, jsonb_each(secrets) e(k, v), sens
 where jsonb_typeof(v) = 'string' and v #>> '{}' <> '' and v #>> '{}' not like 'enc:v1:%' and k ~* sens.re
union all
select 'platform_secrets', count(*) from platform_secrets, jsonb_each(secrets) e(k, v), sens
 where key in ('mercadopago','ai_config','email_addon','ml_app')
   and jsonb_typeof(v) = 'string' and v #>> '{}' <> '' and v #>> '{}' not like 'enc:v1:%' and k ~* sens.re
union all
select 'shipping_secrets', count(*) from shipping_secrets, jsonb_each(secrets) e(k, v)
 where jsonb_typeof(v) = 'string' and v #>> '{}' <> '' and v #>> '{}' not like 'enc:v1:%'
union all
select 'delivery_credentials', count(*) from delivery_channel_secrets, jsonb_each(credentials) e(k, v), sens
 where jsonb_typeof(v) = 'string' and v #>> '{}' <> '' and v #>> '{}' not like 'enc:v1:%' and k ~* sens.re
union all select 'delivery_webhook', count(*) from delivery_channel_secrets where webhook_secret <> '' and webhook_secret not like 'enc:v1:%'
union all select 'ml_access', count(*) from ml_tokens where access_token <> '' and access_token not like 'enc:v1:%'
union all select 'ml_refresh', count(*) from ml_tokens where coalesce(refresh_token, '') <> '' and refresh_token not like 'enc:v1:%'
union all select 'smtp_password', count(*) from tenant_email_smtp where password <> '' and password not like 'enc:v1:%'
union all select 'smtp_resend', count(*) from tenant_email_smtp where resend_api_key <> '' and resend_api_key not like 'enc:v1:%'
union all select 'nubceo_secret', count(*) from nubceo_credentials where api_secret not like 'enc:v1:%';
```

Después, el smoke de SEC-37: un QR de Mercado Pago, una sincronización de Mercado Libre y un email con el SMTP del negocio de prueba.

## 4. Revertir una fila desde el backup

Los lectores aceptan los dos formatos, así que volver una fila a claro no rompe nada. Ejemplo (cambiar la fecha y la PK):

```sql
-- Columna text
update public.ml_tokens t
   set access_token = b.access_token, refresh_token = b.refresh_token
  from backup_secrets_20261230.ml_tokens b
 where b.account_id = t.account_id and t.account_id = '<account_id>';

-- jsonb (toda la columna de esa fila)
update public.payment_secrets t
   set secrets = b.secrets
  from backup_secrets_20261230.payment_secrets b
 where b.id = t.id and t.id = '<id>';
```

Ojo: si la fila cambió después del backup (un token refrescado), el backup tiene el valor **viejo**. Revertir sólo la clave que falla, no la fila entera, cuando se pueda:

```sql
update public.payment_secrets t
   set secrets = jsonb_set(t.secrets, '{access_token}', b.secrets -> 'access_token')
  from backup_secrets_20261230.payment_secrets b
 where b.id = t.id and t.id = '<id>';
```

## 5. Cierre

- A los **7 días**, con el smoke OK: `drop schema backup_secrets_<yyyymmdd> cascade;` (el backup guarda los secretos en claro).
- Borrar la Edge: `supabase functions delete secrets_backfill` (o dejarla sin desplegar). Las funciones SQL quedan: sólo `service_role` puede ejecutarlas y nunca escriben un valor que no empiece con `enc:v1:`.
- Anotar en el decision-log (ADR-248) la fecha de la corrida, los conteos de `audit_logs` y la del borrado del backup.

## Riesgos

- El backup tiene los secretos en claro durante 7 días, en un schema fuera del Data API y sin grants para `anon` / `authenticated`.
- Sin AAD (ADR-206): un valor sellado se puede copiar de una fila a otra con acceso de escritura a la base.
- Un escritor SQL que vuelva a guardar en claro (`nubceo_credentials_set`, `delivery_channel_set_credentials`, el `webhook_secret` que genera `delivery_channel_connect`) deja ese valor en claro hasta otra corrida. Los lectores lo leen igual.
