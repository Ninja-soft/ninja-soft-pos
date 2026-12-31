# Testing — NinjaSoft POS

Estrategia de tests, herramientas, qué se testea y qué no, y cuándo se bloquea un PR por falta de cobertura.

## 1. Pirámide

```
            ┌──────────────┐
            │     E2E      │   ← Playwright. Pocos, críticos. Flujos vendibles.
            └──────────────┘
        ┌──────────────────────┐
        │    Integration       │   ← Vitest + supabase local. RLS, Edge Functions.
        └──────────────────────┘
   ┌────────────────────────────────┐
   │            Unit                │   ← Vitest. Lógica pura, hooks, schemas.
   └────────────────────────────────┘
```

**Objetivo:** muchos unit, suficientes integration, pocos E2E pero esenciales.

## 2. Herramientas

| Tipo | Herramienta | Para qué |
|---|---|---|
| Unit | Vitest | Funciones puras, schemas Zod, helpers. |
| Componentes | Vitest + React Testing Library | Componentes React. |
| Integration | Vitest + Supabase local | Edge Functions, RLS, queries. |
| E2E | Playwright | Flujos completos en navegador real. |
| Visual regression | (Fase 4) Chromatic / Playwright snapshots | Cambios no intencionales en UI. |
| Load | (Fase 4) k6 | Performance bajo carga. |

## 3. Qué se testea (mandatory)

### 3.1 Schemas Zod
Cada schema tiene test que verifica:
- Caso válido pasa.
- 3-5 casos inválidos fallan con el mensaje esperado.

### 3.2 Lógica de negocio (módulos)
- Funciones puras: `calculateTotal`, `applyDiscount`, `validateStock`.
- Hooks con lógica no trivial: `useCart`, `useCashShift`.

### 3.3 Edge Functions
Cada función tiene tests que cubren:
- Happy path.
- Validación de auth (rechaza sin sesión).
- Validación de tenant (rechaza payload con tenant_id ajeno).
- Validación de permisos.
- Validación de schema (3-5 inputs inválidos).
- Idempotencia (si aplica).
- Audit log se escribió.

### 3.4 Multi-tenant (CRÍTICO)
Suite `tests/multi-tenant.test.ts` que verifica aislamiento entre tenants.
**Falla = bloquea merge sin excepción.**

### 3.5 Permisos
Por cada rol del sistema, verificar:
- Lo que puede hacer, lo hace.
- Lo que no puede hacer, falla con `forbidden`.

### 3.6 Flujos E2E críticos
Lista mínima:
1. Login → selección de tenant → POS.
2. Venta completa (búsqueda → carrito → cobrar → ticket).
3. Apertura y cierre de caja con arqueo.
4. Anulación de venta del día.
5. Alta de producto con stock inicial.
6. Cambio de plan desde panel interno.
7. F12 catálogo chico: botones rápidos → modificadores → cobro express.
8. F12 servicios: crear turno → asignar profesional → cobrar servicio → calcular comisión.
9. F13 restaurante: abrir mesa → enviar comanda → marcar listo en cocina → dividir cuenta → cobrar.
10. F13 cafetería/heladería: cobrar mostrador → rutear barra/heladería → marcar pedido listo.

## 4. Qué NO se testea (a propósito)

- Estilos visuales (salvo visual regression en Fase 4).
- Comportamiento de Supabase, Postgres, React (los probaron ellos).
- Configuración de Vercel, Next.js.
- Código generado (tipos auto-generados de Supabase).

## 5. Convenciones

### 5.1 Ubicación
- Tests unit/componentes: junto al archivo testeado (`Button.tsx` + `Button.test.tsx`).
- Tests de Edge Functions: dentro de la carpeta de la función.
- Tests E2E: `tests/e2e/`.
- Tests cross-cutting (multi-tenant, permisos): `tests/`.

### 5.2 Naming
- Archivos: `<archivo>.test.ts` o `<archivo>.test.tsx`.
- Describe blocks: nombran la unidad ("UserCard", "createSale Edge Function").
- It blocks: comportamiento esperado ("muestra el nombre del usuario", "rechaza payload sin tenant_id").

```typescript
describe('UserCard', () => {
  it('muestra el nombre y el email del usuario', () => { ... })
  it('llama a onEdit cuando se hace click en el botón editar', () => { ... })
  it('oculta el botón editar si no hay onEdit', () => { ... })
})
```

### 5.3 Estructura AAA

