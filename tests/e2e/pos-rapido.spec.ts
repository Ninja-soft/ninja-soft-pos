import type { Locator, Page, Response } from "@playwright/test";
import { devices } from "@playwright/test";
import { test, expect, requireSession } from "./support/fixtures";
import { ACCESS_TOKEN, AUTH_STATE_PATH, BASE_URL, RUN_PREFIX } from "./support/env";
import {
  clearCart,
  closeTicket,
  createSimpleProduct,
  dialog,
  ensureShiftOpen,
  escapeRe,
  gotoClean,
  resetPosPreset,
  voidSale,
} from "./support/app";

// PRD-21 (H36 / F12): el criterio de "cobrar en menos de 15 segundos" en una
// tablet simulada. Cajero de heladería con el POS en Mostrador (el preset del
// perfil heladería, 20270214110000_plt01_perfiles_rubro.sql): toca tres
// favoritos (los productos de ejemplo del rubro), abre el cobro, elige
// efectivo y confirma con el monto exacto, contra el create_sale real.
//
// Dos mediciones, las dos con el mismo umbral:
//   · performance.now() de la página, del primer toque al ticket en pantalla;
//   · la fila de pos_sale_timings que registra el propio POS (PRD-20,
//     ADR-333): ms del primer ítem a la venta confirmada y toques contados.
// Falla por encima de 15 s (criterio de H36) y deja un aviso (annotation
// "warning" + log) por encima de 8 s. Sin sleeps: cada paso espera a la UI,
// así que un runner lento sólo suma lo que de verdad tarda. El recorrido
// esperado es de pocos segundos en CI (build de producción + Supabase local):
// 15 s deja margen de sobra para un runner lento sin volverse decorativo.
//
// Escribe datos: sólo contra un stack local (CI e2e-full o `pnpm e2e:local`).
// La venta se anula y los productos se dan de baja al final.
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const LOCAL_API = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(SUPABASE_URL);
const ENABLED = LOCAL && LOCAL_API && Boolean(ANON_KEY);

/** Criterio de H36: por encima falla. */
const BUDGET_MS = 15_000;
/** Por encima avisa (el cobro anda, pero se está yendo de lo esperable). */
const WARN_MS = 8_000;

// Tablet Android apaisada (1138×712, táctil, Chrome). `defaultBrowserType` no
// se puede fijar dentro de un describe: corre en el Chromium del proyecto.
const { defaultBrowserType: _browser, ...TABLET } = devices["Galaxy Tab S4 landscape"];
const DESKTOP = { width: 1440, height: 900 };

// Productos de ejemplo del rubro heladería (modules/onboarding/presets.ts).
const P = [
  { name: `${RUN_PREFIX} Helado 1/4 kg`, price: 3000 },
  { name: `${RUN_PREFIX} Helado 1/2 kg`, price: 5500 },
  { name: `${RUN_PREFIX} Cucurucho`, price: 1500 },
] as const;
const TOTAL = P.reduce((s, p) => s + p.price, 0);

const VOID_REASON = `${RUN_PREFIX} limpieza cobro rapido`;
const SALE_RPC = /\/rest\/v1\/rpc\/(create_sale|pos_sale_create_\w+)$/;
const TIMINGS = /\/rest\/v1\/pos_sale_timings$/;

