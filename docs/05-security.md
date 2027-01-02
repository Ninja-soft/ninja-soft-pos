# Seguridad — NinjaSoft POS

Política de seguridad operativa. Aplica a código, infraestructura, datos y procesos. Toda violación bloquea merge.

## 1. Principios

1. **Defensa en profundidad.** No confiar en una sola capa. RLS + validación en Edge Functions + validación en frontend.
2. **Mínimo privilegio.** Cada rol, clave y conexión tiene el alcance estrictamente necesario.
3. **Aislamiento multi-tenant absoluto.** Un tenant no puede leer ni escribir datos de otro bajo ninguna condición.
4. **Auditoría obligatoria.** Toda acción sensible deja registro inmutable en `audit_logs`.
5. **Secretos fuera del código.** Cero credenciales en Git. Cero excepciones.

## 2. Gestión de secretos

### 2.1 Variables de entorno

| Variable | Sensibilidad | Dónde vive |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Baja (pública) | `.env.local`, Vercel env, repo (`.env.example` con placeholder) |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Baja (pública, RLS la protege) | Igual |
| `SUPABASE_SERVICE_ROLE_KEY` | **Crítica** | **Solo** Vercel server-side env + Supabase Edge Functions. **Nunca** en `.env.local` salvo desarrollo aislado. |
| `AFIP_CERT_PRIVATE_KEY` | **Crítica** | Supabase Vault o secret manager. Cifrada en reposo. |
| `RESEND_API_KEY`, `MP_ACCESS_TOKEN`, etc. | Alta | Solo Edge Functions. |

### 2.2 Reglas
- ❌ Cualquier secreto con prefijo distinto a `NEXT_PUBLIC_` **NO** puede aparecer en código que se envíe al browser.
- ❌ No usar `service_role` en componentes React, ni siquiera en Server Components.
- ✅ Para operaciones que requieran bypass de RLS, usar siempre Edge Functions.
- ✅ Rotación de claves cada 90 días en producción.
- ✅ Si una clave se filtra accidentalmente: rotar **inmediatamente**, no después de evaluar.

### 2.3 Detección
- Pre-commit hook con `gitleaks` para detectar claves.
- CI corre `gitleaks` y bloquea PR si encuentra patrones sospechosos.

## 3. Autenticación

- Provider: Supabase Auth (GoTrue).
- Métodos habilitados en MVP: email + password con verificación.
- Métodos futuros: Google OAuth, Magic Link.
- Política de contraseñas:
  - Mínimo 10 caracteres.
  - Al menos 1 mayúscula, 1 minúscula, 1 número.
  - No coincidir con email.
- Bloqueo tras 5 intentos fallidos en 15 minutos.
- Sesión JWT con duración de 1 hora, refresh token 30 días.
- Logout invalida refresh token.

## 4. Autorización (RLS + permisos)

### 4.1 Capa 1: Row Level Security (Postgres)

Toda tabla operativa tiene RLS habilitada. La policy estándar:

```sql
alter table products enable row level security;

create policy products_tenant_isolation on products
  for all
  using (tenant_id = current_tenant_id())
  with check (tenant_id = current_tenant_id());
```

**Tablas que NO tienen RLS por tenant (son globales):**
- `tenants` (cada usuario solo ve los suyos vía `tenant_users`).
- `plans` (lectura pública).
- `feature_flags` (lectura pública, escritura solo internal).
- `system_settings` (acceso solo internal).

Estas tablas usan policies basadas en `is_internal` o membership.

### 4.2 Capa 2: Permisos por rol (aplicación)

Definidos en `lib/permissions/roles.ts`. Ver [`06-permissions-roles.md`](./06-permissions-roles.md).

```typescript
// Ejemplo conceptual
can(user, 'sales:void')      // ¿puede anular ventas?
can(user, 'products:delete') // ¿puede borrar productos?
```

La RLS protege a nivel fila. Los permisos protegen acciones específicas (botón de anulación oculto si no tiene permiso).

### 4.3 Capa 3: Validación en Edge Functions

Toda Edge Function valida:
1. Que el usuario esté autenticado.
2. Que el `tenant_id` del payload coincida con el del JWT.
3. Que el usuario tenga el permiso requerido para la acción.
4. Schema Zod del payload.