```typescript
it('aplica descuento del 10%', () => {
  // Arrange
  const cart = createCart([{ price: 100, qty: 2 }])
  
  // Act
  const result = applyDiscount(cart, 10)
  
  // Assert
  expect(result.total).toBe(180)
})
```

## 6. Mocks

- **Supabase:** mock parcial con `@supabase/supabase-js` y un helper en `tests/helpers/supabase.ts`.
- **Fechas:** `vi.useFakeTimers()` con `setSystemTime` para tests reproducibles.
- **APIs externas (AFIP, MP):** mock con MSW (Mock Service Worker).
- **No mockear el módulo testeado.** Si necesitás eso, está mal diseñado.

## 7. Setup de testing local

### Scripts

```bash
pnpm test          # Vitest single run (las suites de integración se saltan sin Supabase local)
pnpm test:watch    # Vitest watch
pnpm test:rls      # suites de tests/integration contra Supabase local
pnpm test:e2e      # Playwright
pnpm db:start      # supabase start + desprograma crons que llaman a prod (OPS-58)
pnpm db:reset      # supabase db reset + lo mismo
pnpm db:seed:demo  # negocio "Demo Kiosco" (OPS-16)
pnpm lint
pnpm typecheck
pnpm build
```

```bash
# 1. Levantar Supabase local (aplica migraciones y supabase/seed.sql)
pnpm db:start

# 2. (Opcional) Negocio de demostración
pnpm db:seed:demo

# 3. Correr las suites contra la base local
eval "$(supabase status -o env | sed 's/^/export /')"
export SUPABASE_TEST_URL="$API_URL" SUPABASE_TEST_ANON_KEY="$ANON_KEY" SUPABASE_TEST_SERVICE_KEY="$SERVICE_ROLE_KEY"
pnpm test:rls
```

### Seed demo reproducible (OPS-16, ADR-218)

`supabase/seed-demo.sql`, aplicado por `scripts/seed-demo.mjs` (`pnpm db:seed:demo`). **Sólo local:** el script se niega a correr si `DATABASE_URL` / `DB_URL` o `SUPABASE_TEST_URL` no apuntan a `127.0.0.1` / `localhost`. Con `DB_URL` y `psql` usa psql; si no, `docker exec` al contenedor `supabase_db_<project_id>`. No forma parte de `supabase/seed.sql`: `db reset` no lo carga solo.

Contenido (UUIDs fijos con prefijo `d0000000-`):

- Negocio **Demo Kiosco** (`demo-kiosco`) con `multi_sucursal` y `cuenta_corriente` otorgadas como addons (sin suscripción).
- Usuarios `owner@`, `manager@`, `cashier@` y `viewer@demo.ninjasoft.local`, password `Demo-ninja-1234!` (sólo local).
- 2 sucursales (Centro principal, Barrio Norte), 1 caja en cada una.
- 6 categorías y 30 productos con stock (entra en la sucursal principal).
- 10 clientes; "Cliente Cuenta Corriente" con límite de $50.000 y una venta a cuenta.
- Un turno cerrado de la Caja Centro, abierto por el cajero con $20.000: 20 ventas, la 5 anulada y una devolución parcial de la 10, cerrado contando lo esperado (diferencia 0, con su Z).

Las ventas, la anulación, la devolución, la apertura y el cierre pasan por las RPC reales (`create_sale`, `void_sale`, `return_sale_v2`, `open_cash_shift`, `close_cash_shift`) como el cajero (`set local role authenticated` + `request.jwt.claims`), nunca con inserts directos: el seed también prueba las reglas. Es idempotente: correrlo de nuevo no duplica nada y, si se cortó a mitad de las ventas, sigue desde la que falta.

`tests/integration/seed-demo.test.ts` (job `rls` de CI) lo corre dos veces y verifica los conteos, que la segunda corrida no cambia nada, el login de los cuatro usuarios, que el Z del turno cuadra con los movimientos de caja y que `audit_chain_verify` del negocio da ok. El guardarraíl de URL tiene test unitario (`tests/unit/seedDemoGuard.test.ts`).

### Tenant QA local y sesión E2E (OPS-17, ADR-221)

Para correr el suite Playwright con sesión (`tests/e2e`) contra el Supabase **local** en vez del tenant QA de producción:

```bash
pnpm db:start            # o supabase start (CI)
pnpm e2e:local           # node scripts/e2e-local-setup.mjs
source "${TMPDIR:-/tmp}/ninjapos-e2e-local.env"     # PowerShell: . "$env:TEMP\ninjapos-e2e-local.ps1"
pnpm build && pnpm start -p 3005   # con NEXT_PUBLIC_SUPABASE_URL/ANON_KEY del .env (los exporta el script)
pnpm test:e2e
```

