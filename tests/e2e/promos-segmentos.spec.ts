import { test, expect, requireSession } from "./support/fixtures";
import { ACCESS_TOKEN, AUTH_STATE_PATH, BASE_URL, RUN_PREFIX } from "./support/env";
import {
  addToCart,
  appears,
  clearCart,
  createSimpleProduct,
  deleteProduct,
  dialog,
  ensureShiftOpen,
  escapeRe,
  gotoClean,
} from "./support/app";

// PRD-05 (ADR-289; motor ADR-286): promo del 10% sólo para el grupo VIP. Se
// crea con el asistente ("Para quién" → Grupos) y en el POS se aplica sola con
// el cliente VIP (chip "Beneficio VIP") y no con otro cliente.
//
// Escribe datos (grupo, clientes, producto y promo, todos con el prefijo de la
// corrida) y los da de baja al final. Sólo contra un stack local (CI e2e-full o
// `pnpm e2e:local`), nunca contra producción.
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const LOCAL_API = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(SUPABASE_URL);
const ENABLED = LOCAL && LOCAL_API && Boolean(ANON_KEY);

const GROUP = `${RUN_PREFIX} VIP`;
const VIP_CUSTOMER = `${RUN_PREFIX} Cliente VIP`;
const OTHER_CUSTOMER = `${RUN_PREFIX} Cliente comun`;
const PRODUCT = `${RUN_PREFIX} Promo VIP item`;
const PROMO = `${RUN_PREFIX} VIP 10%`;

/** PostgREST del stack local con la sesión del owner QA (RLS del tenant QA). */
async function rest(path: string, init: { method?: string; body?: unknown } = {}): Promise<unknown> {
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
  // El cuerpo del error de PostgREST (código y mensaje) no trae secretos.
  if (!res.ok) throw new Error(`REST ${init.method ?? "GET"} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** Elige el cliente de la venta en el POS. `current`: el que está elegido. */
async function pickCustomer(page: import("@playwright/test").Page, name: string, current?: string) {
  const trigger = current
    ? page.getByRole("button", { name: new RegExp(escapeRe(current)) })
    : page.getByRole("button", { name: /Elegir|Consumidor final/ });
  await trigger.first().click();
  const picker = dialog(page, "Cliente de la venta");
  await picker.getByPlaceholder("Buscar por nombre, documento o teléfono").fill(name);
  await picker.getByRole("button", { name: new RegExp(escapeRe(name)) }).first().click();
  await expect(picker).toHaveCount(0);
}

test.describe("Promociones por segmento de cliente (PRD-05)", () => {
  test.skip(!ENABLED, "Segmentos: sólo contra un stack local (escribe datos; nunca contra producción)");
  requireSession();
  test.describe.configure({ mode: "serial" });

  let groupId = "";

  test.beforeAll(async ({ browser }) => {
    const [g] = (await rest("customer_groups", { method: "POST", body: { name: GROUP } })) as { id: string }[];
    groupId = g!.id;
    // Un POST por cliente: en un alta en lote PostgREST exige las mismas claves.
    await rest("customers", { method: "POST", body: { name: VIP_CUSTOMER, group_id: groupId } });
    await rest("customers", { method: "POST", body: { name: OTHER_CUSTOMER } });
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    await createSimpleProduct(page, PRODUCT, 1000);
    await page.close();
  });

  test.afterAll(async ({ browser }) => {
    const now = new Date().toISOString();
    const like = encodeURIComponent(`${RUN_PREFIX}*`);
    await rest(`promotions?name=like.${like}`, { method: "PATCH", body: { deleted_at: now, is_active: false } }).catch(
      () => undefined,
    );
    await rest(`customers?name=like.${like}`, { method: "PATCH", body: { deleted_at: now } }).catch(() => undefined);
    if (groupId) await rest(`customer_groups?id=eq.${groupId}`, { method: "PATCH", body: { is_active: false } }).catch(() => undefined);
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    await deleteProduct(page, PRODUCT).catch(() => undefined);
    await page.close();
  });

  test("el asistente crea una promo del 10% sólo para el grupo VIP", async ({ page }) => {
    await gotoClean(page, "/configuracion?seccion=promociones");
    await page.getByRole("button", { name: "Nueva promoción" }).first().click();
    const wizard = dialog(page, "Nueva promoción");
    await expect(wizard).toBeVisible();
    await wizard.getByRole("radio", { name: /^Porcentaje de descuento/ }).click();
    await expect(wizard.getByLabel("Porcentaje de descuento", { exact: true })).toHaveValue("10");
    await wizard.getByRole("button", { name: "Siguiente" }).click();

    // Paso 3: "Para quién" → Grupos → el grupo VIP de la corrida.
    const audience = wizard.getByRole("radiogroup", { name: "Para quién" });
    await expect(audience).toBeVisible();
    await audience.getByRole("radio", { name: "Grupos" }).click();
    await wizard.getByRole("group", { name: "Grupos de clientes" }).getByRole("button", { name: GROUP }).click();
    await expect(wizard.getByText(`sólo para el grupo ${GROUP}`).first()).toBeVisible();
    await wizard.getByRole("button", { name: "Siguiente" }).click();

    await wizard.getByLabel("Nombre", { exact: true }).fill(PROMO);
    await wizard.getByRole("button", { name: "Crear promoción" }).click();
    await expect(page.getByText("Promoción creada").first()).toBeVisible();
    await expect(wizard).toHaveCount(0);

    // El listado muestra el segmento como pastilla.
    const row = page.getByRole("listitem").filter({ hasText: PROMO });
    await expect(row.getByRole("group", { name: "Para quién" }).getByText(GROUP)).toBeVisible();
  });

  test("en el POS se aplica con el cliente VIP y no con otro", async ({ page }) => {
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await clearCart(page);
    await addToCart(page, PRODUCT);
    // Sin cliente la promo por segmento no se aplica.
    await expect(page.getByText("Beneficio VIP")).toHaveCount(0);

    await pickCustomer(page, VIP_CUSTOMER);
    await expect(page.getByText("Beneficio VIP").first()).toBeVisible({ timeout: 15_000 });
    // El chip va en la misma fila que la promo aplicada a la línea.
    await expect(page.getByText("Beneficio VIP").first().locator("..")).toContainText(PROMO);

    await pickCustomer(page, OTHER_CUSTOMER, VIP_CUSTOMER);
    await expect(page.getByText("Beneficio VIP")).toHaveCount(0, { timeout: 15_000 });

    if (await appears(page.getByText("El carrito está vacío"), 500)) return;
    await clearCart(page);
  });
});
