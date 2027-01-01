import { test, expect, requireSession } from "./support/fixtures";
import { ACCESS_TOKEN, AUTH_STATE_PATH, BASE_URL, RUN_PREFIX } from "./support/env";
import {
  addToCart,
  appears,
  clearCart,
  closeDialogs,
  createSimpleProduct,
  deleteProduct,
  dialog,
  ensureShiftOpen,
  escapeRe,
  gotoClean,
  openCheckout,
  openNewProduct,
  productTab,
  voidSale,
} from "./support/app";

// PRD-09 (ADR-301): gift cards en el POS, punta a punta.
//   1. El dueño marca un producto como gift card en el form (pestaña Más).
//   2. En el POS, botón "Gift card": monto fijo, para quién y aviso fiscal; se
//      cobra en efectivo y la ventana del ticket ofrece imprimir la tarjeta.
//   3. La tarjeta (snapshot de texto) lleva el código GC-, el monto, el
//      vencimiento y la dedicatoria; "Imprimir" va al diálogo del navegador.
//   4. En otra venta, con un cliente, se consulta el saldo por código y se
//      pasa a su saldo a favor; la consulta siguiente la muestra usada.
//
// Escribe datos que no se pueden deshacer (una gift card canjeada no se anula,
// ADR-296): sólo contra un stack local (CI e2e-full o `pnpm e2e:local`).
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const LOCAL_API = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(SUPABASE_URL);
const ENABLED = LOCAL && LOCAL_API && Boolean(ANON_KEY);

