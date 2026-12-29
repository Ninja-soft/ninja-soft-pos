# Observabilidad — NinjaSoft POS

Cómo sabemos qué está pasando: logs, métricas, alertas y trazabilidad. Sin esto, un POS en producción es una bomba de tiempo.

## 1. Principios

1. **Si rompe en producción y nos enteramos por el cliente, fallamos.**
2. **Cada error tiene contexto suficiente para arreglarlo sin pedirle al cliente que reproduzca.**
3. **Las métricas se miden, no se intuyen.** "Va bien" no es una métrica.
4. **Los logs son útiles o no son.** No `console.log("aquí 1")`.

## 2. Capas de observabilidad

| Capa | Herramienta | Qué captura |
|---|---|---|
| Errores frontend | Sentry (Fase 4) | Excepciones JS, errores de render, errores no manejados. |
| Performance frontend | Vercel Analytics + Sentry | Core Web Vitals, transacciones. |
| Logs server-side | Vercel logs + Supabase logs | Requests, errores de SSR, Edge Functions. |
| Logs estructurados | Pino / Winston en Edge Functions | Eventos de negocio. |
| Métricas custom | Tabla `metrics` + dashboard interno | Ventas/hora, tiempo de cobro, etc. |
| Audit log | Tabla `audit_logs` | Quién hizo qué, cuándo. |
| Uptime | UptimeRobot o similar | Salud de endpoints públicos. |

## 3. Logs estructurados

Todo log en Edge Functions es JSON con campos consistentes:

```typescript
log.info({
  event: 'sale_created',
  tenant_id: tenantId,
  user_id: userId,
  sale_id: saleId,
  total: total,
  duration_ms: durationMs,
  request_id: requestId,
})
```

### 3.1 Niveles
- `error`: algo falló y requiere atención.
- `warn`: algo inesperado pero recuperado.
- `info`: evento de negocio importante.
- `debug`: solo en desarrollo.

### 3.2 Campos obligatorios
- `timestamp` (auto).
- `level`.
- `event` (qué pasó).
- `tenant_id` cuando aplica.
- `user_id` cuando aplica.
- `request_id` (correlación con request HTTP).

### 3.3 Lo que NO se loggea
- Contraseñas (obvio).
- Tokens, JWTs, claves.
- Datos de tarjetas (no los manejamos, igual).
- CUITs completos en logs no críticos (truncar a últimos 4).
- Datos sensibles de clientes finales sin necesidad operativa.

## 4. Errores en frontend

### 4.0 Hoy (F1.5, ADR-098)

- Error boundaries de Next: `app/error.tsx` (raíz), `app/(app)/error.tsx` (panel, el menú queda en pie), `app/internal/error.tsx` y `app/global-error.tsx` (si falla el layout raíz). Todos usan `components/errors/ErrorScreen.tsx`: mensaje humano según el tipo (versión nueva tras un deploy, sin conexión, genérico), "Probar de nuevo" o "Recargar" y el código (`digest`) para soporte. `app/not-found.tsx` para el 404.
- Reporte: `lib/errors/clientError.ts` manda por `sendBeacon` a `POST /api/client-error` (mismo origen, 8 KB, esquema cerrado, 20 por minuto por IP, una vez por error y 5 por carga de página). El servidor lo escribe como una línea JSON `event: "client_error"` en los logs de Vercel con boundary, tipo, mensaje, `digest`, path **sin query** y commit. Emails, JWT, tokens, CUIT y documentos se tachan en el cliente y otra vez en el servidor. No se guarda en la base.

### 4.1 Sentry setup (Fase 4)

```typescript
// app/sentry.ts
import * as Sentry from '@sentry/nextjs'

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.APP_ENV,
  tracesSampleRate: 0.1,
  replaysSessionSampleRate: 0.0,
  replaysOnErrorSampleRate: 1.0,
  beforeSend(event) {
    // Filtrar PII
    if (event.user?.email) {
      event.user.email = hash(event.user.email)
    }
    return event
  },
})
```

### 4.2 ErrorBoundary

Componente raíz envuelve la app en un boundary que reporta a Sentry y muestra UI amable.

```tsx
<ErrorBoundary fallback={<AppErrorScreen />}>
  <App />
</ErrorBoundary>
```

### 4.3 Errores manejados
Toda mutación con `useMutation` tiene `onError` que muestra toast + reporta a Sentry si es inesperado.

## 5. Métricas de negocio

Tabla `metrics_events` (append-only, particionada por mes):

```sql
create table metrics_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid,
  event_type text not null,
  payload jsonb,
  created_at timestamptz default now()
) partition by range (created_at);
```