```typescript
// Patrón estándar
const { user } = await getUser(req)
if (!user) return unauthorized()

const body = SaleSchema.parse(await req.json())

if (body.tenant_id !== user.app_metadata.current_tenant_id) {
  return forbidden('tenant mismatch')
}

if (!can(user, 'sales:create')) {
  return forbidden('insufficient permissions')
}
```

**Membresía del negocio de la sesión (SEC-27).** Las Edges que corren con `service_role` y toman el negocio de `app_metadata.current_tenant_id` no confían en el claim: validan que el usuario sea miembro activo de ese negocio (`tenant_users.status = 'active'`) y que su cuenta no esté baneada en Auth (`banned_until` futuro en el `User` de `getUser`) ni suspendida (`users.suspended_at`). Para eso está `requireTenantMember` (`supabase/functions/_shared/tenantAuth.ts`): devuelve `{ user, tenantId, role, admin, userClient }` o la `Response` lista (401 `unauthorized`, 400 `no_tenant`, 403 `forbidden`, con el `json`/CORS de la Edge vía `respond`). Opción `roles` (p. ej. sólo dueño y encargado). No tiene bypass de staff: un acceso de staff a otro negocio se diseña aparte, con `internal_scope()` y el MFA de SEC-23. Si la Edge valida el body antes que la membresía, se usa en dos pasos (`authenticateTenantUser` y después `requireTenantMember(session)`) para no cambiar el orden de los errores. Las alternativas aceptadas son un RPC guard (`*_edge_guard`, `*_access_check`, `_mp_refund_claim`, `is_tenant_manager`) o la consulta a `tenant_users`; `tests/unit/edgeMembership.test.ts` lo vigila, con allowlist motivada (`geo_guard`, `routing_guard`, `arca_padron_guard`, `internal_create_tenant`); el test analiza el AST de TypeScript, así que strings y comentarios no cuentan como guard.

**SEC-27b (cerrado).** El resto de las Edges con chequeo inline pasó al helper (lista en el CHANGELOG). Para las que tienen otro camino además del miembro (staff con MFA en `mp_subscription_*`, ping de staff en `ai_assistant`) o toman el negocio de un recurso (`account_reminders`, `send_receipt_email`) está `checkTenantMember(admin, user, tenantId, { roles })`, que hace sólo el paso de la membresía. Además:
- `mp_create_qr`, `mp_qr`, `modo_create_qr`, `pagos360` y `pending_charge_share` validan la membresía **antes** de leer la credencial o los datos del negocio con service_role.
- `catalog_purchase_checkout` no toma el negocio del body: usa el de la sesión, exige owner activo y responde 403 si el body trae otro (`bodyTenantMismatch`).
- El test estático sólo acepta una consulta a `tenant_users` como guard si filtra por `user_id` (así se encontró que `ai_assistant` no validaba la membresía) y detecta Edges que leen `tenant_id` del body: sólo se admiten caminos de staff con MFA (`staffMfaRejection`), con allowlist motivada (`internal_impersonate`, `internal_tenant_members`, `mp_subscription_*`, `platform_billing`).
- Ninguna Edge confía en la service_role key enviada por quien llama: los crons se autentican con `X-Cron-Secret` y los caminos de staff con `is_internal` + MFA; no hay detección de service_role por header que se pueda falsificar.

### 4.4 Firma de los webhooks de Mercado Pago (SEC-60)

Los webhooks públicos de cobros de Mercado Pago no confían en el cuerpo: `mp_webhook` y `mp_orders_webhook` vuelven a leer el pago / la order en MP con el token del negocio y exigen `external_reference` = intent y monto exacto. Desde SEC-60 (ADR-189) además verifican `x-signature` (`_shared/mpWebhookSignature.ts` sobre `verifyMpSignature`, el mismo HMAC de `mp_billing_webhook`) según un modo global:

| `system_settings.mp_webhook_signature_mode` | Firma válida | Firma inválida / sin `ts` / sin header / vencida (> 10 min) | Sin secreto para ese aviso |
|---|---|---|---|
| `off` | procesa | procesa (no se mira) | procesa |
| `report` (inicial; también sin fila, valor desconocido o lectura fallida) | procesa | procesa + nota `signature_*` en `webhook_events.error` | procesa + `signature_missing_secret` |
| `enforce` | procesa | **401** `invalid_signature`, sin leer MP ni escribir | procesa + `signature_missing_secret` |

