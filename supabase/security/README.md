# Grants del Data API

- `grants.prod.json`: foto de producción (sólo lectura) de los privilegios de `anon` y `authenticated` sobre cada tabla, vista y función de `public`, más RLS, cantidad de policies, SECURITY DEFINER y `search_path`. Se regenera con `pnpm security:snapshot` (necesita `SUPABASE_ACCESS_TOKEN`) y se commitea.
- `grants.expected.json`: el **estado objetivo**. Arrancó igual a prod (SEC-06) y cada tarea de seguridad (SEC-07 a SEC-17) lo ajusta en su PR hacia lo correcto.
- `tests/integration/grants-parity.test.ts` compara la base local de CI contra el esperado y muestra el diff (tabla, rol, privilegio). Informativo hasta SEC-07; con `GRANTS_PARITY_STRICT=1` falla ante cualquier diferencia.

Codificación de privilegios de tablas: `s` SELECT, `i` INSERT, `u` UPDATE, `d` DELETE.

# Auditoría de RPC internas

- `internal-audit-allowlist.json`: RPC `internal_*` VOLATILE que escriben sin auditar porque sólo tocan tablas temporales (son de lectura). `tests/unit/internalRpcAudit.test.ts` (SEC-42) lee la última definición de cada `internal_*` en `supabase/migrations/` y falla si una escribe (`insert`/`update`/`delete`/`merge`) sin referenciar `audit_logs`, `write_audit_log(` o un `*_audit(`. Corre en el job `quality`, sin base.

# Auditoría de Edges de plataforma

- `edge-audit-allowlist.json`: Edges con guard de staff o de cron (`is_internal`, `internal_level`, `X-Cron-Secret`, `rpc("internal_*")`) que escriben directo (`.from(t).insert/update/upsert/delete`) sin referenciar `audit_logs`, con motivo y la lista exacta de escrituras. `tests/unit/edgeAudit.test.ts` (SEC-33 · ADR-204) falla si una Edge nueva escribe sin auditar ni justificar, si cambia la lista de escrituras de una justificada o si queda una entrada vieja. Para auditar: `writeEdgeAudit(admin, edgeAuditRow({...}))` de `supabase/functions/_shared/edgeAudit.ts`. Corre en el job `quality`, sin base.