### 5.1 Eventos clave (MVP)

| Event | Cuándo | Payload |
|---|---|---|
| `user_login` | Login exitoso | `{ method, device }` |
| `sale_started` | Apertura del POS | `{ store_id }` |
| `sale_completed` | Venta confirmada | `{ sale_id, total, items_count, duration_ms }` |
| `sale_voided` | Anulación | `{ sale_id, reason, voided_by }` |
| `cash_shift_opened` | Apertura de caja | `{ cash_register_id, opening_amount }` |
| `cash_shift_closed` | Cierre de caja | `{ shift_id, expected, actual, diff }` |
| `product_search` | Búsqueda de producto | `{ query, results_count, selected_index }` |
| `error_displayed` | Error visible al usuario | `{ error_code, page }` |

### 5.2 Dashboard interno

A partir de Fase 2, dashboard con:
- Tenants activos (DAU/MAU).
- Ventas totales por hora del día.
- Tiempo promedio de cobro.
- Tasa de error por endpoint.
- Latencia p50/p95/p99 de Edge Functions críticas.
- Salud de integraciones (AFIP, MP).

## 6. Alertas

### 6.1 Críticas (acción inmediata, 24/7)
- Error rate > 5% en Edge Functions de venta.
- Edge Function `create_sale` p95 > 2s.
- Cualquier alerta de seguridad (intentos de bypass de RLS).
- AFIP rechazos > 20% en 15 min.
- Supabase down.

### 6.2 Altas (horario hábil, < 4hs)
- Error rate > 2% en cualquier endpoint.
- Latencia p95 > 1s sostenida.
- Anulaciones > 10% del total de ventas (puede indicar bug).

### 6.3 Medias (próximo día hábil)
- Cobertura de tests bajó.
- Build time > 5 min.
- Bundle size aumentó > 10%.

### 6.4 Canales

El canal es **email al staff interno** (OPS-36, ADR-230), sobre los incidentes de `ops_incidents` (§9.4). Sin Slack ni PagerDuty por ahora (ADR-070).

- **Críticas:** email apenas el recolector las ve (job `ops-alerts`, cada 5 min), una por clave como mucho cada hora; con más de 3 a la vez, un solo resumen.
- **Altas:** resumen diario por email a las 9:00 (Argentina) de las abiertas sin reconocer.
- **Medias / bajas:** sólo en `/internal/ops`.
- Las de §6.1–6.3 que todavía no tienen señal en `ops_incidents` (latencia, error rate, rechazos de AFIP) siguen siendo objetivo.

## 7. Trazabilidad de un request

Cada request entrante (frontend → Edge Function) tiene un `request_id` UUID generado en el primer hop. Se propaga en:
- Header `X-Request-Id`.
- Logs de Vercel.
- Logs de Edge Function.
- Si hay llamada a AFIP/MP/etc, se incluye en el body o header.

Para investigar un incidente:
1. Cliente reporta error con código (mostrado en UI: "Error E1234. Contactá soporte.").
2. Buscamos en logs por `request_id` o `error_code`.
3. Reconstruimos la cadena completa en < 5 minutos.

## 8. Audit logs vs metrics events

| Característica | `audit_logs` | `metrics_events` |
|---|---|---|
| Propósito | Trazabilidad legal/seguridad | Análisis y métricas |
| Granularidad | Solo eventos importantes | Cualquier evento útil |
| Inmutabilidad | Absoluta | Pueden purgar después de N meses |
| Quién lo lee | Compliance, soporte, cliente | Producto, BI |
| Volumen | Bajo | Alto |

## 9. Health checks

### 9.1 Endpoint público (implementado, ADR-098)
`GET /api/health` (sin sesión; el middleware no lo redirige) responde liveness:

```json
{ "status": "ok", "service": "ninja-soft-pos", "version": "0.1.0", "env": "production", "commit": "abc1234", "time": "..." }
```

`GET /api/health?deep=1` suma `checks.supabase_auth` y `checks.supabase_db` (Auth y una lectura anónima por PostgREST, con la anon key y 3 s de timeout; el resultado se reutiliza 10 s por instancia). Si alguno falla responde **503** con `"status": "degraded"`. Es el que tiene que mirar el monitor de uptime. No expone secretos ni datos de negocio.

#### Bloque `ops` (crons y colas, OPS-32 · ADR-220)

`GET /api/health?deep=1&ops=1` con el header `x-health-token: <HEALTH_OPS_TOKEN>` suma `ops`. Sin la env, sin header o con un token distinto, la respuesta es la pública de arriba (sin `ops`).