- **Secreto:** la clave secreta de webhooks de la app de NinjaSoft (`platform_secrets.mercadopago.webhook_secret`, la de `mp_billing_webhook`). Se usa cuando la credencial del cobro es OAuth (app de plataforma) y para los avisos de contracargos / reclamos de la app. Un negocio con Access Token manual usa su propia app y no guardamos su secreto: nunca se le corta.
- La nota (`wh.note`) no cambia el estado de la fila (`ok` / `ignored` / `error`) ni guarda datos sensibles. El modo y el secreto se leen con tope de 2 s y se cachean 60 s en el isolate (lo fallido no se cachea); una excepción de la verificación sigue de largo (`signature_check_failed`).
- Error al leer el secreto (≠ secreto ausente): en `enforce` 503 sin escribir (MP reintenta); en `report` nota `signature_secret_error` y sigue.
- En `enforce` la firma se verifica antes de pedir la credencial (sin refresh OAuth: sólo se lee `via` de `payment_secrets`); en `report` / `off`, después. Siempre antes de leer MP o escribir el estado.
- Pasar a `enforce` es una decisión humana después de revisar `webhook_events` (ver ADR-189).

## 5. Validación de input

- **Todo input externo se valida con Zod.** Sin excepciones.
- Schemas viven en `modules/<dominio>/schemas.ts` y se usan tanto en front como en back.
- Validar tipos, rangos, longitudes y formatos (UUID, email, ISO date).
- Sanitizar HTML solo si se permite renderizado (por ahora, no se permite).

## 6. Protección contra ataques comunes

| Vector | Mitigación |
|---|---|
| SQL injection | Parametrización vía Supabase client + queries tipadas. No concatenar SQL. |
| XSS | React escapa por defecto. No usar `dangerouslySetInnerHTML`. |
| CSRF | Tokens Supabase en headers, no en cookies de envío automático. Same-site cookies. |
| Tenant leak | RLS + validación en Edge Functions. Tests dedicados. |
| Privilege escalation | Roles inmutables vía API; cambios solo desde panel admin con auditoría. |
| Brute force login | Rate limit de Supabase Auth + bloqueo por intentos. |
| Replay attacks | JWT con expiración corta + refresh token rotatorio. |
| Mass assignment | Schemas Zod con `.strict()` para rechazar campos no esperados. |

## 7. Almacenamiento de datos sensibles

| Tipo de dato | Tratamiento |
|---|---|
| Contraseñas | Bcrypt vía Supabase Auth (no las manejamos directamente). |
| Tokens AFIP | Cifrados con `pgcrypto` antes de guardar. Clave maestra en Vault. |
| CUIT de clientes | Plano (no es secreto, pero requiere consentimiento de uso). |
| Datos de tarjeta | **Nunca se almacenan.** Tokenización vía pasarela. |
| Tickets/Comprobantes | Plano en Storage, acceso controlado por RLS de paths. |

## 8. Auditoría

Ver tabla `audit_logs` en [`04-database.md`](./04-database.md).

### 8.1 Eventos auditados obligatoriamente
- Login y logout.
- Cambio de contraseña.
- Cambio de plan o estado de suscripción.
- Alta, modificación, baja de usuarios.
- Cambio de rol o permisos.
- Activación/desactivación de feature flags.
- Apertura y cierre de caja.
- Anulación de ventas.
- Cambio de precio (no incremental por ajustes de inflación masivos, sí cambios manuales).
- Movimientos manuales de stock.
- Acciones del panel interno NinjaSoft.
- Acceso a datos de un tenant desde el panel interno (con motivo registrado).

### 8.2 Inmutabilidad
- `audit_logs` no tiene `UPDATE` ni `DELETE` autorizados a nadie.
- Solo `INSERT` desde triggers y Edge Functions.
- Backup diario externo (Fase 3+).

## 9. Backups

| Tipo | Frecuencia | Retención | Quién |
|---|---|---|---|
| Snapshot completo PostgreSQL | Diario | 30 días | Supabase nativo |
| Snapshot semanal externo | Semanal | 12 semanas | Supabase + S3 propio (Fase 3) |
| Export de `audit_logs` | Diario | 7 años | S3 propio cifrado |
| Storage (tickets, certificados) | Replicado | Indefinido | Supabase Storage |

Test de restore obligatorio cada 90 días.

## 10. Acceso de NinjaSoft a datos de tenants

**Política:** el staff de NinjaSoft puede acceder a datos de un tenant **solo** desde el panel interno y **siempre** con motivo registrado.

