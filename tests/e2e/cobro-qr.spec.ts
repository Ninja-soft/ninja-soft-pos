import type { Page, Response } from "@playwright/test";
import { test, expect, requireSession } from "./support/fixtures";
import { AUTH_STATE_PATH, BASE_URL, RUN_PREFIX } from "./support/env";
import {
  addToCart,
  clearCart,
  closeTicket,
  createSimpleProduct,
  deleteProduct,
  dialog,
  ensureShiftOpen,
  gotoClean,
  openCheckout,
} from "./support/app";
import { edgeReply, fakeUuid, fulfillJson, guardEdgeFunctions, patchJson, type EdgeCall } from "./support/mocks";

// PAY-14 · Ciclo de cobro QR con el proveedor simulado: aprobado, rechazado,
// Edge caída (500) y polling que no responde. Mercado Pago, Payway y Getnet
// quedan "conectados" sólo en este navegador (lecturas reales + parche) y sus
// Edges se responden desde `guardEdgeFunctions`: ningún request sale a una
// Edge de cobro ni a un proveedor real. Cada caso corre en escritorio y a 390 px.
//
// Los casos que terminan en venta la registran de verdad (el QR aprobado va
// como pago `qr` sin intent real, que create_sale acepta con la feature
// mercado_pago): como logistica-cobro-envio, sólo con E2E_PEDIDOS=1 y BASE_URL
// local (job e2e-full de CI o un stack local), nunca contra producción.
//
//   E2E_PEDIDOS=1 pnpm test:e2e tests/e2e/cobro-qr.spec.ts --no-deps
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const WRITES = process.env.E2E_PEDIDOS === "1" && LOCAL;
const WRITES_REASON = "Registra ventas: E2E_PEDIDOS=1 y BASE_URL local (nunca contra producción)";

const PRODUCT = `${RUN_PREFIX} Cobro QR item`;
const PRICE = 1250;
const DESKTOP = { width: 1440, height: 900 };

// Edges de cobro de los medios que se prueban (lib/pos/warmEdge.ts).
const PAYMENT_EDGES = new Set(["mp_qr", "mp_create_qr", "payway", "getnet"]);
const SALE_RPC = /\/rest\/v1\/rpc\/(create_sale|pos_sale_create_\w+)$/;
// Errores esperables: las Edges cortadas/simuladas (503, 500, timeout).
const EXPECTED_CONSOLE = /functions\/v1|status of 50\d|ERR_TIMED_OUT|ERR_FAILED/;

/** Mercado Pago, Payway y Getnet "conectados" sólo en este navegador. */
async function fakeProviders(page: Page) {
  const fake = ["mercadopago", "payway", "getnet"];
  await patchJson(page, /\/rest\/v1\/tenant_payment_methods(\?|$)/, (json) => {
    const rows = (Array.isArray(json) ? json : []) as Record<string, unknown>[];
    const others = rows.filter((r) => !fake.includes(String(r.provider_key)));
    const base =
      others.length > 0
        ? others
        : [
            { provider_key: "cash", enabled: true, config: {}, surcharge_pct: 0 },
            { provider_key: "transfer", enabled: true, config: {}, surcharge_pct: 0 },
          ];
    return [
      ...base,
      // "global" sin recargo: el QR sale enseguida, sin elegir tarjeta ni plan.
      { provider_key: "mercadopago", enabled: true, config: { connected: true, plan_mode: "global" }, surcharge_pct: 0 },
      { provider_key: "payway", enabled: true, config: { connected: true }, surcharge_pct: 0 },
      // Sólo Web Checkout: QR y link de Getnet, sin el checkout propio.
      {
        provider_key: "getnet",
        enabled: true,
        config: { connected: true, web_checkout_connected: true, checkout_api_connected: false },
        surcharge_pct: 0,
      },
    ];
  });
  await patchJson(page, /\/rest\/v1\/rpc\/gating_summary/, (json) => {
    const j = (json ?? {}) as { features?: Record<string, boolean> };
    return {
      ...j,
      features: { ...(j.features ?? {}), mercado_pago: true, payway: true, getnet: true, cobros_en_espera: true },
    };
  });
}

/** Ninguna Edge de cobro quedó sin su mock (todas se respondieron en el navegador). */
function expectOnlyMocked(calls: EdgeCall[]) {
  const unmocked = calls.filter((c) => PAYMENT_EDGES.has(c.name) && !c.handled);
  expect(unmocked, "Edges de cobro sin mock").toEqual([]);
}