```json
{ "status": "ok", "checks": { "supabase_auth": {…}, "supabase_db": {…} },
  "ops": { "ok": true, "status": 200, "ms": 40, "breaches": [],
           "counts": { "crons_failed_1h": 0, "crons_stale": 0, "crons_runs_1h": 530,
                       "arca_dead_letter": 0, "webhook_errors_1h": 0, "offline_pending_24h": 0 } } }
```

- Sale de la RPC `ops_health_summary()` (sólo `service_role`, la llama la ruta con `SUPABASE_SERVICE_ROLE_KEY`); el resultado se reutiliza 30 s por instancia. Sólo conteos: ni tenants, ni nombres de jobs, ni mensajes.
- `crons_*` miran las últimas 5000 corridas de `cron.job_run_details` por `runid` (~9 h); `crons_stale` = jobs `* * * * *` activos sin corrida en 10 minutos.
- Umbrales (≥ = `degraded`, 503, clave en `ops.breaches`): `crons_failed_1h` 3, `crons_stale` 1, `arca_dead_letter` 1, `webhook_errors_1h` 5, `offline_pending_24h` 1 (`OPS_THRESHOLDS` en `lib/health.ts`).
- `ops.error`: `not_configured` (falta la service key), `rpc_failed` (HTTP no 2xx, `ops.status`), `timeout` o `unreachable`.
- Para el monitor: un segundo chequeo de uptime con el header, cada 5 minutos, alerta si no es 200.

### 9.2 Checklist de monitoreo del piloto (manual hasta tener alertas)

**Configuración, una vez:**
- [x] Monitor de uptime externo contra `https://pos.soft.ninja/api/health?deep=1` cada 5 minutos (OPS-31, 2026-12-28): UptimeRobot plan Free, monitor "NinjaPOS · health", alerta por email a Lucas (dueño de la cuenta). El plan gratis no permite "avisar tras 2 fallas seguidas" (es pago); UptimeRobot igual confirma la caída desde otros centros de datos antes de avisar. La ruta responde 503 ante cualquier falla de Auth o de la base (también por timeout de 10 s), igual en GET y en HEAD, con `Cache-Control: no-store`.
- [ ] Monitor con el header `x-health-token` contra `https://pos.soft.ninja/api/health?deep=1&ops=1` cada 5 minutos (crons y colas, §9.1), alerta si no es 200.
- [x] Segundo monitor contra `https://pos.soft.ninja/login` (el front sirve aunque la API falle): "NinjaPOS · login", mismo plan y mismo contacto (OPS-31).
- [ ] En Vercel, guardar la búsqueda de logs `client_error` (errores del front reportados por los error boundaries). Vercel Logs no ofrece búsquedas guardadas en este plan: se busca a mano `client_error` en Logs (Functions, ruta `/api/client-error`). Los errores repetidos además abren un incidente `client_error` en `/internal/ops` (OPS-35).

**Todos los días del piloto (5 minutos):**
- [ ] Monitor de uptime sin caídas en las últimas 24 h.
- [ ] Logs de Vercel: `client_error` nuevos (agrupar por `path` y `digest`); 5xx de `/api/*`.
- [ ] Supabase → Edge Functions: errores de las funciones de cobro (`mp_*`, `getnet*`, `payway*`, `modo_webhook`, `nave_webhook`) y de `arca_wsfe`.
- [ ] Panel interno → Webhooks: eventos con error o sin procesar.
- [ ] Panel interno → Onboarding / ficha 360 del negocio piloto: errores recientes y salud.
- [ ] Ventas offline trabadas (Ventas sin conexión) y cobros en espera vencidos del negocio piloto.

**Automático cada noche (OPS-19, ADR-231):** `.github/workflows/nightly.yml` a las 09:00 UTC corre el healthcheck profundo, el smoke de piloto en el tenant QA (con `NIGHTLY_PROD_SMOKE=1` y los secrets cargados) y el drift prod/repo. Si algo falla abre el issue **"Nightly rojo"** (label `nightly`): revisarlo primero en el chequeo diario. Detalle en [`13-deployment.md`](./13-deployment.md) §6.2.

**Después de cada deploy:** [`13-deployment.md`](./13-deployment.md) §11.2.

### 9.3 Historial de pg_cron (`cron.job_run_details`, OPS-33, ADR-228)

pg_cron guarda una fila por corrida (~530 por hora, ~12.500 por día) y no la purga. El job `cron-history-retention` llama a `public.cron_history_purge()` cada 5 min de 05:03 a 08:58 UTC (02 a 06 h de Argentina) y conserva **14 días**:

- Cada llamada borra a lo sumo **5000** corridas, las de `runid` más bajo que arrancaron antes del corte, por rango de `runid` (índice pkey; la tabla no tiene índice por fecha y nunca se recorre entera). Si la más vieja ya está dentro de la retención, sale con una sola lectura de índice.
- Capacidad: 48 llamadas por noche, hasta 240k filas. El backlog inicial de prod (~785k filas de más de 14 días, desde 2026-06-08) se vacía solo en unas 4 noches; después cada noche borra ~12.500 en 3 llamadas.
- Purga a mano, si hiciera falta: `select public.cron_history_purge(interval '14 days', 5000);` (service_role), de a una llamada y de noche. La función acepta hasta 50.000 por llamada, pero más de 5000 en una transacción vuelve a concentrar IO y WAL (`statement_timeout` 30 s).
- El espacio liberado lo reutiliza Postgres (autovacuum); el archivo no se achica. Un `VACUUM FULL` / `pg_repack` para devolver los ~1,2 GB al disco es una decisión aparte (bloquea la tabla y escribe la tabla entera).
- `ops_health_summary()` (OPS-32) mira las últimas 5000 corridas por `runid`: con 14 días (~175k) siempre están.

Chequeo: `select runid, start_time from cron.job_run_details order by runid limit 1;` tiene que dar menos de 15 días cuando termine el backlog.

### 9.4 Incidentes de operación (`ops_incidents`, OPS-35, ADR-229)

Una fila por incidente **abierto** por `(source, key)`: el primer evento lo abre, los siguientes suben `count` y `last_seen`, y se resuelve solo (`resolved_at`) cuando la señal desaparece. Una recurrencia después de resuelto abre otro (`first_seen` nuevo). `sample` (≤ 500) pasa siempre por `ops_redact()`: sin emails, JWT, tokens, CUIT ni DNI.

| `source` / `key` | Señal | Severidad | Se resuelve |
|---|---|---|---|
| `cron` / `<jobname>` | corridas `failed` nuevas | high; critical con 3+ en una pasada | corrida `succeeded` posterior, o 24 h sin fallos |
| `cron` / `stale:<jobname>` | job activo de cada minuto sin corridas en 10 min | high | vuelve a correr |
| `webhook` / `<provider>` | 3+ errores en `webhook_events` en la pasada | high; critical con 10+ | 30 min sin errores |
| `arca` / `dead_letter` | comprobantes en dead-letter (`requiere_accion`) | high | cola en 0 |
| `client_error` / `<kind>:digest:<d>` o `<kind>:<name>@<path>` | el mismo error del front 5 veces en 10 min (por instancia) | medium | 24 h sin repetirse |
| `edge` / … | reservado para las Edges de cron (OPS-38, `withJobLog`) | | |

- **Recolector:** job `ops-collector` (`1-56/5 * * * *`) → `public.ops_collect_incidents()`. Sólo lecturas por índice: las últimas 300 corridas de `cron.job_run_details` por `runid`, `webhook_events` por `created_at`, `fiscal_documents` por el índice parcial de dead-letter. `statement_timeout` 5 s y advisory lock. Devuelve un resumen (`crons_failed`, `crons_stale`, `webhook_errors`, `arca_dead_letter`, `resolved`).
- **Escribir desde otro lado** (Edges, server): `select public.ops_incident_upsert(source, key, severity, sample, tenant, count, seen_at)` con service role. La severidad sólo sube; si sube, se borra el reconocimiento.
- **Leer:** staff desde el panel interno (`internal_scope()`); en SQL, `select source, key, severity, count, first_seen, last_seen, sample from ops_incidents where resolved_at is null and deleted_at is null order by last_seen desc;`.
- **Front:** `/api/client-error` llama al upsert con `SUPABASE_SERVICE_ROLE_KEY` (server-only; sin la env queda dormido), con un tope de 20 upserts por instancia cada 10 min. La clave usa el digest (si es alfanumérico) o el nombre + path sin ids (`:id`); la muestra no lleva el mensaje.
- **Panel:** `/internal/ops` lista los incidentes (filtros por fuente, severidad y estado: abiertos, sin reconocer, todos de los últimos 7 días). "Reconocer" llama a `ops_incident_ack(id)` (staff no support desde el panel, `internal_scope()`; escribe `audit_logs` con `ops_incident_acknowledged`, tenant NULL) y deja de avisar. Si después escala de severidad, el reconocimiento se borra y vuelve a avisar.