```typescript
// Patrón: "impersonation" controlada
await openTenantContext(tenantId, {
  reason: 'Soporte: cliente reporta error al cobrar',
  ticket_id: 'TICK-1234'
})
// → escribe en audit_logs antes de ejecutar la consulta
```

El cliente puede ver en su panel un log de accesos de NinjaSoft a sus datos (Fase 2+).

## 11. Reporte de vulnerabilidades

- Canal: `security@ninjasoft.com.ar`.
- Respuesta en 48hs hábiles.
- Programa de disclosure responsable (sin recompensas monetarias en MVP, pero sí reconocimiento público con consentimiento).

## 12. Checklist de seguridad para PRs

El agente `security-auditor` debe verificar antes de aprobar cualquier PR con cambios sensibles:

- [ ] ¿Hay nuevos endpoints/Edge Functions? Tienen validación de auth, tenant y Zod.
- [ ] ¿Hay nuevas tablas? Tienen RLS habilitada con policy correcta.
- [ ] ¿Se introducen nuevas variables de entorno? Las sensibles no son `NEXT_PUBLIC_`.
- [ ] ¿Hay nuevos secretos? Documentados en `.env.example` con placeholder, no valor real.
- [ ] ¿Se modifican policies de RLS? Hay test que verifica aislamiento entre tenants.
- [ ] ¿Hay nuevas acciones que ameriten auditoría? Se escriben en `audit_logs`.
- [ ] ¿Se introducen permisos nuevos? Documentados en `06-permissions-roles.md`.

## 13. Incidentes

En caso de incidente confirmado:
1. **Contener:** rotar claves comprometidas, deshabilitar accesos sospechosos.
2. **Evaluar:** revisar logs, determinar alcance.
3. **Notificar:** clientes afectados en 72hs si hay exposición de datos.
4. **Documentar:** post-mortem en [`docs/security-reviews/`](./security-reviews/README.md) con timeline, causa, remediación.
5. **Prevenir:** acción concreta para que no vuelva a ocurrir.

## 14. Superficie anónima (SEC-13)

Las únicas funciones SECURITY DEFINER que `anon` puede ejecutar son las de `supabase/security/anon-allowlist.json` (21). `tests/unit/anonAllowlist.test.ts` exige que coincidan con `grants.expected.json`, y la paridad estricta de CI exige que la base coincida con el esperado: una función nueva expuesta a anon sin pasar por la allowlist rompe CI. Relevamiento del 2026-11-17 leyendo cada cuerpo en producción.

**API pública (`_api_auth(token, scope)`)**: token `nsat_(test_)?` + 64 hex (`gen_random_bytes(32)`, 256 bits, 1 h de vida), buscado por `sha256` (equivalente a tiempo constante), cliente y token no revocados ni vencidos, rate limit por cliente (ventana deslizante, 600/min por defecto) **después** de resolver el token, negocio no suspendido ni dado de baja, feature `api_publica` y scope.

