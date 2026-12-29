import type { Request } from "@playwright/test";
import { test, expect, requireSession, settle } from "./support/fixtures";
import { AUTH_STATE_PATH, BASE_URL, RUN_PREFIX } from "./support/env";
import { addToCart, appears, clearCart, createSimpleProduct, deleteProduct, dialog, ensureShiftOpen, escapeRe, gotoClean, openCheckout } from "./support/app";
import { guardEdgeFunctions } from "./support/mocks";

// LOG-09 · H144 (ADR-157): cobro con envío a domicilio en un celular (390 px).
// Cliente nuevo desde la hoja de cobro, dirección con autocompletar, envío y
// venta. La Edge `geo` se mockea (nunca sale a Photon, Georef ni Nominatim) y
// el mapa (Leaflet y los tiles de OSM) se corta: la dirección se guarda igual.
// También cuenta los pedidos: tipear no le pega a Nominatim (`reverse`).
//
// Escribe datos reales (cliente, venta y entrega): como pedidos-despacho, sólo
// con E2E_PEDIDOS=1 y BASE_URL local (job e2e-full de CI o un stack local).
//
//   E2E_PEDIDOS=1 pnpm test:e2e tests/e2e/logistica-cobro-envio.spec.ts --no-deps
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const ENABLED = process.env.E2E_PEDIDOS === "1" && LOCAL;

const PRODUCT = `${RUN_PREFIX} Envio item`;
const PRICE = 2500;
const CUSTOMER = `${RUN_PREFIX} Cliente envío`;
const TYPED = "San Martín 1234 Pilar";

const SUGGESTION = {
  id: "e2e-sm-1234",
  title: "San Martín 1234",
  detail: "Pilar, Buenos Aires",
  address: {
    street: "San Martín",
    number: "1234",
    locality: "Pilar",
    province: "Buenos Aires",
    province_code: "B",
    lat: -34.45,
    lng: -58.91,
    geo_source: "photon",
    geo_quality: "calle",
  },
};