#### 9.4.1 Alertas por email (OPS-36, ADR-230)

- **Job `ops-alerts`** (`2-57/5 * * * *`, un minuto después del recolector) → `public.ops_alerts_run()`. SQL puro: encola en `system_emails` (kind `system`) con `enqueue_system_email`; los manda `process_pending_emails` (job `dispatch-system-emails`, cada 5 min) con la cadena de proveedores de siempre. Advisory lock y `statement_timeout` 5 s.
- **Qué avisa:** incidentes `critical` abiertos y sin reconocer de los que todavía no se avisó (`ops_incident_alerts` por `incident_id`): uno nuevo, uno reabierto (fila nueva) o uno que escaló de high a critical.
- **Throttle:** como mucho un aviso por `(source, key)` cada **60 min** (un incidente que se resuelve y reabre en loop queda pendiente y avisa cuando pasa la hora). **Más de 3** en la misma pasada: un solo email `ops_incident_digest` con la lista (hasta 20 filas).
- **Resumen diario:** entre las 9:00 y las 9:59 de Argentina, una vez por día, los `high` abiertos sin reconocer en un `ops_incident_digest`.
- **Destinatarios:** los elegidos en `/internal/ops` → "Alertas por email" (`ops_alert_settings.recipient_user_ids`, hasta 20, sólo usuarios `is_internal`; guarda `ops_alert_settings_save` con auditoría `ops_alert_recipients_saved`). Si no queda ningún elegido vigente (dejó de ser staff o tiene ban), van a los `super_admin`. Nunca a un negocio. Sin destinatarios, el job sale con `skipped: no_recipients`.
- **Plantillas:** `ops_incident_alert` y `ops_incident_digest` en `system_email_templates`, editables en `/internal/emails`. Las variables llegan escapadas (`_ops_html`); la muestra ya viene sin PII (`ops_redact`).
- **Qué se avisó:** `select kind, source, key, recipients, created_at from ops_incident_alerts order by created_at desc limit 50;` (se purga a los 30 días), y en `system_emails` los asuntos `Incidente crítico: …` / `… incidentes críticos …` / `Resumen diario: …`.
- **Prueba en prod:** `select public.ops_incident_upsert('edge', 'ops-test', 'critical', 'prueba OPS-36');` y esperar la pasada de `ops-alerts` (o `select public.ops_alerts_run();`): 1 email por destinatario en `system_emails`; otra pasada a los 10 min no encola otro. Después, reconocerlo en `/internal/ops`.

## 10. Performance budgets

| Métrica | Budget | Alerta si |
|---|---|---|
| LCP (POS) | < 1.5s | p95 > 2s |
| FID | < 100ms | p95 > 200ms |
| CLS | < 0.1 | p95 > 0.2 |
| `create_sale` Edge Function | < 500ms | p95 > 1s |
| `submit_invoice_afip` | < 5s | p95 > 10s |
| TTFB (admin) | < 800ms | p95 > 1.5s |

## 11. Investigación de incidentes

### 11.1 Workflow
1. **Detección.** Alerta o reporte.
2. **Triage.** Severidad y alcance.
3. **Mitigación.** Detener el sangrado (rollback, flag off, etc).
4. **Investigación.** Causa raíz.
5. **Resolución.** Fix definitivo.
6. **Post-mortem.** Documento en `docs/post-mortems/YYYY-MM-DD-<slug>.md`.
7. **Prevención.** Acción concreta para que no se repita.

### 11.2 Template de post-mortem
Ver [`docs/templates/post-mortem.md`](./templates/post-mortem.md).

Mínimo:
- Resumen.
- Timeline.
- Impacto (cuántos tenants, cuánto tiempo, qué se perdió).
- Causa raíz.
- Qué funcionó bien.
- Qué falló.
- Acciones de seguimiento con responsables y fechas.

## 12. Cultura

- **Blameless.** Los post-mortems analizan sistemas, no personas.
- **Compartir.** Incidentes resueltos se cuentan en daily/weekly.
- **Iterar.** Cada incidente genera al menos una mejora de proceso.

## 13. Roadmap de observabilidad

| Fase | Capacidad |
|---|---|
| F0 | Logs de Vercel y Supabase. Audit_logs. |
| F1 | Logs estructurados en Edge Functions. Health endpoint. |
| F2 | Métricas custom en tabla. Dashboard interno básico. |
| F3 | Sentry. Alertas a Slack. Health checks externos. |
| F4 | PagerDuty. Dashboards públicos para clientes Enterprise. Distributed tracing. |
| F5 | Forecasting de capacidad. Anomaly detection. |