`scripts/e2e-local-setup.mjs` lee las claves de `supabase status -o env` (o `API_URL` / `ANON_KEY` / `SERVICE_ROLE_KEY` / `DB_URL` del ambiente), aplica `supabase/seed-e2e.sql` con el mismo aplicador del seed demo (`runSeed` de `scripts/seed-demo.mjs`), corre `scripts/e2e-session.mjs` (magic link admin + verify) con el owner QA y exporta `E2E_ACCESS_TOKEN`, `E2E_REFRESH_TOKEN`, `E2E_SUPABASE_REF` (`127`), `E2E_QA_TENANT_ID`, `E2E_CUSTOMER_NAME`, `NEXT_PUBLIC_SUPABASE_URL` y `NEXT_PUBLIC_SUPABASE_ANON_KEY` a `$GITHUB_ENV` (CI, con los tokens enmascarados) o a `ninjapos-e2e-local.env` / `.ps1` en el temporal del SO. **Guardarraíl:** aborta si la API o la base no son `127.0.0.1` / `localhost`, y si el JWT no es del tenant QA local. No imprime tokens.

`supabase/seed-e2e.sql` (UUIDs fijos con prefijo `e2e00000-`, idempotente) deja lo que pide `tests/e2e/README.md`, en un negocio aparte del demo (los specs crean y anulan datos):

- Negocio **NinjaSoft QA local** (`ninjasoft-qa-local`, id `e2e00000-0000-4000-8000-000000000001`) con `cuenta_corriente` otorgada como addon y, desde OPS-18, suscripción activa a un plan propio `qa_e2e_full` (`plans.tenant_id` = el tenant) con **todas** las features de `features` prendidas salvo `asistente_ia` y sin cupos: como el tenant QA de prod, que está en el plan más alto. Las matrices de los planes públicos se editan en el panel interno de prod, así que en una base local casi no tienen módulos.
- Owner `qa-owner@e2e.ninjasoft.local` (password `E2e-ninja-1234!`, sólo local; el suite entra por magic link).
- Desde OPS-28, un encargado `qa-manager@e2e.ninjasoft.local` y un solo lectura `qa-viewer@e2e.ninjasoft.local` del mismo negocio: el script exporta además `E2E_MANAGER_ACCESS_TOKEN` / `_REFRESH_TOKEN` y `E2E_VIEWER_ACCESS_TOKEN` / `_REFRESH_TOKEN` (mismo guardarraíl de tenant) para `tests/e2e/permisos-roles.spec.ts`.
- Sucursal "Casa central" con la **Caja QA** (turno cerrado: el suite lo abre).
- 4 productos y el cliente **E2E Cliente QA** con límite de $100.000 y $9.000 de saldo (venta a cuenta con `create_sale`, como el owner). OPS-28: una venta con débito de $700 a ese cliente ("QA Venta de días anteriores") con la fecha 2 días atrás, que el encargado anula en el spec de permisos.
- **Catálogo QA local** de Tiendita, de regalo, con 6 productos con EAN válido cargados por `catalog_sync_upsert_products`.

Las Edge Functions no se sirven: los specs las mockean con `support/mocks.ts` (`guardEdgeFunctions`). La sesión se consume (el teardown `session-end.spec.ts` la revoca): `pnpm e2e:local` otra vez antes de cada corrida completa.

En CI, el job `rls` corre el script después de la suite RLS y `tests/integration/e2e-local-session.test.ts` (con `E2E_REQUIRE_LOCAL_SESSION=1`, sin sesión falla en vez de saltarse): el global-setup de Playwright imprime "sesión inyectada" con cookies `sb-127-auth-token`, Auth acepta el token del owner QA, el tenant tiene las dos features, la caja, el cliente con saldo y el catálogo con productos (`catalog_search`), y una segunda corrida del seed no cambia los conteos. Guardarraíl con test unitario (`tests/unit/e2eLocalSetupGuard.test.ts`). El job que levanta la app y corre los specs es `e2e-full` (abajo).

### Job `e2e-full` (OPS-18, ADR-226)

Suite Playwright completo con sesión contra el Supabase local, en `.github/workflows/ci.yml`, en paralelo a `rls`:

