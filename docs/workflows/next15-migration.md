# Plan de migración a Next 15 (OPS-56 · ADR-196)

> Estado: **plan, sin ejecutar.** Hoy corremos `next@14.2.35` con React 18. Este documento lista qué cambia para este repo y cómo hacerlo en una rama propia, sin mezclarlo con features.

## Por qué

`pnpm audit --prod` (2026-12-26) marca 3 críticas de `next` cuyo parche sólo existe en 15.x / 16.x (no hay backport a 14):

| Advisory | Qué | Parche | ¿Aplica a NinjaSoft? |
|---|---|---|---|
| GHSA-2xp9-vwfh-vxw4 | RCE en el optimizador de imágenes al decodificar **AVIF** (`libheif` vía `sharp`) | 15.5.24 | Vector cerrado por config (ADR-196): no hay AVIF en las carpetas permitidas y `/_next/image` no acepta rutas de la app ni orígenes remotos. Riesgo residual: bajo. |
| GHSA-2464-fhr4-w9xw | RCE en el optimizador con **SVG** (librería upstream de `sharp`, glibc Linux; workaround: `sharp >= 0.35.5`) | 15.5.28 | `dangerouslyAllowSVG: false` (Next corta con 400 antes de `sharp` según el tipo detectado) y `next/image` sirve los `.svg` sin optimizar. Riesgo residual: bajo. |
| GHSA-p293-qw3h-jr36 | RCE en servidores con **filesystem Windows** | 15.5.24 | No: producción corre en Vercel (Linux). Sólo afecta a `pnpm start` en una PC Windows expuesta a la red; no hacerlo. |

En Vercel `/_next/image` lo atiende la infraestructura de imágenes de Vercel, no el `sharp` de nuestra función. **No encontramos un comunicado de Vercel** que diga si su optimizador está afectado o ya parchado; por eso la mitigación se hace en `next.config.mjs` (Vercel respeta `localPatterns` / `remotePatterns` / `dangerouslyAllowSVG` / `formats`).

Además quedan 9 altas, 12 moderadas y 2 bajas de `next` (DoS de Server Components / Server Actions, SSRF en rewrites y WebSocket, cache poisoning, XSS con nonces de CSP, etc.), parchadas entre 15.0.8 y 15.5.28. Varias no aplican (Pages Router i18n, custom server, self-hosted), pero las de DoS de RSC / Server Actions sí. **La migración es la solución real**; la config de ADR-196 es un puente.

## Destino

`next@15.5.x` (última 15.5, `>= 15.5.28`) + `eslint-config-next` igual. React 19 es obligatorio para App Router en 15. No saltar a 16 en el mismo paso.

## Cambios que nos tocan

1. **APIs de request asíncronas** (`cookies()`, `headers()`, `draftMode()`, `params`, `searchParams`).
   - `lib/supabase/server.ts`: `createClient()` llama a `cookies()` sincrónico. Pasa a `async` (`const cookieStore = await cookies()`), y cambian todos los llamadores (~17 archivos importan el cliente de servidor; muchos `createClient()` en Server Components, Route Handlers y server actions). Es el cambio más grande.
   - `headers()` en `app/(app)/acerca-de/page.tsx` y `app/internal/acerca-de/page.tsx`.
   - `params` / `searchParams` pasan a `Promise` en ~23 pages/layouts y en el Route Handler dinámico `app/api/sandbox/v1/[...path]/route.ts`.
   - Hay codemod: `npx @next/codemod@canary upgrade latest` (incluye `next-async-request-api`). Revisar a mano lo que marca con `@next-codemod-error`.
2. **Caché de `fetch` y de Route Handlers GET**: en 15 `fetch` ya no cachea por defecto y los `GET` dejan de ser estáticos. Nos favorece (hoy casi todo es dinámico por cookies), pero revisar las ~15 rutas con `GET` y las `export const dynamic` / `revalidate` existentes para no perder un cache que sí queríamos (p. ej. `manifest.ts`).
3. **React 19**: `react`, `react-dom`, `@types/react`, `@types/react-dom` a 19. Revisar compatibilidad de dependencias de UI (Radix, `react-hook-form`, TanStack Query 5, Zustand 5, `@testing-library/react` 16 ya soportan 19). `useFormState` → `useActionState` (hoy no se usa). Las refs como prop y el cambio de `ref` callbacks pueden pegar en componentes con `forwardRef`; no son breaking, pero ver warnings.
4. **Middleware**: `middleware.ts` + `lib/supabase/middleware.ts` siguen igual en 15 (el rename a `proxy` es de 16). Verificar el refresh de sesión de `@supabase/ssr` con el `cookies()` asíncrono.
5. **`experimental.typedRoutes`**: en 15.5 pasa a `typedRoutes` estable (top-level). Ajustar `next.config.mjs`.
6. **`next lint`**: deprecado en 15.5 (se va en 16). Puede seguir; migrar a ESLint CLI es otra tarea.
7. **`images`**: mantener la config de ADR-196. Al migrar, evaluar `images.maximumResponseBody` y dejar `qualities` explícito (16 lo vuelve obligatorio).
8. **Node**: Vercel ya usa Node 20+; sin cambios.

## Pasos

1. Rama `chore/next15` desde la tanda; `pnpm dlx @next/codemod@latest upgrade 15` (o el codemod por partes).
2. `lib/supabase/server.ts` async + llamadores; `params` / `searchParams` / `headers()`.
3. `pnpm typecheck`, `pnpm lint`, `pnpm vitest run`, `pnpm build`.
4. Probar en preview: login (magic link + cookie), POS completo (venta, caja, offline), panel del dueño, panel interno (`internal_scope`), checkouts públicos `/pagar/*`, OAuth de ML y MP (callbacks con `searchParams`), KDS / display, PWA (`sw.js`).
5. `pnpm audit --prod` sin críticas de `next`. Recién ahí deploy con el procedimiento normal.

## Estimación

- Codemod + ajustes manuales: **1 día**.
- Correcciones de tipos, tests y dependencias React 19: **0,5–1 día**.
- Prueba manual en preview y fixes: **1 día**.

**Total: 2,5–3 días** de una persona, en un PR propio.
