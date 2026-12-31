# Deployment — NinjaSoft POS

Cómo se despliega el sistema, qué entornos existen, cómo se promociona código a producción y cómo se hace rollback.

> **Estado real (2026-12-30, ADR-098 · OPS-14).** Hoy no hay staging ni previews de Vercel: hay local, CI (Supabase local efímero) y producción. Las migraciones se aplican a mano (MCP de Supabase o CLI, §4.2) y las Edge Functions con la CLI. Lo que sigue describe ese flujo y el checklist verificable que lo protege (§11). El staging de §1 queda como objetivo (depende de contratar un segundo proyecto Supabase).

## 1. Entornos

| Entorno | URL | Branch | Supabase | Datos |
|---|---|---|---|---|
| **Local** | `localhost:3000` | feature/* | Local (Docker, `pnpm db:start`) | Seed dev. |
| **CI** | — (build local en el runner) | todo PR y push a `main` | Local efímero (`supabase start` en CI) | Seed + tenant QA local (`seed-e2e.sql`). |
| **Preview** *(desactivado)* | — | ninguna (`vercel.json` sólo despliega `main`) | Pegaría contra **producción** | — |
| **Production** | `https://pos.soft.ninja` | `main` (auto) | Proyecto `hrkditzrsavehnhngakb` | Datos reales de clientes. |
| **Staging** *(objetivo, §1.1)* | `staging.*` | `develop` | Proyecto staging (a crear; `scripts/staging-bootstrap.mjs`) | Seed base + demo. |

**Previews apagados (OPS-14).** `vercel.json` tiene `"git": {"deploymentEnabled": {"**": false, "main": true}}`: Vercel sólo despliega `main`, ningún PR ni rama tiene URL de preview. El motivo: sin staging, un preview usaría las variables de producción y pegaría contra la base real. Siguen apagados hasta que exista el staging (OPS-41); cómo volver a prenderlos está en §1.1.

**Regla mientras no haya staging:** los E2E de PR corren en CI contra un build local + Supabase local (§6); lo que se pruebe a mano o con E2E contra producción va en el **tenant QA** (el suite E2E aborta si la sesión es de otro negocio). Una migración se valida con la suite RLS de CI (Supabase local con todas las migraciones) antes de aplicarla.

### 1.1 Staging (OPS-40, preparado, sin crear)

**Estado:** el proyecto staging **no existe**. Está listo el script que lo arma desde cero (`scripts/staging-bootstrap.mjs`) y este procedimiento; crear el proyecto (y pagarlo) lo decide Lucas.

#### Costo estimado — *a confirmar por Lucas*

| Ítem | Estimado | Nota |
|---|---|---|
| Proyecto Supabase staging en la misma organización (Pro) | ~US$ 10/mes | Compute Micro adicional; los créditos de compute de la org pueden cubrir parte. |
| Alternativa: proyecto en una organización Free aparte | US$ 0 | Se pausa tras 7 días sin uso, 500 MB de base, sin backups. Alcanza para QA manual. |
| Vercel (previews contra staging) | US$ 0 adicional | Los previews entran en el plan actual; sólo cuenta el tiempo de build. |

Los precios son de referencia y cambian: verificar en la página de precios de Supabase antes de crear el proyecto.

#### Variables de Vercel con staging

| Variable | Production | Preview (con staging) |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | URL de prod | `https://<ref-staging>.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | anon de prod | anon de **staging** |
| `SUPABASE_SERVICE_ROLE_KEY` | prod (server only) | **staging** (server only) |
| `APP_ENV` | `production` | `preview` |
| `RESEND_API_KEY` | prod | una key de pruebas o vacía (que staging no mande mails a clientes) |
| `HEALTH_OPS_TOKEN` | al azar (server only) | — |

- **Nunca** una service_role (ni la de staging) en una variable `NEXT_PUBLIC_*`: todo lo `NEXT_PUBLIC_*` termina en el bundle del navegador.
- Las variables de Preview se cargan con el scope **Preview** de Vercel (Settings → Environment Variables), no en Production. Una vez cargadas, ningún preview vuelve a pegar contra la base de prod y la regla del tenant QA de §1 deja de aplicar a los previews.

#### Volver a habilitar los previews

Hoy `vercel.json` sólo despliega `main` (`"git": {"deploymentEnabled": {"**": false, "main": true}}`). Para tener previews contra staging, **después** de cargar las variables de Preview de arriba (si no, el preview pega contra prod), hay que cambiar ese bloque en un PR propio, por ejemplo a `{"main": true, "tanda/**": true, "feature/**": true}` o sacar la línea `"**": false` para todas las ramas. Este paso no está aplicado: `vercel.json` y `next.config.mjs` no se tocan en OPS-40.

#### Checklist para correr el script

1. Crear el proyecto staging en el dashboard de Supabase (en la misma región que prod) y anotar el ref (20 letras) y la contraseña de la base.
2. Dry-run (por defecto; no ejecuta nada, sólo imprime los pasos y los secrets):
   ```bash
   node scripts/staging-bootstrap.mjs --project-ref=<ref-staging>
   ```
   Se niega si el ref es el de prod (`hrkditzrsavehnhngakb`), si falta o si no tiene la forma de un ref.
3. Exportar en la terminal (nunca en el repo ni en `.env*` commiteados): `SUPABASE_ACCESS_TOKEN` (de la cuenta dueña del proyecto staging), `SUPABASE_DB_PASSWORD` (la usa `supabase link`/`db push`) y `STAGING_DB_URL` (connection string del proyecto staging; el script verifica que el host sea el del ref y no el de prod, y nunca la imprime). Hace falta `psql` en el PATH.
4. Ejecutar:
   ```bash
   node scripts/staging-bootstrap.mjs --project-ref=<ref-staging> --execute
   ```
   Pasos: `supabase link` → control de que `supabase/.temp/project-ref` quedó en staging → `supabase db push --linked` → desprograma los pg_cron que llaman a una Edge o nombran el host de prod (mismo SQL que `scripts/db/unschedule-prod-crons.mjs`; varias migraciones traen la URL de prod fija) → `supabase/seed.sql` → `supabase/seed-demo.sql` (negocio "Demo Kiosco"; sus usuarios tienen una contraseña fija y pública: cambiarla si el staging queda expuesto) → `supabase functions deploy` de cada carpeta de `supabase/functions/` con `index.ts` (sin `_shared`), con `--no-verify-jwt` sólo en las públicas de `[functions.*]` de `config.toml`. Corta en el primer error.
5. Cargar los secrets de Edge que lista el script (sólo nombres, sacados de `Deno.env.get(...)`) con valores **de staging / sandbox**, nunca los de prod: `npx supabase secrets set --project-ref <ref-staging> NOMBRE=valor`. `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` y `SUPABASE_ANON_KEY` los provee Supabase. Revisar a mano los archivos que el script marca con `Deno.env.toObject()` (leen variables opcionales, p. ej. endpoints de ARCA).
6. **Re-linkear** el repo local si después se va a trabajar contra prod (`supabase link` queda apuntando a staging).
7. Verificar: `SUPABASE_PROJECT_REF=<ref-staging> node scripts/deploy-check.mjs --remote` (con el `SUPABASE_ACCESS_TOKEN` de staging), `pnpm test:smoke` contra un preview con las variables de staging, login con `owner@demo.ninjasoft.local`.
8. Cargar las variables de Preview en Vercel (tabla de arriba) y, en un PR aparte, habilitar los previews en `vercel.json`.

Los crons que llaman a Edge quedan desprogramados en staging; reprogramarlos con la URL de staging es un paso aparte (no lo hace el script).

## 2. Pipeline

```
rama → PR
   │
   ▼
[CI] quality: lint + typecheck + deploy-check + test + build
[CI] rls: Supabase local con TODAS las migraciones + suite de aislamiento
[CI] e2e-smoke (+ e2e-full si el PR toca app/supabase/e2e): build local, sin prod
   │  ✅   (sin preview de Vercel: apagados, §1)
   │
   ▼
[Review] aprobación
   │
   ▼
Merge a main
   │
   ▼
Deploy de BASE (manual, §4): migraciones en orden → Edge Functions
   │
   ▼
[Vercel] deploy del front a producción (automático al mergear)
   │
   ▼
Post-deploy (§11.2): healthcheck profundo + smoke de piloto en el tenant QA
```

**Orden obligatorio:** migraciones → Edge Functions → front. Cada ADR dice si el front tolera la base vieja; si no la tolera, la migración se aplica **antes** del merge.

## 3. Vercel: configuración

### 3.1 Project settings
- Framework: Next.js.
- Node version: 20.x.
- Install command: `pnpm install --frozen-lockfile`.
- Build command: `pnpm build` (= `next build && node scripts/build-check.mjs`, ver §3.1.1).
- Output directory: `.next`.
- Root directory: `/`.

### 3.1.1 Memoria del build y chequeo de `BUILD_ID` (OPS-55)

- **El problema.** El chequeo de tipos de `next build` corre en un proceso hijo (jest-worker de Next 14.2). Con el heap por defecto de Node 20 (~2 GB en una máquina de 7-8 GB) el proyecto entero no entra y ese hijo muere por OOM. En Linux V8 aborta con `SIGABRT`, el hijo sale con código `null`, y el jest-worker que trae Next lo trata como cierre normal: no rechaza la llamada pendiente, el proceso padre se queda sin nada que hacer y **`next build` termina con código 0 sin haber escrito el build**. En Windows el hijo sale con 134 y ahí sí falla. Reproducido con el jest-worker de Next en Node 20 Linux (WSL): el padre sale 0 después del `FATAL ERROR ... heap out of memory`.
- **La defensa.** El script `build` de `package.json` encadena `node scripts/build-check.mjs`, que sale 1 si no existe `.next/BUILD_ID` (o está vacío). Va en el propio script y no en un `postbuild` porque pnpm 9 no corre `pre`/`post` scripts salvo con `enable-pre-post-scripts`; con `&&` corre igual en CI, en Vercel (Build command `pnpm build`) y en local. No se usa `typescript.ignoreBuildErrors`.
- **Heap explícito.** En CI los jobs `quality` y `e2e-smoke` corren el build con `NODE_OPTIONS=--max-old-space-size=6144` (igual que el typecheck). Local: si `pnpm build` falla por memoria, `NODE_OPTIONS=--max-old-space-size=8192 pnpm build`.
- **Vercel.** La máquina de build estándar de Vercel tiene 8 GB de RAM (4 vCPU); el heap que le queda a Node depende de cómo Vercel arme el entorno y no se ve desde el repo. Al 2026-11-17 los últimos 40 deploys de producción figuran `success` en GitHub, así que hoy entra; desde OPS-55, si el chequeo de tipos se queda sin memoria el deploy falla con `build-check: next build terminó sin generar el build` en lugar de salir verde. **Si eso pasa** (paso manual de Lucas, no está aplicado): Vercel → Project → Settings → Environment Variables → `NODE_OPTIONS` = `--max-old-space-size=6144` en Production y Preview, y redeploy. No subirlo a más de ~6 GB: el resto de la memoria la usan webpack y los workers de páginas.

### 3.2 Branches
- Production branch: `main`.
- Auto-deploy preview: **disabled** desde `vercel.json` (`"**": false, "main": true`). No se cambia hasta que haya staging (§1, §1.1, OPS-41).
- Deploy hooks: disabled (todo va por git).

### 3.3 Environment variables

Hoy sólo importa la columna Production: con los previews apagados, el scope Preview de Vercel no se usa. Si se cargara algo ahí antes del staging sería prod; con staging va la matriz de §1.1.

| Variable | Production | Preview (sin uso hoy) |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | prod URL | prod URL (no hay staging) |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | prod anon | prod anon |
| `SUPABASE_SERVICE_ROLE_KEY` | prod (server only) | prod (server only) |
| `APP_ENV` | `production` | `preview` |
| `RESEND_API_KEY` | prod | prod |
| `HEALTH_OPS_TOKEN` | al azar, 32+ caracteres (server only) | — |

`HEALTH_OPS_TOKEN` (OPS-32 · ADR-220) activa el bloque `ops` de `/api/health?deep=1&ops=1` (header `x-health-token`); sin ella el bloque no existe. Usa `SUPABASE_SERVICE_ROLE_KEY` del server para llamar a `ops_health_summary()`.

`VERCEL_ENV` y `VERCEL_GIT_COMMIT_SHA` los pone Vercel: `/api/health` los informa (env y commit corto) para saber qué versión está viva.

### 3.4 Domains
- `pos.soft.ninja` → production (canónico; el alias `ninja-soft-pos.vercel.app` redirige con 308).
- `hooks.soft.ninja` → proxy de webhooks a las Edge Functions (`lib/hooks.ts`).

## 4. Supabase: base y Edge Functions

### 4.1 Proyectos

| Entorno | Proyecto Supabase |
|---|---|
| Local | Docker (`supabase start`) |
| Production | `hrkditzrsavehnhngakb` |

### 4.2 Migraciones

- Viven en `supabase/migrations/`, nombre `<14 dígitos>_<snake_case>.sql`. **Son inmutables una vez aplicadas:** un error se corrige con una migración nueva.
- Se aplican **en orden de timestamp**, no en orden de merge. Ramas paralelas generan migraciones con timestamp menor que otras ya mergeadas (CI lo avisa como `M5`): se aplican igual en orden de timestamp, después de verificar que no dependen de algo más nuevo.
- **Método usado desde v0.2.12:** `node scripts/db/apply-migrations-api.mjs supabase/migrations <archivos…>` con `SUPABASE_ACCESS_TOKEN` en el entorno (nunca se imprime). Aplica cada archivo por la Management API en una transacción que también inserta su fila en `schema_migrations` con la versión del archivo, saltea las ya registradas y se detiene en el primer error. No necesita `supabase link` ni la contraseña de la base (en la máquina de deploy no hay ninguna de las dos, así que `db push --linked` no corre ahí).
- Alternativas, sólo las que lista `docs/releases/vX.Y.Z.md` / `deploy-check --remote` como pendientes: con el MCP de Supabase (`apply_migration`, nombre = nombre del archivo sin `.sql`, y después el renombre de versión de §4.2.1) o con `supabase db push --linked` (si hay huecos, `--include-all`). `db push` es seguro desde la reconciliación del historial (SEC-02, §4.2.1; las tarjetas OPS-05/06 `migrations-reconcile` quedaron como duplicadas de SEC-01/SEC-02): antes aplicaba los 400+ archivos porque ninguna versión coincidía. El MCP guarda la hora de aplicación como versión: `deploy-check` empareja por versión **o por nombre**.
- Nunca en un preview ni contra prod para "probar": se prueban en CI (`rls`, `restore-drill`, `e2e-*`) sobre Supabase local.
- Antes de aplicar: `node --env-file=.env.local scripts/deploy-check.mjs --remote` (o `--applied=<archivo>` con la salida de `list_migrations`) imprime **la última aplicada y todas las pendientes en orden**, marca huecos (`M3`) y sentencias destructivas (`W1`). Ver §11.

### 4.2.1 Historial de migraciones

**Estado (2026-11-17, SEC-02 · ADR-183): el historial de prod es igual al repo.** `schema_migrations` tiene una fila por archivo de `supabase/migrations/` con la versión del archivo (466 al hacer el repair) y `deploy-check --applied` da 0 pendientes. El historial viejo (200 filas con la hora de aplicación del MCP y su `statements`) quedó en `supabase_migrations.schema_migrations_bak_20261117`; no se borra.

**Regla desde el repair:** el MCP `apply_migration` registra la hora de aplicación como versión. Después de aplicar una migración con él, en el mismo paso, se renombra esa fila a la versión del archivo:

```sql
update supabase_migrations.schema_migrations
   set version = '<versión del archivo>'
 where version = '<versión que dejó el MCP>' and name = '<nombre del archivo>';
```

Así el historial sigue igual al repo y `supabase db push` / `deploy-check --applied` no ven pendientes falsos. Antes del repair el historial se llenó sólo con el MCP, así que ninguna versión coincidía con un archivo y las migraciones aplicadas por SQL directo después del 14-06-2026 no tenían fila.

`scripts/migration-repair-plan.mjs` arma el plan para dejar el historial igual al repo (el repo es la fuente de verdad: toda fila remota sin archivo queda `reverted` y todo archivo con evidencia en el historial queda `applied`). Los archivos **sin ninguna fila remota** quedan fuera del plan salvo con `--include-unverified`: marcarlos `applied` sin que estén en la base haría que `db push` los saltee para siempre, así que antes se verifica su contenido en la base (SEC-02). No toca la base:

```bash
# applied.json = salida de list_migrations (MCP) o "version nombre" por línea
node scripts/migration-repair-plan.mjs --applied=applied.json --out=repair/
# después de verificar los archivos de repair/repair-unverified.txt contra la base:
node scripts/migration-repair-plan.mjs --applied=applied.json --include-unverified --backup=schema_migrations_bak_AAAAMMDD --out=repair/
```

- Cruza cada fila remota con un archivo **por nombre** (sacando el prefijo `\d{14}_` que tienen algunos nombres), con una tabla de fusiones conocidas (`delivery_orders` ⇐ `delivery_orders_p1..p4`, `service_packs` ⇐ `service_packs_*`, segundas partes como `product_modifiers_create_sale`) y las huérfanas `verify_*_file(s)_parse`. Sale con código 1 si queda alguna fila remota desconocida: hay que mirarla antes del repair.
- Escribe `repair-reverted.txt`, `repair-applied.txt`, `repair-unverified.txt`, `repair-commands.sh` (`supabase migration repair` en tandas de 50, con `set -euo pipefail`) y `repair.sql`: una transacción que primero copia la tabla a `--backup` (la columna `statements` de las filas viejas es la única copia de algunas migraciones que nunca se commitearon, ADR-098), borra, inserta con un insert común (una colisión aborta todo) y controla el conteo final.
- Lista también 3 filas remotas extra sin archivo propio (`onboarding_status_v2`, `owner_subscription`, `gate_payment_methods`): no bloquean, pero hay que mirar su `statements` en el backup.

### 4.3 Edge Functions

```bash
# Una función (el verify_jwt sale de supabase/config.toml)
npx supabase functions deploy <nombre> --project-ref hrkditzrsavehnhngakb
```

- **Públicas (`verify_jwt = false`)**: exactamente las 24 de `[functions.*]` en `supabase/config.toml` (webhooks de procesadores, checkouts propios, `mp_oauth_callback`, `send_password_recovery`). `supabase functions deploy` lee esa sección, así que **no hace falta `--no-verify-jwt`** y un deploy de todas no deja un webhook pidiendo JWT. CI valida que la lista del config, la de `scripts/deploy-check.mjs` y el encabezado de cada función coincidan; `--remote` compara además con lo desplegado (`R1`, `R2`).
- Las públicas leen el cuerpo con `readJsonLimited` (64 KB) de `_shared/requestGuard.ts`; los checkouts y el recupero de contraseña tienen además un tope por IP (best-effort por isolate).
- Una función que cambia `_shared/` obliga a redesplegar todas las que lo importan (cada ADR lo lista).

## 5. Scripts en `package.json`

| Script | Qué hace |
|---|---|
| `pnpm lint` / `typecheck` / `test` / `build` | Gate automático (CI `quality`). `build` falla si no quedó `.next/BUILD_ID` (§3.1.1). |
| `pnpm test:rls` | Suite de aislamiento multi-tenant (CI `rls`, Supabase local). |
| `pnpm test:e2e` | Playwright completo (ver `tests/e2e/README.md`). |
| `pnpm test:smoke` | Smoke de piloto: sesión, caja, venta en efectivo, ticket, anulación, cierre y reporte (§11.2). |
| `pnpm deploy:check` | Chequeo estático de migraciones y Edge públicas (§11.1). |
| `pnpm release:prepare` / `release:notes` | Versión del deploy: `package.json`, corte del CHANGELOG y registro `docs/releases/vX.Y.Z.md` con PRs, migraciones y Edges a aplicar; notas para el release de GitHub (§8). |
| `pnpm db:start` / `db:reset` / `db:types` | Supabase local y tipos. |

## 6. CI/CD: GitHub Actions

`.github/workflows/ci.yml`, en cada PR y push a `main`:

- **quality:** install → lint → **audit** (`pnpm audit --prod --audit-level=critical`, §6.3; hoy informativo) → roadmap progress → typecheck → **deploy check** (`scripts/deploy-check.mjs --base=origin/<rama base>`: nombres y timestamps de migraciones, migraciones existentes sin tocar, lista exacta de Edge públicas) → test → build (heap de 6 GB + chequeo de `BUILD_ID`, §3.1.1).
- **rls:** `supabase start` aplica todas las migraciones en orden y corre `pnpm test:rls`. Si falla, hay fuga entre tenants, una policy rota o una migración que no aplica desde cero: no mergear.
- **e2e-smoke:** Playwright (`pnpm test:e2e --project=chrome`) contra un build local con Supabase dummy (modo público): no habla con ningún Supabase real.
- **deps-report** (informativo, `continue-on-error`, §6.3): `pnpm audit --audit-level=high` (también devDependencies) y `node scripts/edge-deps-report.mjs` al resumen del job.
- **e2e-changes → e2e-full:** `e2e-changes` mira el diff del PR (`app/`, `components/`, `modules/`, `lib/`, `hooks/`, `types/`, `supabase/`, `tests/e2e/`, scripts de E2E/seed, config); si toca algo de eso (o en push a `main`), `e2e-full` corre la suite con sesión del owner QA contra un Supabase local (`seed-e2e.sql`, Edges mockeadas). Todavía no es check requerido.

Otros workflows: `restore-drill.yml` (job `restore-drill`: en PRs que tocan migraciones, seed demo o el simulacro, el día 3 de cada mes y a mano; dump y restore del Supabase local), `drift.yml` y `nightly.yml` (§6.1, §6.2, sólo desde `main`) y `ci-cli-canary.yml` (`rls-latest`, los lunes, no bloquea).

No hay previews de Vercel en los PR (§1): ningún check de Vercel aparece hasta el merge a `main`.

No hay deploy automático de base ni de Edge Functions: se hace a mano (§4) con el checklist de §11.

### 6.1 Drift nocturno prod/repo (SEC-04)

`.github/workflows/drift.yml` corre todos los días a las 09:00 UTC como job `prod-drift` de `nightly.yml` (§6.2; desde OPS-19 no tiene `schedule` propio) y a mano con *Run workflow*, `node scripts/deploy-check.mjs --remote --advisors` contra producción, sólo lectura:

- **Falla** ante errores: `M3` (migración del repo sin aplicar y más vieja que la última aplicada), `R1`/`R2` (Edge desplegada con un `verify_jwt` distinto de la lista pública), `A1` (un advisor de seguridad supera su umbral de `scripts/security-baseline.json`) o `A2` (SECURITY DEFINER ejecutable por anon fuera de `supabase/security/anon-allowlist.json`). Los avisos (`M4`, `W1`, `R3`, `A3`) quedan en el resumen sin cortar.
- Si falla, abre un issue con label `drift` o, si ya hay uno abierto, le agrega un comentario con el resumen. Cerrar el issue al corregir.
- **Salida pública mínima (SEC-68 · ADR-239).** El repo es público: el job corre con `--summary` y el log, el resumen y el issue llevan sólo una línea como `deploy-check: FAIL · errores: 2 · avisos: 1 · A1: 1, M3: 1, R3: 1, ADV-security: 40` (códigos y conteos, sin nombres de migraciones, Edge Functions, lints ni objetos). No se sube el detalle como artefacto (en un repo público los baja cualquiera con cuenta). **Para ver el detalle, el maintainer lo corre localmente**, con `SUPABASE_ACCESS_TOKEN` y `SUPABASE_PROJECT_REF` en `.env.local`: `node --env-file=.env.local scripts/deploy-check.mjs --remote --advisors` (o `pnpm deploy:check --remote --advisors` con esas env cargadas en la shell). No pegar esa salida en issues, PRs ni comentarios del repo.
- `--advisors` lee `GET /v1/projects/{ref}/advisors/security` (lints de Splinter: `name`, `title`, `level`, `metadata`) y cuenta por `name`. Umbrales hoy: `anon_security_definer_function_executable` ≤ 19 (la allowlist) y `function_search_path_mutable` = 0 y `extension_in_public` ≤ 2 (`pg_net` y `pg_trgm`, aceptadas en ADR-263) como error; `rls_disabled_in_public`, `policy_exists_rls_disabled` y `security_definer_view` = 0 como aviso hasta confirmar el valor de prod. Bajar un umbral al corregir; subirlo se justifica en el PR.

**Secrets (los carga un admin del repo, SEC-05):** GitHub → *Settings → Secrets and variables → Actions → New repository secret*:

| Secret | Valor |
|---|---|
| `SUPABASE_ACCESS_TOKEN` | Token personal de [supabase.com/dashboard/account/tokens](https://supabase.com/dashboard/account/tokens) de una cuenta con acceso al proyecto de prod (idealmente una cuenta de servicio). |
| `SUPABASE_PROJECT_REF` | Ref del proyecto de producción (el subdominio de `<ref>.supabase.co`). |

Con `gh`: `gh secret set SUPABASE_ACCESS_TOKEN` y `gh secret set SUPABASE_PROJECT_REF` (piden el valor por stdin). **Sin los secrets el job termina en verde con un `::warning::`** y no consulta nada. Para probarlo: *Actions → Drift prod/repo → Run workflow*.

### 6.2 Nightly contra producción (OPS-19, ADR-231)

`.github/workflows/nightly.yml` corre todos los días a las 09:00 UTC (06:00 ART) y a mano (*Actions → Nightly prod → Run workflow*). Como todo `schedule` de GitHub, corre desde `main`: empieza a correr solo cuando la tanda llega a `main`.

| Job | Qué hace | Contra prod | Se saltea si… |
|---|---|---|---|
| `prod-health` | `GET /api/health?deep=1` con 3 intentos; exige `200` y `"status":"ok"`. Con `HEALTH_OPS_TOKEN` suma `ops=1` y el header `x-health-token` (chequeo operativo de OPS-32). Al resumen sólo va el `ok` de cada chequeo. | Sólo lectura, público | Nunca (no necesita secrets). |
| `prod-smoke` | Sesión del owner QA con `scripts/e2e-session.mjs` (magic link admin + verify; no manda email) y `pnpm test:smoke --retries=0 --trace=off` contra `https://pos.soft.ninja`; al final cierra la sesión (`/auth/v1/logout`). | **Escribe en el tenant QA** (producto de prueba creado y dado de baja, turno abierto y cerrado, venta anulada). El global setup aborta si el JWT no es de `E2E_QA_TENANT_ID`. | Falta la variable `NIGHTLY_PROD_SMOKE=1` o algún secret. |
| `prod-drift` | `drift.yml` (§6.1) vía `workflow_call`. | Sólo lectura (Management API) | Faltan `SUPABASE_ACCESS_TOKEN` / `SUPABASE_PROJECT_REF`. |
| `nightly-report` | Si algún job falló, abre el issue **"Nightly rojo"** (label `nightly`) o le comenta la corrida. El drift además abre su issue `drift`. | — | Todo verde o salteado. |

**Sin secrets ni variable el workflow termina en verde:** `prod-health` corre, `prod-smoke` y `prod-drift` dejan un `::warning::` y no consultan nada.

**Reglas (repo público):** el service role sólo entra al paso "Sesión QA"; los tokens de la sesión se enmascaran (`::add-mask::`) antes de pasar a `$GITHUB_ENV`; nunca se suben artefactos (las trazas y el reporte de Playwright llevan las cookies de sesión); el smoke no reintenta en prod (mejor un nightly rojo que escribir dos veces). Lo vigila `tests/unit/nightlyWorkflow.test.ts`.

**Configuración (la hace Lucas, OPS-20):**

1. *Settings → Environments → New environment* `prod-smoke`. En *Deployment branches* elegir **Selected branches → `main`**: es **el control que importa**, porque `workflow_dispatch` lee el workflow de la rama elegida y una rama con un `nightly.yml` modificado podría leer el service role (el chequeo de `github.ref` del workflow es sólo una defensa extra). Los `PROD_*` van **sólo** en el environment, nunca como secrets del repo. No poner *Required reviewers*: frenarían la corrida nocturna hasta que alguien apruebe.
2. Secrets del environment `prod-smoke`:

   | Secret | Valor |
   |---|---|
   | `PROD_SUPABASE_URL` | `https://<ref>.supabase.co` de producción. |
   | `PROD_SERVICE_ROLE_KEY` | Service role de prod (sólo lo usa `e2e-session.mjs` para el magic link admin). |
   | `PROD_ANON_KEY` | Anon key de prod (verify del magic link y logout). |
   | `E2E_EMAIL` | Email del owner del tenant QA. |
   | `E2E_QA_TENANT_ID` | Id del tenant QA ("NinjaSoft QA"). |

3. Secrets del repo (*Secrets and variables → Actions*): `SUPABASE_ACCESS_TOKEN` y `SUPABASE_PROJECT_REF` (§6.1); opcional `HEALTH_OPS_TOKEN` (el mismo valor que la env de Vercel de OPS-32).
4. Variable del repo (*Variables → New repository variable*): `NIGHTLY_PROD_SMOKE` = `1` para prender el smoke. Para apagarlo sin tocar secrets, borrarla o ponerle `0`. Opcional `PROD_BASE_URL` si el dominio cambia.

**Prueba manual con secrets:** *Run workflow* desde `main`. Esperado: `prod-health` verde con `"status":"ok"` en el resumen; `prod-smoke` muestra `[e2e] sesión inyectada (…)` y los 2 tests del smoke en verde (`healthcheck responde sin sesión` y el recorrido completo) y `logout: HTTP 204`; `prod-drift` con la salida de `deploy-check --remote --advisors` y código 0. En el tenant QA queda un turno cerrado, una venta anulada y un producto `E2E-<run> smoke` dado de baja. Si `prod-smoke` falla con "la sesión no pertenece al tenant QA", `E2E_EMAIL` no es el owner del tenant QA o su `current_tenant_id` es otro.

### 6.3 Auditoría de dependencias y Dependabot (OPS-50)

**Gate de `quality`.** El paso *Audit (prod, critical)* corre `pnpm audit --prod --audit-level=critical` (sólo `dependencies`, lee el lockfile). La regla es que **bloquee**, pero hoy está con `continue-on-error: true`: al agregarlo (2026-12-30) había **3 críticas**, todas de `next@14.2.35` (RCE en el optimizador de imágenes con AVIF/SVG y en servidores Windows; arreglo en `next >= 15.5.28`, upgrade mayor). En total, `--prod` daba 3 critical / 29 high / 19 moderate / 2 low. Cuando `pnpm audit --prod --audit-level=critical` salga 0 (upgrade de Next o advisory resuelto), **sacar el `continue-on-error`** en el mismo PR. Una crítica nueva sin arreglo se acepta sólo con ADR y su `pnpm.auditConfig.ignoreCves` en `package.json` (el ignore va en el PR, con la justificación).

**Job `deps-report` (informativo).** `continue-on-error: true` en el job y en el audit: nunca pone el PR en rojo.

- `pnpm audit --audit-level=high`: todo el árbol, devDependencies incluidas (al agregarlo: 8 critical / 44 high; las críticas fuera de prod son de `vitest`/`vite`/`tinypool`/`cross-spawn`, sólo dev/test).
- `node scripts/edge-deps-report.mjs` (también `--json`): las Edge Functions no pasan por `package.json` ni por `pnpm audit`. El script recorre `supabase/functions/**` (código y `deno.json` / `import_map.json`; no los comentarios ni `deno.lock`), junta los imports `npm:`, `jsr:`, `https://esm.sh/` y `https://deno.land/`, los agrupa por paquete con conteo y archivos, marca los que se importan en más de una versión o sin versión fijada y muestra la versión del front si el paquete está en `package.json`. Va al resumen del job. Hoy: `@supabase/supabase-js` 2.47.10 en 85 archivos (front `^2.106.2`), `nodemailer` 6.9.16, `node-forge` 1.5.0, `pdf-lib` 1.17.1 (npm y esm.sh), `imagescript` 1.3.0 (deno.land) y `fflate` 0.8.2; ninguno en más de una versión. Subir supabase-js en las Edge es una tarea aparte (hay que redesplegar todas las Edge que lo importan).

**Dependabot** (`.github/dependabot.yml`):

- `npm` semanal (lunes 09:00 ART), hasta 5 PR abiertos: minor + patch juntos en un PR (`npm-minor-patch`); cada major llega en su propio PR.
- `github-actions` mensual, minor + patch agrupados.
- No toca las Edge (Deno no es un ecosistema de Dependabot): para eso está `edge-deps-report`.

**Quién mergea y a dónde (regla).** Dependabot abre los PR contra `main` (no puede apuntar a una tanda: cambia de nombre cada vez). **Nunca se mergean en `main`**: `main` sólo recibe el merge de una tanda cuando se despliega (§8, [`workflows/release-workflow.md`](./workflows/release-workflow.md)). El maintainer de la tanda en curso (hoy Lucas o el PM que la arma) los **retargetea a la tanda en curso** (`gh pr edit <n> --base tanda/<fecha>-<n>`) o los junta en un PR de la tanda (cherry-pick de los commits de lockfile; cerrar los de Dependabot con un comentario apuntando al PR). Pasan por el CI normal (`quality`, `rls`, `e2e-*`) como cualquier PR; los PR de Dependabot no ven los secrets de Actions del repo (sólo los de Dependabot, hoy ninguno). Un major (Next, React, supabase-js) no se mergea sin su tarjeta: se cierra el PR y se abre la tarea.

## 7. Rollback

### 7.1 Frontend (Vercel)
- Cada deploy queda guardado.
- Rollback: `Vercel dashboard → Deployments → <deploy anterior> → Promote to Production` (o `vercel rollback`).
- Tiempo: < 30 segundos.
- **Verificar:** `curl https://pos.soft.ninja/api/health` devuelve el `commit` del deploy promovido.

### 7.2 Edge Functions
- No tienen rollback automático.
- Patrón: `git checkout <sha anterior> -- supabase/functions/<fn> supabase/functions/_shared` y redeploy de esa función (el `verify_jwt` sale del config, no hay que recordarlo).
- **Verificar:** `deploy-check --remote` sin `R1`/`R2`, y el flujo afectado en el tenant QA.
- Tiempo: 2-5 minutos.

### 7.3 Migraciones de BD
- **Nunca rollback automático.** Las migraciones son append-only.
- Si una migración rompe algo:
  - Si es aditiva (tabla, columna, función nueva): el front anterior la ignora; se hace rollback del front y se corrige con una migración nueva.
  - Si recrea una función: migración de compensación que copia la definición **anterior** (la del archivo previo que la definía) y se aplica.
  - Si es destructiva: necesita plan de datos escrito en el ADR **antes** de aplicarla (`deploy-check` la marca `W1`).
- **Verificar:** `deploy-check --remote` sin `M3` y `pnpm test:smoke` en el tenant QA.

### 7.4 Datos
- Restore desde backup: ver [`security-reviews/disaster-recovery.md`](./security-reviews/disaster-recovery.md) §Backup y restore.
- **No es trivial.** Implica downtime y pérdida de lo escrito después del backup.
- Solo en caso de corrupción de datos confirmada.

## 8. Releases y versionado

- Versionamos siguiendo [SemVer](https://semver.org/): `MAJOR.MINOR.PATCH`.
- `MAJOR`: breaking change para clientes (cambio de API pública).
- `MINOR`: nuevas features.
- `PATCH`: fixes.
- **Una versión PATCH por cada deploy de tanda** desde `0.2.0` (OPS-53 · ADR-193): `pnpm release:prepare --version X.Y.Z` en un PR a la tanda, tag anotado `vX.Y.Z` sobre el merge commit después de que Vercel despliega bien y release de GitHub con `pnpm release:notes`. Flujo completo en [`workflows/release-workflow.md`](./workflows/release-workflow.md).
- `docs/releases/vX.Y.Z.md` es el registro de lo que aplicó cada deploy: PRs, migraciones (*aplicada en prod*) y Edge Functions (*desplegada*, incluidas las que cambian sólo por un `_shared/`).
- `CHANGELOG.md` se actualiza en cada PR (en `[Unreleased]`).

## 9. Monitoreo post-deploy

Ver [`14-observability.md`](./14-observability.md) §Checklist de monitoreo del piloto. Resumen: `/api/health?deep=1` en un monitor de uptime, errores del front en los logs de Vercel (`event: "client_error"`), logs de Edge Functions en Supabase y una venta de prueba en el tenant QA.

## 10. Maintenance windows

- Planificadas: domingos 04:00-06:00 ART. Comunicar a clientes 7 días antes.
- Emergencia: lo más rápido posible. Comunicar inmediatamente.

## 11. Checklist de deploy (verificable)

Copiar en el PR o en el hilo del deploy y tildar con la salida de cada comando.

### 11.1 Antes de aplicar

- [ ] CI verde en el PR (`quality` y `rls`).
- [ ] `node scripts/deploy-check.mjs --base=origin/main` sin errores; los `M5` revisados (no dependen de algo más nuevo).
- [ ] `node --env-file=.env.local scripts/deploy-check.mjs --remote` (necesita `SUPABASE_ACCESS_TOKEN` y `SUPABASE_PROJECT_REF`): sin `M3`, `R1` ni `R2`. Pegar la lista de **pendientes en orden**: es exactamente lo que se aplica.
- [ ] Cada `W1` (destructiva) tiene su plan de datos en el ADR.
- [ ] Backup reciente visible en el dashboard de Supabase (Database → Backups) o dump lógico del día si la migración toca datos (§Backup y restore del DR).
- [ ] Variables de entorno y secrets nuevos cargados (Vercel y `supabase secrets`), según el ADR.
- [ ] `CHANGELOG.md` actualizado y `pnpm release:prepare --version X.Y.Z` mergeado en la tanda: `docs/releases/vX.Y.Z.md` lista las migraciones y Edges de este deploy.

### 11.2 Aplicar y verificar

- [ ] Migraciones pendientes aplicadas **en el orden impreso**. Repetir `deploy-check --remote`: 0 pendientes.
- [ ] Edge Functions del ADR y del registro `docs/releases/vX.Y.Z.md` desplegadas. `deploy-check --remote` sin `R1`/`R2`.
- [ ] Front en producción: `curl https://pos.soft.ninja/api/health` muestra el `commit` del merge y `"version":"X.Y.Z"`.
- [ ] Tag `vX.Y.Z` sobre el merge commit y release de GitHub (`release-workflow.md`).
- [ ] `curl https://pos.soft.ninja/api/health?deep=1` → `200` y `"status":"ok"` (Auth y base responden).
- [ ] Smoke de piloto en el tenant QA (sesión QA, ver `tests/e2e/README.md`):
  ```bash
  E2E_EMAIL=<owner QA> node --env-file=.env.local scripts/e2e-session.mjs
  source "${TMPDIR:-/tmp}/ninjapos-e2e-session.env"
  BASE_URL=https://pos.soft.ninja pnpm test:smoke
  ```
  Cubre: sesión → abrir caja → venta en efectivo → ticket → anulación → cierre con arqueo → reporte. Con el nightly configurado (§6.2) alcanza con *Actions → Nightly prod → Run workflow* desde `main`.
- [ ] 30 minutos después: sin `client_error` nuevos en los logs de Vercel ni 5xx nuevos en las Edge del ADR.

### 11.3 Si algo falla

- Front: §7.1 (promote del deploy anterior) y avisar.
- Edge: §7.2.
- Base: §7.3. Nunca editar una migración aplicada.

## 12. Disaster recovery

- **RTO** (Recovery Time Objective): 4 horas.
- **RPO** (Recovery Point Objective): 1 hora con PITR; **24 horas** si el proyecto sólo tiene backups diarios (verificar el plan contratado).
- Plan y procedimiento de backup/restore en [`docs/security-reviews/disaster-recovery.md`](./security-reviews/disaster-recovery.md).
- Test de restore cada 6 meses (y antes de salir a piloto).