/** Abre el cobro del producto y genera el QR del medio (`Canal de <marca>` → QR). */
async function startQr(page: Page, brand: string) {
  await gotoClean(page, "/pos");
  await clearCart(page).catch(() => undefined);
  await addToCart(page, PRODUCT);
  const sheet = await openCheckout(page);
  await sheet.getByRole("radio", { name: `${brand} QR`, exact: true }).click();
  await sheet.getByRole("button", { name: /^Generar QR \$/ }).click();
  const modal = dialog(page, new RegExp(`^Cobrar con QR · ${brand}`));
  await expect(modal).toBeVisible();
  return modal;
}

/** Desde la hoja (ya sin el modal del QR): efectivo, venta y ticket. */
async function payCashAndTicket(page: Page) {
  const sheet = await expectSheetOnly(page);
  await sheet.getByRole("button", { name: /^Efectivo/ }).first().click();
  const sale = page.waitForResponse((r: Response) => SALE_RPC.test(r.url()) && r.request().method() === "POST");
  await sheet.getByRole("button", { name: /^(Cobrar|Confirmar venta) \$/ }).first().click();
  const res = await sale;
  expect(res.ok(), "la venta en efectivo se registró").toBe(true);
  await closeTicket(page);
}

/** La hoja de cobro sigue abierta y el modal del QR se cerró. */
async function expectSheetOnly(page: Page) {
  await expect(page.getByRole("dialog", { name: /^Cobrar con QR/ })).toHaveCount(0);
  const sheet = page.getByRole("dialog", { name: "Cobrar", exact: true });
  await expect(sheet).toBeVisible();
  return sheet;
}