test.describe("Cobro con envío a 390 px (LOG-09)", () => {
  test.skip(!ENABLED, "Envío: E2E_PEDIDOS=1 y BASE_URL local (escribe datos; nunca contra producción)");
  requireSession();
  test.use({ viewport: { width: 390, height: 844 } });

  test.beforeAll(async ({ browser }) => {
    // Producto con stock y caja abierta en escritorio (la barra de la caja).
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH, viewport: { width: 1440, height: 900 } });
    await createSimpleProduct(page, PRODUCT, PRICE);
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await page.close();
  });

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH, viewport: { width: 1440, height: 900 } });
    await deleteProduct(page, PRODUCT).catch(() => undefined);
    await page.close();
  });

  // Si algo falla a mitad de camino, el carrito no queda cargado para el
  // próximo spec (la sesión y el localStorage se comparten).
  test.afterEach(async ({ page }) => {
    await page.keyboard.press("Escape").catch(() => undefined);
    await gotoClean(page, "/pos").catch(() => undefined);
    await clearCart(page).catch(() => undefined);
  });

  test("cliente nuevo, dirección, envío y venta en el celular", async ({ page, allowConsole }) => {
    allowConsole(/functions\/v1|status of 503|unpkg\.com|openstreetmap|ERR_FAILED/);
    const geoCalls: string[] = [];
    await guardEdgeFunctions(page, {
      geo: (body) => {
        const action = String(body.action ?? "");
        geoCalls.push(action);
        if (action === "suggest") return { ok: true, suggestions: [SUGGESTION] };
        if (action === "normalize") {
          const a = body.address as Record<string, unknown>;
          return {
            ok: true,
            normalized: true,
            address: { ...a, partido: "Pilar", lat: -34.4587, lng: -58.9142, geo_source: "georef", geo_quality: "exacta" },
          };
        }
        return { ok: true, address: null };
      },
    });
    // Sin mapa: la dirección se guarda igual (MiniMap avisa y sigue).
    await page.route(/unpkg\.com\/leaflet|tile\.openstreetmap\.org/, (r) => r.abort());

    await gotoClean(page, "/pos");
    await addToCart(page, PRODUCT);
    const sheet = await openCheckout(page);

    // Pestaña Envío (en el celular la hoja va por pestañas) → Envío a
    // domicilio: pide el cliente.
    await sheet.getByRole("tab", { name: /Envío/ }).click();
    await sheet.getByRole("radio", { name: /Envío a domicilio/ }).click();
    await expect(sheet.getByText("Para enviar, elegí el cliente")).toBeVisible();
    await sheet.getByRole("button", { name: /Nuevo cliente/ }).click();

    const newCustomer = dialog(page, "Nuevo cliente");
    await expect(newCustomer).toBeVisible();
    await newCustomer.locator("select").first().selectOption("dni");
    await newCustomer.getByLabel(/^Número/).fill(String(20_000_000 + Math.floor(Math.random() * 9_000_000)));
    await newCustomer.getByLabel(/^Nombre o razón social/).fill(CUSTOMER);
    await newCustomer.getByRole("button", { name: "Crear y usar en la venta" }).click();
    await expect(newCustomer).toHaveCount(0);

    // Dirección nueva con autocompletar: tecla por tecla, como en el celular.
    await expect(sheet.getByText(new RegExp(`Dirección de ${escapeRe(CUSTOMER)}`))).toBeVisible();
    const search = sheet.getByPlaceholder(/^Calle y altura/);
    await expect(search).toBeVisible();
    await search.pressSequentially(TYPED, { delay: 40 });
    const option = sheet.getByRole("option", { name: /San Martín 1234/ });
    await expect(option).toBeVisible();
    // Debounce: muchas menos búsquedas que teclas, y ninguna a Nominatim.
    expect(geoCalls.filter((a) => a === "suggest").length).toBeLessThanOrEqual(3);
    expect(geoCalls).not.toContain("reverse");
    await option.click();
    await expect(sheet.getByText("San Martín 1234, Pilar, Buenos Aires")).toBeVisible();
    await expect(sheet.getByText("Ubicación exacta")).toBeVisible();
    expect(geoCalls).not.toContain("reverse");

    // Sin scroll horizontal en la hoja a 390 px.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, "scroll horizontal a 390").toBeLessThanOrEqual(1);

    // Pago en efectivo y venta con la entrega.
    const pagoTab = sheet.getByRole("tab", { name: "Pago" });
    if (await pagoTab.isVisible().catch(() => false)) await pagoTab.click();
    await sheet.getByRole("button", { name: /^Efectivo/ }).first().click();
    await sheet.getByRole("button", { name: /^\$\s?[\d.]+$/ }).first().click();
    const saleReq = page.waitForRequest((r: Request) => /\/rest\/v1\/rpc\/pos_sale_create_delivery/.test(r.url()));
    await sheet.getByRole("button", { name: /^(Cobrar|Confirmar venta) \$/ }).click();
    const req = await saleReq;
    const body = req.postDataJSON() as {
      p_plan?: { deliveries?: { mode: string; ship_to?: { street?: string; locality?: string; lat?: number } | null; save_to_customer?: boolean }[] };
    };
    const envio = body.p_plan?.deliveries?.find((d) => d.mode === "envio");
    expect(envio, "la venta lleva la entrega por envío").toBeTruthy();
    expect(envio!.ship_to).toMatchObject({ street: "San Martín", locality: "Pilar", lat: -34.4587 });
    expect(envio!.save_to_customer).toBe(true);
    const res = await req.response();
    expect(res?.ok(), "pos_sale_create_delivery respondió bien").toBe(true);
    // Arriba queda el ticket ("Venta cobrada N"); debajo, el resumen de la
    // venta con entrega ("Venta #N: 1 entrega"). Se cierran en ese orden.
    const ticket = dialog(page, /^(Ticket|Venta(?! #))/);
    await expect(ticket).toBeVisible({ timeout: 30_000 });
    await ticket.getByRole("button", { name: /Nueva venta/ }).first().click();
    await expect(ticket).toBeHidden();
    const done = dialog(page, /^Venta #\d+: 1 entrega/);
    if (await appears(done, 5_000)) {
      await expect(done.getByText(/Entrega N° 1: envío/)).toBeVisible();
      await done.getByRole("button", { name: "Listo", exact: true }).click();
      await expect(done).toBeHidden();
    }
    await settle(page);
    expect(geoCalls).not.toContain("reverse");
  });
});
