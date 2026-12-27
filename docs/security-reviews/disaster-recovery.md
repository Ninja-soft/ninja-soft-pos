# Disaster recovery

Plan base de recuperacion ante incidentes mayores. Se completa y prueba formalmente en Fase 3, antes de operar AFIP en produccion.

## Objetivos

- RTO: 4 horas.
- RPO: 1 hora.
- Prioridad 1: mantener integridad de ventas, caja, stock y comprobantes fiscales.
- Prioridad 2: recuperar acceso operativo para tenants afectados.

## Escenarios cubiertos

- [ ] Caida de frontend/Vercel.
- [ ] Caida o degradacion de Supabase.
- [ ] Migracion defectuosa.
- [ ] Edge Function critica rota.
- [ ] Perdida o corrupcion parcial de datos.
- [ ] Incidente de credenciales o secretos.
- [ ] AFIP/ARCA no disponible o con respuestas inconsistentes.

## Runbook minimo

1. Declarar severidad y responsable de incidente.
2. Congelar deploys no relacionados.
3. Confirmar alcance: tenants, ventas, comprobantes, caja, stock.
4. Aplicar mitigacion: rollback, feature flag off, forward fix o contingencia.
5. Validar recuperacion con smoke test operativo.
6. Comunicar estado a soporte/clientes afectados.
7. Completar post-mortem usando [`../templates/post-mortem.md`](../templates/post-mortem.md).

## Evidencia requerida

- Logs relevantes.
- Capturas de metricas.
- IDs de deploy/migracion.
- Tenants afectados.
- Ventas/comprobantes involucrados.
- Acciones manuales ejecutadas.

## Backup y restore (F1.5, ADR-098)

Procedimiento escrito para el piloto. **Simulacro automático desde el 2026-12-27** (OPS-29, ADR-227; §Simulacro mensual en CI): dump y restore de la base local con el seed demo, verificado. **Falta el restore real de un dump de producción** (OPS-30: plan, retención, PITR y tiempos con datos reales). Registrar cada prueba en `docs/security-reviews/restore-AAAA-MM-DD.md` con tiempos, conteos y problemas; la primera es [`restore-2026-12-27.md`](restore-2026-12-27.md).

### Qué backups hay

1. **Nativos de Supabase** (Dashboard → Database → Backups): diarios, con la retención del plan. Con **PITR** (add-on) se puede volver a cualquier minuto y el RPO es el de §Objetivos; sin PITR el RPO real es de hasta 24 horas. Antes del piloto: confirmar plan, retención y si hay PITR, y anotarlo acá.
2. **Dump lógico propio** (independiente de Supabase, para el restore de prueba y antes de migraciones que tocan datos). Con la CLI (necesita Docker) o con `pg_dump` y la cadena de conexión del **session pooler** (Dashboard → Connect), nunca commiteada:

   ```bash
   # CLI (Docker)
   supabase db dump --linked -f roles.sql --role-only
   supabase db dump --linked -f schema.sql
   supabase db dump --linked -f data.sql --use-copy --data-only
   # o pg_dump directo (sin Docker)
   pg_dump "$DATABASE_URL" --no-owner --no-privileges -Fc -f ninjasoft-$(date +%F).dump
   ```

   Guardar cifrado fuera del repo (contiene datos de clientes). Storage (fotos, certificados) no entra en el dump: se respalda aparte si hace falta.

### Restore de prueba (entorno descartable)

1. Crear un proyecto Supabase nuevo y vacío (o `supabase start` local).
2. Restaurar en orden, con los triggers apagados durante la carga de datos:

   ```bash
   psql "$RESTORE_URL" -f roles.sql
   psql "$RESTORE_URL" -f schema.sql
   psql "$RESTORE_URL" -c "set session_replication_role = replica" -f data.sql
   ```

   (Con el `.dump` de `pg_dump`: `pg_restore --no-owner --no-privileges -d "$RESTORE_URL" ninjasoft-AAAA-MM-DD.dump`.)