/** PostgREST del stack local con la sesión del owner QA (RLS del tenant QA). */
async function rest<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: init.method ?? "GET",
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`REST ${init.method ?? "GET"} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

type TimingRow = { ms: number; taps: number; items: number; is_touch: boolean };

test.describe("Cobro rápido en tablet: 3 favoritos + efectivo exacto en < 15 s (PRD-21)", () => {
  test.skip(!ENABLED, "Cobro rápido: sólo contra un stack local (escribe datos; nunca contra producción)");
  requireSession();
  test.describe.configure({ mode: "serial" });
  test.use({ ...TABLET });

  const ids: string[] = [];

  test.beforeAll(async ({ browser }, testInfo) => {
    // Tres altas por el form (en dev la primera compila la ruta).
    testInfo.setTimeout(240_000);
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH, viewport: DESKTOP });
    for (const p of P) await createSimpleProduct(page, p.name, p.price);
    // POS en el diseño del negocio: Mostrador en el tenant QA, el mismo del
    // perfil heladería. Borra un override de usuario que haya dejado otro spec.
    await resetPosPreset(page);
    await page.close();

    const like = encodeURIComponent(`${RUN_PREFIX} *`);
    const rows = await rest<{ id: string; name: string }[]>(
      `products?select=id,name&name=like.${like}&deleted_at=is.null`,
    );
    for (const [i, p] of P.entries()) {
      const row = rows.find((r) => r.name === p.name);
      expect(row, `producto ${p.name}`).toBeTruthy();
      ids.push(row!.id);
      // Favorito del POS (H36): botón rápido en la grilla "Favoritos".
      await rest(`products?id=eq.${row!.id}`, {
        method: "PATCH",
        body: { is_favorite: true, favorite_order: i + 1 },
      });
    }
  });

  test.afterAll(async () => {
    if (ids.length === 0) return;
    await rest(`products?id=in.(${ids.join(",")})`, {
      method: "PATCH",
      body: { is_favorite: false, deleted_at: new Date().toISOString() },
    }).catch(() => undefined);
  });

  test("tocar 3 favoritos y cobrar con efectivo exacto", async ({ page }, testInfo) => {
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await clearCart(page);

    const favs = page.getByRole("region", { name: "Favoritos" });
    const fav = (name: string): Locator =>
      favs.getByRole("button", { name: new RegExp(`^${escapeRe(name)}`) }).first();
    for (const p of P) await expect(fav(p.name)).toBeVisible();

    // El contexto es táctil de verdad: los toques llegan como pointer "touch".
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "pointer coarse").toBe(true);

    // Toques después del primer ítem: son los que cuenta PRD-20 (el cronómetro
    // arranca cuando el carrito deja de estar vacío, después del primer toque).
    let taps = 0;
    const tap = async (l: Locator) => {
      await l.tap();
      taps += 1;
    };

    const t0 = await page.evaluate(() => performance.now());
    await fav(P[0].name).tap();
    await expect(page.getByText("El carrito está vacío")).toHaveCount(0);
    await tap(fav(P[1].name));
    await tap(fav(P[2].name));

    await tap(page.getByRole("button", { name: /^Cobrar/ }).last());
    const sheet = dialog(page, "Cobrar");
    await expect(sheet).toBeVisible();
    await tap(sheet.getByRole("button", { name: /^Efectivo/ }).first());

    const saleRes = page.waitForResponse(
      (r) => r.request().method() === "POST" && SALE_RPC.test(new URL(r.url()).pathname),
      { timeout: 30_000 },
    );
    // El lote que lleva ESTA venta (al abrir el POS puede salir antes otro
    // con filas que quedaron en la cola local de una sesión anterior).
    let saleId: string | undefined;
    const timingRes = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        TIMINGS.test(new URL(r.url()).pathname) &&
        Boolean(saleId && r.request().postData()?.includes(saleId)),
      { timeout: 30_000 },
    );
    // Efectivo exacto: "Confirmar venta $…" (dos columnas) o "Cobrar $…".
    await tap(sheet.getByRole("button", { name: /^(Confirmar venta|Cobrar) \$/ }).first());
    const res: Response = await saleRes;
    const text = await res.text();
    expect(res.ok(), `create_sale respondió ${res.status()}: ${text.slice(0, 300)}`).toBe(true);
    saleId = (JSON.parse(text) as { sale_id?: string }).sale_id;
    expect(saleId, "create_sale devolvió la venta").toBeTruthy();

    const ticket = dialog(page, /^(Ticket|Venta\b)/);
    await expect(ticket).toBeVisible({ timeout: 30_000 });
    const wallMs = Math.round((await page.evaluate(() => performance.now())) - t0);

    // La venta quedó como se cobró: total y un solo pago en efectivo exacto.
    const [sale] = await rest<{ total: number | string }[]>(`sales?select=total&id=eq.${saleId}`);
    expect(Number(sale?.total)).toBe(TOTAL);
    const pays = await rest<{ method: string; amount: number | string }[]>(
      `payments?select=method,amount&sale_id=eq.${saleId}`,
    );
    expect(pays.map((p) => ({ method: p.method, amount: Number(p.amount) }))).toEqual([
      { method: "cash", amount: TOTAL },
    ]);

    // El timing de PRD-20: el POS lo manda en segundo plano (un lote) y queda
    // en pos_sale_timings. Se lee antes de salir del POS (al salir se cancela
    // el envío pendiente y quedaría en la cola local).
    const sent = await timingRes;
    expect(sent.ok(), `pos_sale_timings respondió ${sent.status()}`).toBe(true);
    let row: TimingRow | undefined;
    await expect
      .poll(
        async () => {
          [row] = await rest<TimingRow[]>(`pos_sale_timings?select=ms,taps,items,is_touch&sale_id=eq.${saleId}`);
          return Boolean(row);
        },
        { timeout: 15_000, message: "fila de pos_sale_timings de la venta" },
      )
      .toBe(true);

    const metric = { wall_ms: wallMs, prd20_ms: row!.ms, prd20_taps: row!.taps, taps_sent: taps, items: row!.items };
    // Se lee en el log del job (e2e-full) y queda adjunto al reporte.
    console.log(`PRD-21 cobro rápido (tablet): ${JSON.stringify(metric)}`);
    await testInfo.attach("prd21-metric.json", { body: JSON.stringify(metric), contentType: "application/json" });
    testInfo.annotations.push({ type: "metric", description: JSON.stringify(metric) });
    const slow = Math.max(wallMs, row!.ms);
    if (slow > WARN_MS) {
      const msg = `cobro rápido en ${slow} ms: por encima del aviso de ${WARN_MS} ms (falla en ${BUDGET_MS})`;
      console.warn(`PRD-21 aviso: ${msg}`);
      testInfo.annotations.push({ type: "warning", description: msg });
    }

    // Lo que registró el POS coincide con lo que hizo el cajero.
    expect(row!.items, "ítems registrados").toBe(P.length);
    expect(row!.taps, "toques registrados (después del primer ítem)").toBe(taps);
    expect(row!.is_touch, "venta marcada como táctil").toBe(true);
    // El cronómetro de PRD-20 arranca después del primer toque y termina con
    // la confirmación: nunca puede ser más largo que lo medido desde afuera.
    expect(row!.ms).toBeGreaterThan(0);
    expect(row!.ms).toBeLessThanOrEqual(wallMs + 1);
    // Criterio de H36.
    expect(wallMs, `performance.now(): ${wallMs} ms`).toBeLessThan(BUDGET_MS);
    expect(row!.ms, `pos_sale_timings.ms: ${row!.ms} ms`).toBeLessThan(BUDGET_MS);

    const n = await closeTicket(page);
    await voidSale(page, n, VOID_REASON);
  });
});