1. `bash scripts/db/block-container-egress.sh` → `supabase start` → `node scripts/db/unschedule-prod-crons.mjs --assert-egress-blocked` (ADR-208 / ADR-279: la base de CI nunca llama a las Edge de prod; los contenedores no salen a internet y un canario de pg_net lo verifica).
2. `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` del stack local a `$GITHUB_ENV` → `pnpm build`.
3. `node scripts/e2e-local-setup.mjs` justo antes del suite (el access token local dura 1 h; el build no se lo come).
4. `pnpm start -p 3005` → `pnpm test:e2e --grep-invert "@external|@pwa"` con `E2E_PEDIDOS=1` y `E2E_OFFLINE=1`. `session-end.spec.ts` (proyecto teardown) consume la sesión al final.

Excluidos por tag: `asistente.spec.ts` (`@external`, IA real) y `pwa-offline.spec.ts` (`@pwa`, service worker). Las Edge Functions no se sirven: los specs que las tocan usan `guardEdgeFunctions` (`support/mocks.ts`). Timeout 30 min; si falla sube el reporte, las trazas (sin el `storageState` con la sesión) y el log de `next start`.

**Cuándo corre:** el job `e2e-changes` lo saltea en un PR que no toca `app/`, `components/`, `modules/`, `lib/`, `hooks/`, `types/`, `supabase/`, `tests/e2e/`, `scripts/e2e-*` / `seed-demo` / `db/`, `middleware.ts`, `next.config.mjs`, `playwright.config.ts`, `package.json`, `pnpm-lock.yaml` ni `ci.yml` (decisión por defecto de la tarjeta: casi duplica el tiempo de CI). En push siempre corre. **No es check requerido todavía** (OPS-04): falla en rojo, sin `continue-on-error`.

## 8. CI

GitHub Actions corre en cada PR:

```yaml
jobs:
  test:
    - pnpm install
    - pnpm lint
    - pnpm typecheck
    - pnpm test
    - pnpm build
```

Objetivo siguiente: sumar jobs de Supabase local, aislamiento multi-tenant, Playwright E2E y cobertura cuando esos scripts existan en `package.json`.

**Bloqueos automáticos:**
- Cualquier test falla → bloquea merge.
- Cobertura en `lib/` y `modules/` < 70% → warning, no bloqueo.
- Cobertura en Edge Functions < 80% → bloqueo.
- Tests de aislamiento multi-tenant fallan → bloqueo absoluto.

## 9. Tests E2E con Playwright

```typescript
// tests/e2e/sale-flow.spec.ts
import { test, expect } from '@playwright/test'
import { loginAs } from './helpers/auth'

test('cashier completa venta con descuento', async ({ page }) => {
  await loginAs(page, 'cashier@tenant-a.test')
  await page.goto('/pos')
  
  await page.fill('[data-testid="product-search"]', 'café latte')
  await page.click('[data-testid="product-result-0"]')
  
  await page.click('[data-testid="discount-button"]')
  await page.fill('[data-testid="discount-pct"]', '10')
  await page.click('[data-testid="discount-apply"]')
  
  await page.click('[data-testid="checkout-button"]')
  await page.click('[data-testid="payment-cash"]')
  await page.click('[data-testid="confirm-payment"]')
  
  await expect(page.locator('[data-testid="sale-success"]')).toBeVisible()
  await expect(page.locator('[data-testid="sale-number"]')).toContainText(/^\d+$/)
})
```

**Convenciones E2E:**
- Cada test corre en su propio tenant aislado (creado en `beforeEach`).
- Usar `data-testid` para selectores, no clases CSS.
- Tests deben poder correr en paralelo.
- Cleanup: tenant de test se elimina en `afterEach`.

## 10. Performance budget

A partir de Fase 2:
- Tests de performance corren semanalmente.
- Si LCP del POS sube > 200ms vs baseline → warning.
- Si Edge Function `create_sale` p95 sube > 100ms vs baseline → bloqueo.

## 11. Anti-patrones

❌ Tests que solo verifican que algo no crashea. Verificar comportamiento concreto.
❌ Tests que dependen de orden de ejecución.
❌ Tests con `sleep`/`wait` fijos. Usar `waitFor` con condición.
❌ Mocks tan complejos que el test ya no testea nada real.
❌ Skipear tests con `.skip` sin comentario que explique por qué y hasta cuándo.
❌ Tests que testean implementación (chequear que se llamó una función interna).

## 12. Bug reports → test regression

Cuando se reporta un bug:
1. Reproducirlo en un test que falle.
2. Arreglar el bug.
3. Verificar que el test ahora pasa.
4. Mergear ambos cambios juntos.

Esto garantiza que un bug arreglado no vuelve.