| Función | Qué valida | Token / comparación | Qué devuelve | Rate limit | Huecos (tarjeta) |
|---|---|---|---|---|---|
| `ai_public_config()` | nada | — | campos de `platform_secrets.ai_config` en lista blanca (imagen, proveedor, texto, precio del complemento) | no | — |
| `api_token_issue` | client_id, secret (`sha256`), estado del negocio, feature, scope | secret 256 bits; hash | access token, scope, entorno; audita | 60 intentos/min por client_id pedido, antes de buscarlo (`_public_rate_hit`); el límite del cliente sólo con credencial válida (SEC-57, ADR-259) | client_id inexistente, revocado o con secreto malo: mismo 401 y mismo 429, sin `rate` (SEC-57, ADR-259) |
| `api_v1_customers_list` | `_api_auth` `customers:read` | hash | **PII completa** (nombre, email, teléfono, documento, dirección) | por cliente | credencial de sandbox lee datos reales (SEC-56) |
| `api_v1_customers_upsert` / `prices_update` / `products_upsert` / `stock_adjust` | `_api_auth` + scope de escritura; sandbox revierte | hash | resultado de la escritura | por cliente | errores de datos con código estable y `details {reason, sqlstate}`, sin el texto del error SQL (SEC-57, ADR-259) |
| `api_v1_products_list` | `products:read` | hash | productos con **costo**, precio, stock | por cliente | sandbox lee datos reales (SEC-56) |
| `api_v1_sales_list` | `sales:read`, rango ≤ 93 días | hash | ventas, ítems, pagos con `reference` libre | por cliente | sandbox lee datos reales (SEC-56) |
| `api_v1_stock_list` / `stores_list` | `stock:read`, sucursal del negocio | hash | stock / sucursales | por cliente | — |
| `current_tenant_id()` | claim + membresía activa | — | `null` para anon | — | — |
| `public_catalog(slug)` | negocio activo o en prueba, feature `catalogo_publico` | slug público | marca, teléfono y dirección del negocio, productos con precio (sin costo, sin insumos) | no (SEC-34) | — |
| `public_catalog_order_create` | honeypot, negocio y features, token del cliente ≥ 32 chars, validación de datos | token generado por el cliente (256 bits en el real), se guarda `sha256` | número de pedido, total, código de retiro; reserva stock y **manda email** a la dirección cargada | 5 por IP (`cf-connecting-ip`, SEC-51) y negocio cada 10 min, 60 por negocio por hora; email: 3 por destinatario y negocio cada 24 h, 20 por negocio por hora (SEC-52, ADR-256) | IP resuelta (SEC-51, ADR-216); relay de emails acotado (SEC-52, ADR-256); TTL de reservas y captcha pendientes (ADR-216) |
| `public_catalog_order_status(token)` | token, `sha256`, origen catálogo, negocio activo o en prueba, feature `catalogo_pedidos` (SEC-54, ADR-258) | hash | estado, líneas, **nombre y dirección del cliente**, seguimiento | no (SEC-34) | — |
| `public_plans()` | nada | — | planes activos con precio y límites | no | — |
| `public_product_sheet(slug, product)` | negocio activo, features `etiquetas_pro` y `catalogo_publico`, producto del negocio que no sea insumo (`usage <> 'purchase'`) | uuid del producto | ficha con precio, medios y cuotas | no (SEC-34) | — (SEC-57, ADR-259) |
| `public_withdrawal_request(email, doc, name, reason, website)` | honeypot, email, documento de 7 a 11 dígitos, largos; vincula el negocio sólo si el email es del dueño de uno solo (no lo revela) | — (la Res. 424/2020 prohíbe pedir registro) | `{ok, code}`: el código del pedido; **manda email** a la dirección cargada; audita | 5 por IP (`cf-connecting-ip`), 3 por email y 300 global cada 10 min; dedupe 24 h por email + documento (FIS-055, ADR-237) | relay de emails acotado por el tope por email y global |
| `reminders_unsubscribe(token)` | token de 64 hex (dos UUID v4, 244 bits), uno por email de recordatorio (PRD-26, ADR-337) | `sha256` en `reminder_log.unsub_hash` | `{ok, business, already}`: el nombre del negocio; marca `customers.reminders_opt_out` del cliente de ese email y audita | 20 por IP (`cf-connecting-ip`) y 5 por token cada 10 min, sin raise (SEC-34) | la página `/baja/<token>` pide tocar un botón: no da de baja al abrir el link (los antivirus de correo lo abren solos) |
| `quote_public_get(token)` | token 32–80 chars, negocio activo o en prueba, feature `presupuestos`, link vigente (validez + 30 días; 180 días sin cambios si no vence) (SEC-54, ADR-258) | `sha256` en `quote_public_links` (SEC-53, ADR-260) | cliente con **documento y dirección**, ítems, totales, datos del emisor | no (SEC-34) | — (SEC-53b, ADR-271: `quotes.public_token` borrada; borrar el presupuesto revoca sus links) |
| `quote_public_respond` | mismo token, `FOR UPDATE`, mismos chequeos que la lectura, sólo enviado (SEC-55), no vencido | hash (SEC-53) | `{status}`; audita | no (SEC-34) | — |

## IP del cliente para límites (SEC-51 · ADR-216)

| Dónde corre | Cabecera confiable | Por qué | Nunca |
|---|---|---|---|
| RPC de PostgREST (`request.headers`) | `cf-connecting-ip`, validada como `inet` (`_public_request_ip()`) | La fija Cloudflare con la IP que abrió la conexión; un solo valor | `x-forwarded-for`: el gateway agrega su entrada al final y deja lo que mandó el cliente adelante |
| Edge Functions de Supabase | `cf-connecting-ip` (`trustedClientIp` en `_shared/requestGuard.ts`); sin ella, el limitador no cuenta la clave `unknown` | `x-forwarded-for` llega tal cual lo mandó quien llama | `x-forwarded-for` (ni la primera ni la última entrada), `x-real-ip` |
| Rutas de Next en Vercel | primer `x-forwarded-for` (`lib/api/ipRateLimit.ts`) | Vercel sobrescribe `x-forwarded-for` / `x-real-ip` y no reenvía las del cliente | copiar este helper a Supabase |