const GIFT = `${RUN_PREFIX} Gift card 5000`;
const ITEM = `${RUN_PREFIX} GC item`;
const CUSTOMER = `${RUN_PREFIX} Cliente GC`;
const CODE_RE = /GC-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}/;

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
  if (!res.ok) throw new Error(`REST ${init.method ?? "GET"} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function pickCustomer(page: import("@playwright/test").Page, name: string) {
  await page.getByRole("button", { name: /Elegir|Consumidor final/ }).first().click();
  const picker = dialog(page, "Cliente de la venta");
  await picker.getByPlaceholder("Buscar por nombre, documento o teléfono").fill(name);
  await picker.getByRole("button", { name: new RegExp(escapeRe(name)) }).first().click();
  await expect(picker).toHaveCount(0);
}

test.describe("Gift cards en el POS (PRD-09)", () => {
  test.skip(!ENABLED, "Gift cards: sólo contra un stack local (el canje no se puede deshacer)");
  requireSession();
  test.describe.configure({ mode: "serial" });

  let code = "";
  let secondSale: string | null = null;

  test.beforeAll(async ({ browser }) => {
    await rest("customers", { method: "POST", body: { name: CUSTOMER } });
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    await createSimpleProduct(page, ITEM, 5000);
    await page.close();
  });

  test.afterAll(async ({ browser }) => {
    const now = new Date().toISOString();
    const like = encodeURIComponent(`${RUN_PREFIX}*`);
    await rest(`customers?name=like.${like}`, { method: "PATCH", body: { deleted_at: now } }).catch(() => undefined);
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    if (secondSale) await voidSale(page, secondSale, `${RUN_PREFIX} limpieza gift card`).catch(() => undefined);
    await deleteProduct(page, ITEM).catch(() => undefined);
    await deleteProduct(page, GIFT).catch(() => undefined);
    await page.close();
  });

  test.beforeEach(async ({ page }) => {
    // Impresión del navegador: se cuenta, no se abre el diálogo.
    await page.addInitScript(() => {
      (window as unknown as { __prints: number }).__prints = 0;
      window.print = () => {
        (window as unknown as { __prints: number }).__prints++;
      };
    });
  });

  test("el form de producto marca la gift card y avisa la doble facturación", async ({ page }) => {
    await openNewProduct(page);
    const form = dialog(page, "Nuevo producto");
    await form.getByLabel("Nombre", { exact: true }).fill(GIFT);
    await productTab(page, "Precios");
    await form.getByLabel("Precio de venta").fill("5000");
    await productTab(page, "Más");
    await form.getByRole("switch", { name: "Gift card" }).click();
    await expect(form.getByRole("switch", { name: "Gift card" })).toHaveAttribute("aria-checked", "true");
    await expect(form.getByText("Gift card: ojo con la doble facturación", { exact: true })).toBeVisible();
    await form.getByRole("button", { name: "Crear producto" }).click();
    await expect(page.getByText("Producto creado").first()).toBeVisible();
    await closeDialogs(page);
  });

  test("vende una gift card e imprime la tarjeta con el código", async ({ page }) => {
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await clearCart(page);

    await page.getByRole("button", { name: "Gift card", exact: true }).click();
    const modal = dialog(page, "Gift card");
    await expect(modal).toBeVisible();
    await expect(modal.getByText("Doble facturación", { exact: true })).toBeVisible();
    // Puede haber otras gift cards del tenant: se elige la de la corrida.
    const choice = modal.getByRole("radio", { name: new RegExp(escapeRe(GIFT)) });
    if (await appears(choice, 1_500)) await choice.first().click();
    await modal.getByLabel("Para (opcional)").fill("Juli");
    await modal.getByLabel("Mensaje (opcional)").fill("Feliz cumple");
    await modal.getByRole("button", { name: /^Agregar/ }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByText(GIFT).first()).toBeVisible();

    const sheet = await openCheckout(page);
    await sheet.getByRole("button", { name: /^Efectivo/ }).first().click();
    await sheet.getByRole("button", { name: /^(Confirmar venta|Cobrar) \$/ }).first().click();

    const ticket = dialog(page, /^(Ticket|Venta\b)/);
    await expect(ticket).toBeVisible({ timeout: 30_000 });
    await ticket.getByTestId("open-gift-cards").click({ timeout: 20_000 });
    const gc = dialog(page, "Gift cards de la venta");
    await expect(gc).toBeVisible();
    await expect(gc.getByLabel("Para (opcional)")).toHaveValue("Juli");
    const card = gc.getByTestId("gift-card-preview").getByTestId("gift-card-printable").first();
    await expect(card).toBeVisible();

    // Snapshot de texto de la tarjeta impresa (el código cambia en cada venta).
    const text = (await card.innerText()).replace(/\s+/g, " ").trim();
    expect(text).toMatch(/GIFT CARD/);
    expect(text).toMatch(/Para: Juli/);
    expect(text).toMatch(/Feliz cumple/);
    expect(text).toMatch(/\$\s?5\.000/);
    expect(text).toMatch(CODE_RE);
    expect(text).toMatch(/Vence: \d{2}\/\d{2}\/\d{4}/);
    expect(text).toMatch(/No válido como factura/);
    await expect(card.locator("img")).toHaveAttribute("src", /^data:image\/svg\+xml/);
    code = (await card.getByTestId("gift-card-code").innerText()).trim();
    expect(code).toMatch(CODE_RE);

    await gc.getByRole("button", { name: /Imprimir/ }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __prints: number }).__prints)).toBeGreaterThanOrEqual(1);
    await closeDialogs(page);
  });

  test("en otra venta consulta el saldo por código y lo pasa al cliente", async ({ page }) => {
    test.skip(!code, "Depende de la venta de la gift card");
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await clearCart(page);
    await addToCart(page, ITEM);
    await pickCustomer(page, CUSTOMER);

    await page.getByRole("button", { name: "Gift card", exact: true }).click();
    const modal = dialog(page, "Gift card");
    await modal.getByRole("radio", { name: "Consultar saldo" }).click();
    await modal.getByLabel("Código de la gift card").fill(code.toLowerCase());
    await modal.getByRole("button", { name: /Consultar/ }).click();
    const result = modal.getByTestId("gift-card-lookup-result");
    await expect(result).toContainText("Disponible");
    await expect(result).toContainText(/\$\s?5\.000/);
    await expect(result).toContainText(`GC-····-····-····-${code.slice(-4)}`);
    await modal.getByRole("button", { name: new RegExp(`Pasar a saldo de ${escapeRe(CUSTOMER)}`) }).click();
    await expect(page.getByText(/Gift card canjeada/).first()).toBeVisible();
    await expect(modal).toHaveCount(0);
    // El saldo a favor del cliente queda a la vista en el carrito.
    await expect(page.getByText(/Vale \$\s?5\.000/).first()).toBeVisible({ timeout: 15_000 });

    // Se cobra la venta con el saldo de la gift card.
    const sheet = await openCheckout(page);
    const vale = sheet.getByRole("button", { name: /^Vale/ });
    if (await appears(vale, 3_000)) await vale.first().click();
    else await sheet.getByRole("button", { name: /^Efectivo/ }).first().click();
    await sheet.getByRole("button", { name: /^(Confirmar venta|Cobrar) \$/ }).first().click();
    const ticket = dialog(page, /^(Ticket|Venta\b)/);
    await expect(ticket).toBeVisible({ timeout: 30_000 });
    await expect(ticket).toContainText(/#\s?\d+|Venta(?: cobrada)?\s+\d+/i, { timeout: 15_000 }).catch(() => undefined);
    const t = (await ticket.innerText().catch(() => "")) ?? "";
    secondSale = t.match(/#\s?(\d+)/)?.[1] ?? t.match(/Venta(?: cobrada)?\s+(\d+)/i)?.[1] ?? null;
    await closeDialogs(page);

    // Ya usada: la consulta la muestra así.
    await page.getByRole("button", { name: "Gift card", exact: true }).click();
    const again = dialog(page, "Gift card");
    await again.getByRole("radio", { name: "Consultar saldo" }).click();
    await again.getByLabel("Código de la gift card").fill(code);
    await again.getByRole("button", { name: /Consultar/ }).click();
    await expect(again.getByTestId("gift-card-lookup-result")).toContainText("Usada");
    await closeDialogs(page);
  });

  test("Clientes → Gift cards lista la tarjeta enmascarada", async ({ page }) => {
    test.skip(!code, "Depende de la venta de la gift card");
    await gotoClean(page, "/clientes/gift-cards");
    await expect(page.getByRole("heading", { name: "Gift cards" }).first()).toBeVisible();
    const list = page.getByRole("list", { name: "Gift cards" });
    await expect(list.getByText(`GC-····-····-····-${code.slice(-4)}`).first()).toBeVisible();
    await expect(page.getByText(code)).toHaveCount(0);
  });
});
