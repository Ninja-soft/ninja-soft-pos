---
name: verify
description: Receta de verificación end-to-end de NinjaSoft POS — levantar la app con sesión real (magic link + cookie @supabase/ssr), screenshots por tema con Chrome del sistema, y probes directos a RPCs/Edge Functions de producción.
---

# Verificación de NinjaSoft POS

## Contexto clave

- **La DB de `.env.local` ES la de producción** (proyecto `hrkditzrsavehnhngakb`). No hay staging: verificar = leer prod + escrituras quirúrgicas reversibles (baja lógica).
- **No hay previews de Vercel.** `vercel.json` sólo despliega `main` (`"**": false, "main": true`): un preview pegaría contra prod. Siguen apagados hasta que exista staging (OPS-41, `docs/13-deployment.md` §1/§1.1). Verificar un PR = dev server local (abajo) o los jobs E2E de CI; no esperar un check de Vercel en el PR. No tocar `vercel.json`.
- `SUPABASE_SERVICE_ROLE_KEY` está en `.env.local`. `SUPABASE_ACCESS_TOKEN` (Management API) suele estar en el ambiente.
- Migraciones: desde la reconciliación del historial (SEC-02 · ADR-183, 2026-11-17; las tarjetas OPS-05/06 `migrations-reconcile` quedaron como duplicadas de SEC-01/SEC-02 y la herramienta real es `scripts/migration-repair-plan.mjs`) `schema_migrations` de prod tiene una fila por archivo de `supabase/migrations/` con su versión. Flujo (`docs/13-deployment.md` §4.2, §4.2.1, §11): se aplican sólo en el deploy de la tanda, con OK del dueño, las pendientes que imprime `node --env-file=.env.local scripts/deploy-check.mjs --remote` (y lista `docs/releases/vX.Y.Z.md`), en orden de timestamp, con MCP `apply_migration` + renombrar su fila a la versión del archivo, o con `supabase db push --linked` (ya no aplica 400+ archivos). Después `deploy-check --remote` = 0 pendientes. Nunca `execute_sql` para DDL ni aplicar migraciones "para probar": eso es CI.
- Edge Functions: `npx supabase functions deploy <fn> --project-ref hrkditzrsavehnhngakb` (webhooks con `--no-verify-jwt`). El link del CLI necesita `supabase/.temp/project-ref` con el ref.

## Sesión real de un usuario (sin password)

```js
// 1) magic link admin + verify → tokens
const g = await fetch(`${BASE}/auth/v1/admin/generate_link`, {
  method: "POST",
  headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" },
  body: JSON.stringify({ type: "magiclink", email: "lucasponzoni@gmail.com" }),
});
const { hashed_token } = await g.json();
const v = await fetch(`${BASE}/auth/v1/verify`, {
  method: "POST",
  headers: { apikey: ANON, "Content-Type": "application/json" },
  body: JSON.stringify({ type: "magiclink", token_hash: hashed_token }),
});
const session = await v.json(); // access_token + refresh_token
```

- RPCs/Edge como ese usuario: headers `{ apikey: ANON, Authorization: 'Bearer ' + session.access_token }`.
- Usuario de referencia: `lucasponzoni@gmail.com` = owner de **Punto Express** + staff interno (super_admin). `lucasponzoninovogar@gmail.com` = owner de SushI Point.

## App en el navegador con esa sesión (cookies @supabase/ssr)

La sesión vive en COOKIES (`sb-<ref>-auth-token`), con chunking a 3180 chars:

```js
const json = JSON.stringify({ access_token, refresh_token, expires_in, expires_at, token_type: "bearer", user });
const b64 = "base64-" + Buffer.from(json).toString("base64url");
// si b64.length > 3180 → cookies sb-<ref>-auth-token.0, .1, …
```

Playwright: **no hay browsers de Playwright instalados**; usar Chrome del sistema:

```js
const { chromium } = require("playwright-core"); // npm i playwright-core en el scratchpad
const browser = await chromium.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addCookies(cookies.map(c => ({ ...c, domain: "localhost", path: "/" })));
```

## Dev server

- `PORT=3005 pnpm dev` (el 8080 suele estar ocupado por el dev del dueño; 3000 es el default de la config). Ready-check: `curl localhost:3005/login` hasta 200.
- **No pipear `pnpm dev | head`** (SIGPIPE lo mata).

## Temas (claro/oscuro)

- El tema del usuario se persiste server-side y PISA `localStorage["ninja-theme"]` al cargar. Para capturar un tema puntual: `document.documentElement.setAttribute("data-theme", "ninja-light" | "ninja-dark" | "ninja-noir" | "ninja-sand")` post-load.
- Emular OS oscuro: `newContext({ colorScheme: "dark" })` — valida el `color-scheme` por tema (selects nativos).

## Flujos útiles ya probados

- Burbuja IA: esperar `button[aria-label="Abrir asistente IA"]` (tarda ~8s en dev).
- Cobros QR/link: crear intent vía Edge (`payway`/`pagos360`/`modo_create_qr`/`mp_point` con `action`), sondear `action: "status"`. Los intents de prueba quedan `pending` y expiran solos (avisar al dueño si ensucian "Cobros QR").
- Checkout propio Payway: página pública `/pagar/{intent}` (whitelist del middleware). `payway_checkout` `info` es público (anon).
- Productos de prueba creados al verificar: **baja lógica** (`deleted_at`), nunca DELETE.

## CI

- Jobs de `ci.yml` (detalle en `docs/13-deployment.md` §6): `quality` (lint + typecheck + deploy-check + tests + build), `rls` (suite de aislamiento contra Supabase local en CI; necesita `auto_expose_new_tables = true` en `config.toml` desde CLI 2.106), `e2e-smoke` (Playwright modo público, build local), `e2e-changes` → `e2e-full` (suite con sesión QA contra Supabase local, sólo si el PR toca app/supabase/e2e). `restore-drill` (`restore-drill.yml`) corre en PRs que tocan migraciones. `rls` y los E2E con base corren SOLO en CI (sin Docker local en esta máquina).
- Merge de PRs: squash (`gh pr merge N --squash --delete-branch`) con `quality` + `rls` + `e2e-smoke` verdes (no hay check de Vercel en los PR: previews apagados).