Sin cabecera confiable no hay tope por IP: se limita por token o por negocio (decisión de SEC-34).

## 15. Tablas service_role only (SEC-17 · ADR-269)

El advisor de Supabase `rls_enabled_no_policy` marca las tablas de `public` con RLS activa y sin policies. En este proyecto eso es **a propósito**: las tablas de abajo sólo las tocan Edge Functions, crons y RPC `SECURITY DEFINER` (con `service_role` o el dueño de la función). Para `anon` y `authenticated` quedan cerradas dos veces: sin grants en el Data API (SEC-07) y sin policies que dejen pasar filas.

**Decisión:** no se agregan policies "deny all" (`using (false)`) para callar el advisor; no suman protección y esconden la intención. Cada tabla lleva la marca `service_role only (RLS sin policy a propósito, SEC-17)` en su comentario (migración `20270208240000_sec17_tablas_service_role.sql`; si ya tenía comentario, la marca va al final) y figura en `supabase/security/service-role-tables.json` con grupo y motivo.

**Controles:**

- `tests/unit/sec17ServiceRoleTables.test.ts` (job `quality`): toda tabla con RLS y 0 policies en `grants.expected.json` está en la allowlist, sin grants para anon/authenticated, y la allowlist no tiene sobras.
- `tests/integration/sec17-service-role-tables.test.ts` (job `rls`): lo mismo contra el catálogo de la base local (privilegios de tabla y de columna, y la marca en el comentario).
- Una tabla nueva con RLS sin policy rompe CI hasta que se decide: entra a la allowlist (y a la migración que la crea, con `revoke all … from anon, authenticated` y el comentario con la marca) o lleva policies.

| Grupo | Por qué | Tablas |
|---|---|---|
| Secretos | Credenciales de terceros y de la plataforma; nunca salen por el Data API (la metadata sin secretos va por RPC) | `arca_certificates`, `arca_platform`, `delivery_channel_secrets`, `email_providers`, `geo_providers`, `ml_tokens`, `mp_token_broker_keys`, `nubceo_credentials`, `payment_secrets`, `platform_secrets`, `shipping_secrets`, `system_email_smtp`, `tenant_email_smtp` |
| Tokens y PIN | Hashes de tokens, PIN de supervisor, estados OAuth y tickets WSAA: sólo los compara el servidor | `account_override_tokens`, `account_supervisor_pins`, `api_access_tokens`, `arca_platform_tickets`, `arca_tickets`, `channel_tokens`, `ml_oauth_states`, `mp_oauth_states`, `quote_public_links`, `supervisor_auth_tokens`, `supervisor_notify_prefs`, `supervisor_one_time_pins`, `supervisor_pin_guard`, `supervisor_pin_methods`, `supervisor_pin_notices` |
| Rate limits e idempotencia | Contadores e intentos para frenar abuso; si el cliente los pudiera tocar, el límite no sirve | `api_idempotency_keys`, `api_rate_windows`, `card_payment_attempts`, `catalog_order_attempts`, `ml_rate_buckets`, `public_rate_windows` |
| Caches, configuración y consumo | Caches de integraciones y datos del addon de email; se leen por RPC que filtran por negocio | `arca_padron_cache`, `arca_padron_config`, `email_addon_settings`, `email_addon_tiers`, `email_addon_usage`, `geo_usage`, `geocode_cache` |
| Integraciones | Eventos de webhooks y el simulador de delivery | `delivery_channel_sim_orders`, `mp_webhook_events` |
| Auditoría | Cadena de hashes, anclas y tombstones: inmutables fuera del servidor | `audit_anchors`, `audit_chain_heads`, `audit_log_tombstones` |
| Operación | Panel interno y procesos de la plataforma; el staff lee por RPC con `internal_scope()` | `ops_alert_settings`, `ops_collector_state`, `ops_incident_alerts`, `ops_job_runs`, `platform_mrr_daily`, `platform_mrr_snapshots`, `school_courses`, `tenant_backups` |

Producción (2026-12-30, sólo lectura): 52 tablas en este estado, ninguna con grants para anon o authenticated; en el repo suman `ops_job_runs` (OPS-38) y `quote_public_links` (SEC-53), que llegan con la tanda.
