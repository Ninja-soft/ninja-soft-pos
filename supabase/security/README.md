# Grants del Data API

- `grants.prod.json`: foto de producción (sólo lectura) de los privilegios de `anon` y `authenticated` sobre cada tabla, vista y función de `public`, más RLS, cantidad de policies, SECURITY DEFINER y `search_path`. Se regenera con `pnpm security:snapshot` (necesita `SUPABASE_ACCESS_TOKEN`) y se commitea.
- `grants.expected.json`: el **estado objetivo**. Arrancó igual a prod (SEC-06) y cada tarea de seguridad (SEC-07 a SEC-17) lo ajusta en su PR hacia lo correcto.
- `tests/integration/grants-parity.test.ts` compara la base local de CI contra el esperado y muestra el diff (tabla, rol, privilegio). Informativo hasta SEC-07; con `GRANTS_PARITY_STRICT=1` falla ante cualquier diferencia.

Codificación de privilegios de tablas: `s` SELECT, `i` INSERT, `u` UPDATE, `d` DELETE.

# Tablas públicas por diseño

- `anon-public-tables.json` (SEC-49c · ADR-211): tablas que anon lee a propósito por el Data API (hoy `plans` y `features`, para el alta sin sesión), con `ops` (sólo `select`), grupo y motivo. El barrido de superficie (`pnpm security:sweep`) reporta esas lecturas como `allowlisted` en vez de `medium`; `tests/unit/anonAllowlist.test.ts` exige RLS y SELECT de anon en `grants.expected.json` para cada una. Una tabla que anon no necesita no va acá: se le revoca el SELECT en una migración. Desde SEC-67 (ADR-238) anon no tiene SELECT en ninguna otra tabla de `public`: el mismo test exige que el SELECT de anon en `grants.expected.json` sea exactamente esta lista, y `tests/integration/rls-sec67-anon-select.test.ts` lo prueba con la anon key en el job `rls`.

# Auditoría de RPC internas

- `internal-audit-allowlist.json`: RPC `internal_*` VOLATILE que escriben sin auditar porque sólo tocan tablas temporales (son de lectura). `tests/unit/internalRpcAudit.test.ts` (SEC-42) lee la última definición de cada `internal_*` en `supabase/migrations/` y falla si una escribe (`insert`/`update`/`delete`/`merge`) sin referenciar `audit_logs`, `write_audit_log(` o un `*_audit(`. Corre en el job `quality`, sin base.

# Auditoría de Edges de plataforma

- `edge-audit-allowlist.json`: Edges con guard de staff o de cron (`is_internal`, `internal_level`, `X-Cron-Secret`, `rpc("internal_*")`) que escriben directo (`.from(t).insert/update/upsert/delete`) sin referenciar `audit_logs`, con motivo y la lista exacta de escrituras. `tests/unit/edgeAudit.test.ts` (SEC-33 · ADR-204) falla si una Edge nueva escribe sin auditar ni justificar, si cambia la lista de escrituras de una justificada o si queda una entrada vieja. Para auditar: `writeEdgeAudit(admin, edgeAuditRow({...}))` de `supabase/functions/_shared/edgeAudit.ts`. Corre en el job `quality`, sin base.

# Helpers `info` del barrido

- `sweep-info-functions.json` (SEC-49d · ADR-212): funciones SECURITY INVOKER que la fase 3 del barrido (ownerA con IDs del negocio B) reporta como `info` y no como `review` cuando responden con datos, por firma, con clase (`pure_formatter`: arma el resultado sólo con sus args; `invoker_rls_check`: lee con RLS del que llama) y motivo. `tests/unit/surfaceSweep.test.ts` exige que cada una exista en `grants.expected.json` con `secdef: false`; el barrido además ignora la entrada si la función es DEFINER. La marca de B siempre es `high`.

# Tablas service_role only

- `service-role-tables.json` (SEC-17 · ADR-269): tablas de `public` con RLS activa y sin policies a propósito (secretos, tokens, rate limits, caches, auditoría, operación), con grupo y motivo. `tests/unit/sec17ServiceRoleTables.test.ts` exige que sean exactamente las de `grants.expected.json` con RLS y 0 policies, sin grants para anon/authenticated; `tests/integration/sec17-service-role-tables.test.ts` lo mismo contra el catálogo local en el job `rls`. Tabla nueva en ese estado → entra acá o lleva policies; nunca una policy "deny all" para callar el advisor. Detalle en `docs/05-security.md` §15.