test.describe("cobro QR con proveedor simulado (PAY-14)", () => {
  requireSession();
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH, viewport: DESKTOP });
    await createSimpleProduct(page, PRODUCT, PRICE);
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await page.close();
  });

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH, viewport: DESKTOP });
    await deleteProduct(page, PRODUCT).catch(() => undefined);
    await page.close();
  });

  // Si un caso falla a mitad, el carrito no queda cargado para el siguiente.
  test.afterEach(async ({ page }) => {
    await page.keyboard.press("Escape").catch(() => undefined);
    await gotoClean(page, "/pos").catch(() => undefined);
    await clearCart(page).catch(() => undefined);
  });

  for (const vp of [
    { name: "escritorio", viewport: DESKTOP },
    { name: "390 px", viewport: { width: 390, height: 844 } },
  ]) {
    test.describe(vp.name, () => {
      test.use({ viewport: vp.viewport });

      test("aprobado: la venta se registra con su ticket", async ({ page, allowConsole }) => {
        test.skip(!WRITES, WRITES_REASON);
        allowConsole(EXPECTED_CONSOLE);
        const intentId = fakeUuid();
        let polls = 0;
        const created: Record<string, unknown>[] = [];
        const calls = await guardEdgeFunctions(page, {
          mp_qr: (body) => {
            if (body.action === "create") {
              created.push(body);
              return { intent_id: intentId, qr_data: `00020101021243650016COM.MERCADOLIBRE-E2E-${intentId}`, order_id: "e2e-order" };
            }
            if (body.action === "status") {
              polls++;
              // Primero pendiente (el cliente todavía no pagó), después aprobado.
              return { status: polls < 2 ? "pending" : "approved", mp_payment_id: polls < 2 ? null : "e2e-pay" };
            }
            return {};
          },
        });
        await fakeProviders(page);

        const modal = await startQr(page, "Mercado Pago");
        const sale = page.waitForResponse((r: Response) => SALE_RPC.test(r.url()) && r.request().method() === "POST", {
          timeout: 45_000,
        });
        // Mientras está pendiente: el QR y "Esperando pago".
        await expect(modal.getByText("Esperando pago").first()).toBeVisible();
        const res = await sale;
        expect(res.ok(), "create_sale con el pago QR aprobado").toBe(true);
        const payments = (res.request().postDataJSON() as { p_payments?: { method: string; reference?: string }[] })
          .p_payments;
        expect(payments).toEqual([expect.objectContaining({ method: "qr", reference: intentId })]);
        await closeTicket(page);

        expect(created).toHaveLength(1);
        expect(Number(created[0]?.amount)).toBe(PRICE);
        expect(polls).toBeGreaterThanOrEqual(2);
        expectOnlyMocked(calls);
      });

      test("rechazado: Probar otro medio y la venta sale en efectivo", async ({ page, allowConsole }) => {
        test.skip(!WRITES, WRITES_REASON);
        allowConsole(EXPECTED_CONSOLE);
        const intentId = fakeUuid();
        let polls = 0;
        const calls = await guardEdgeFunctions(page, {
          payway: (body) => {
            if (body.action === "create") {
              return { intent_id: intentId, init_point: `https://e2e.invalid/pagar/${intentId}` };
            }
            if (body.action === "status") {
              polls++;
              return { status: polls < 2 ? "pending" : "rejected", mp_payment_id: null };
            }
            return {};
          },
        });
        await fakeProviders(page);

        const modal = await startQr(page, "Payway");
        await expect(modal.getByText("Pago rechazado o cancelado")).toBeVisible();
        await expect(modal.getByText(/El proveedor rechazó el pago o el cliente no lo completó/)).toBeVisible();
        await modal.getByRole("button", { name: "Probar otro medio" }).click();
        await payCashAndTicket(page);

        expect(polls).toBeGreaterThanOrEqual(2);
        expectOnlyMocked(calls);
      });

      test("Edge caída (500): aviso y venta por otro medio", async ({ page, allowConsole }) => {
        test.skip(!WRITES, WRITES_REASON);
        allowConsole(EXPECTED_CONSOLE);
        const calls = await guardEdgeFunctions(page, {
          getnet: (body) =>
            body.action === "create" ? edgeReply.status(500, { error: "getnet_error" }) : edgeReply.status(500, {}),
        });
        await fakeProviders(page);

        const modal = await startQr(page, "Getnet");
        await expect(modal.getByText("No se pudo generar el cobro", { exact: true })).toBeVisible();
        // Mensaje para el cajero, sin el código crudo.
        await expect(modal.getByText(/Getnet devolvió un error al crear el cobro/)).toBeVisible();
        await expect(modal.getByText("getnet_error")).toHaveCount(0);
        await modal.getByRole("button", { name: "Probar otro medio" }).click();
        await payCashAndTicket(page);

        expect(calls.filter((c) => c.name === "getnet" && c.action === "create")).toHaveLength(1);
        // Sin reintento automático contra el proveedor caído.
        expect(calls.filter((c) => c.name === "getnet" && c.action === "status")).toHaveLength(0);
        expectOnlyMocked(calls);
      });

      test("polling sin respuesta: Dejar en espera sigue disponible", async ({ page, allowConsole }) => {
        allowConsole(EXPECTED_CONSOLE);
        const intentId = fakeUuid();
        const calls = await guardEdgeFunctions(page, {
          payway: (body) => {
            if (body.action === "create") {
              return { intent_id: intentId, init_point: `https://e2e.invalid/pagar/${intentId}` };
            }
            // El estado nunca llega: la Edge no responde (timeout de red).
            return edgeReply.abort("timedout");
          },
        });
        await fakeProviders(page);
        // Estacionar exige un intent real del proveedor: se responde acá.
        const parked: Record<string, unknown>[] = [];
        await page.route(/\/rest\/v1\/rpc\/park_pending_charge/, (route) => {
          parked.push(route.request().postDataJSON() as Record<string, unknown>);
          return fulfillJson(route, {
            id: fakeUuid(),
            expires_at: new Date(Date.now() + 86_400_000).toISOString(),
            amount: PRICE,
          });
        });

        const modal = await startQr(page, "Payway");
        const statusCalls = () => calls.filter((c) => c.name === "payway" && c.action === "status").length;
        // El POS sigue sondeando aunque cada consulta se corte.
        await expect.poll(statusCalls, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
        await expect(modal.getByText("Esperando pago").first()).toBeVisible();
        await expect(modal.getByText("Pago rechazado o cancelado")).toHaveCount(0);
        const park = modal.getByRole("button", { name: "Dejar en espera" });
        await expect(park).toBeEnabled();
        await park.click();

        await expect(
          page.getByRole("region", { name: /Notifications/ }).getByText("Cobro en espera", { exact: true }),
        ).toBeVisible();
        expect(parked).toHaveLength(1);
        expect(parked[0]).toMatchObject({ p_intent_id: intentId });
        expectOnlyMocked(calls);
      });
    });
  }
});