3. **Verificar estructura:** `SUPABASE_PROJECT_REF=<ref restaurado> node --env-file=.env.local scripts/deploy-check.mjs --remote` muestra la misma última migración que producción y 0 pendientes (las Edge saldrán como `R3` no desplegadas: es esperable).
4. **Verificar datos:** los mismos conteos en origen y restaurado.

   ```sql
   select 'tenants' t, count(*) n, max(created_at) from tenants
   union all select 'sales', count(*), max(created_at) from sales
   union all select 'payments', count(*), max(created_at) from payments
   union all select 'cash_shifts', count(*), max(opened_at) from cash_shifts
   union all select 'stock_movements', count(*), max(created_at) from stock_movements
   union all select 'audit_logs', count(*), max(created_at) from audit_logs;
   ```

   Y la cadena de auditoría de un negocio con `audit_chain_verify('<tenant>')` (ADR-083), llamada por REST con la service_role del restaurado (desde `psql` como `postgres` responde `forbidden`).
5. **Verificar RLS:** `pnpm test:rls` con `SUPABASE_TEST_URL` / `SUPABASE_TEST_ANON_KEY` / `SUPABASE_TEST_SERVICE_KEY` del restaurado (crea sus propios tenants).
6. **Verificar operación:** levantar el front contra el restaurado (`NEXT_PUBLIC_SUPABASE_*` del restaurado) y correr `pnpm test:smoke` con una sesión del tenant QA de ese proyecto.
7. Borrar el proyecto descartable y el dump de la máquina.

### Simulacro mensual en CI (OPS-29)

`.github/workflows/restore-drill.yml` corre el día 3 de cada mes, a mano (Actions → "Simulacro de restore" → Run workflow) y en los PR que tocan migraciones, el simulacro o el seed demo (~1,5 min). Usa **sólo** el Supabase local del runner con los datos de `supabase/seed-demo.sql`: nunca un dump ni credenciales de producción (el repo es público).

1. `supabase start` → `scripts/db/unschedule-prod-crons.mjs` → `scripts/seed-demo.mjs`.
2. `scripts/restore-drill.mjs` (por `docker exec` al contenedor local; no acepta URLs): `pg_dump -Fc` de `postgres`, `create database restore_drill` y `pg_restore` conservando dueños.
3. Compara origen contra restaurada y falla ante cualquier diferencia: errores de `pg_restore` (sólo se aceptan los de `pg_cron`, que vive únicamente en la base `postgres`), los conteos de §Restore de prueba paso 4, conteo y md5 de **todas** las tablas, la huella del esquema por objeto (funciones, policies, triggers, índices, constraints, RLS, grants, vistas, extensiones), `schema_migrations` + `deploy-check --applied` (0 pendientes), `audit_chain_verify` de cada negocio y RLS en acción (dueña demo, usuario ajeno y anon con `set local role` y `request.jwt.claims`).
4. Tiempos y resultado en el resumen del job y en el artefacto `restore-drill` (90 días). Localmente, con Docker: `pnpm db:start && pnpm db:seed:demo && node scripts/restore-drill.mjs` (`--keep` deja `restore_drill` para inspeccionarla).

Lo que el simulacro **no** cubre y hay que hacer a mano en un restore real: PITR y retención del plan (OPS-30); archivos de Storage (sólo viaja `storage.objects`); `ALTER DATABASE … SET` y las funciones de extensiones que Supabase ajusta después de instalarlas (el simulacro las lista como INFO); la clave de Vault de otro proyecto; los secretos de las Edge Functions y los jobs de `pg_cron` (re-crear y desprogramar los que apunten al proyecto viejo).

### Restore real (incidente)

Sólo con corrupción confirmada y decisión del responsable del incidente. Preferir PITR al minuto anterior al problema. Antes de restaurar: congelar deploys, sacar un dump del estado actual (para recuperar lo escrito después del punto de restore) y avisar a los negocios afectados. Después: §Runbook mínimo, pasos 5 a 7.

## Prueba semestral

- [~] Restaurar backup en entorno descartable. *Simulacro mensual en CI con datos del seed (OPS-29); falta con un dump de prod (OPS-30).*
- [ ] Ejecutar smoke test POS/caja/reportes.
- [ ] Verificar RLS y aislamiento multi-tenant.
- [ ] Verificar cola fiscal y ventas pendientes si aplica.
- [ ] Registrar resultado en esta carpeta.
