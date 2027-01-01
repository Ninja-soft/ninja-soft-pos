import { test, expect, requireSession, settle } from "./support/fixtures";
import { ACCESS_TOKEN, AUTH_STATE_PATH, BASE_URL, RUN_PREFIX } from "./support/env";
import {
  addToCart,
  clearCart,
  closeDialogs,
  closeTicket,
  createSimpleProduct,
  deleteProduct,
  dialog,
  ensureShiftOpen,
  escapeRe,
  gotoClean,
  openCheckout,
} from "./support/app";

// PRD-14 (ADR-304): seña de venta en el POS, punta a punta.
//   1. En la hoja de cobro, "Reservar con seña": el carrito queda reservado y
//      la seña (10% por defecto) entra a la caja en UNA transacción
//      (stock_reservation_create_with_deposit). Sale el comprobante con el
//      código de retiro. El stock NO se descuenta: sólo se compromete.
//   2. Otro día (otra sesión de POS), desde Reservas → "Cobrar saldo": se
//      valida el código, el POS carga la reserva con la seña precargada como
//      pago 'sena' y se cobra el saldo (create_sale, ADR-302). La reserva queda
//      entregada, la seña aplicada y el stock baja una sola vez.
//
// Escribe datos reales (reserva, seña, venta): sólo contra un stack local
// (CI e2e-full o `pnpm e2e:local`).
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const LOCAL_API = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(SUPABASE_URL);
const ENABLED = LOCAL && LOCAL_API && Boolean(ANON_KEY);

const ITEM = `${RUN_PREFIX} Sena bici`;
const PRICE = 10000;
const CUSTOMER = `${RUN_PREFIX} Cliente sena`;

async function rest<T = unknown>(path: string): Promise<T> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${ACCESS_TOKEN}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`REST GET ${path}: ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function productStock(): Promise<number> {
  const rows = await rest<{ stock: number }[]>(`products?name=eq.${encodeURIComponent(ITEM)}&select=stock&deleted_at=is.null`);
  return Number(rows[0]?.stock ?? NaN);
}

test.describe("Seña de venta en el POS (PRD-14)", () => {
  test.skip(!ENABLED, "Señas de venta: sólo contra un stack local (escribe reservas y ventas)");
  requireSession();
  test.describe.configure({ mode: "serial" });

  let number = "";
  let code = "";
  let stockBefore = NaN;

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    await createSimpleProduct(page, ITEM, PRICE);
    await page.close();
  });

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    await deleteProduct(page, ITEM).catch(() => undefined);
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

  test("reserva el carrito con seña desde la hoja de cobro e imprime el comprobante", async ({ page }) => {
    stockBefore = await productStock();
    expect(stockBefore).toBeGreaterThan(0);

    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await clearCart(page);
    await addToCart(page, ITEM);

    const sheet = await openCheckout(page);
    await sheet.getByRole("button", { name: "Reservar con seña" }).click();
    const modal = dialog(page, "Reservar con seña");
    await expect(modal).toBeVisible();
    // 10% por defecto (order_config.sena.min_pct).
    await expect(modal.getByLabel("Monto de la seña")).toHaveValue(String(PRICE / 10));
    await modal.getByLabel("Cliente").fill(CUSTOMER);
    const rpc = page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/rest\/v1\/rpc\/stock_reservation_create_with_deposit$/.test(new URL(r.url()).pathname),
    );
    await modal.getByRole("button", { name: /^Reservar y cobrar/ }).click();
    expect((await rpc).ok(), "la reserva con seña se grabó").toBe(true);

    const ticket = dialog(page, /^Comprobante de seña · Reserva #\d+/);
    await expect(ticket).toBeVisible({ timeout: 20_000 });
    const title = (await ticket.getByRole("heading").first().textContent()) ?? "";
    number = title.match(/#(\d+)/)?.[1] ?? "";
    expect(number).toBeTruthy();
    code = (await ticket.getByTestId("reservation-created-code").innerText()).trim();
    expect(code).toMatch(/^\d{4,8}$/);

    const printable = ticket.getByTestId("reservation-deposit-preview").getByTestId("reservation-deposit-printable");
    const text = (await printable.innerText()).replace(/\s+/g, " ");
    expect(text).toMatch(/COMPROBANTE DE SEÑA/);
    expect(text).toMatch(new RegExp(`Reserva #${number}`));
    expect(text).toMatch(new RegExp(escapeRe(CUSTOMER)));
    expect(text).toMatch(/Saldo a pagar \$\s?9\.000/);
    expect(text).toMatch(/No válido como factura/);
    await ticket.getByRole("button", { name: /Imprimir/ }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __prints: number }).__prints)).toBeGreaterThanOrEqual(1);
    await ticket.getByRole("button", { name: "Listo" }).click();

    // El carrito quedó vacío y el stock no se movió (la reserva lo compromete).
    await expect(page.getByText("El carrito está vacío").first()).toBeVisible();
    expect(await productStock()).toBe(stockBefore);
    const deps = await rest<{ status: string; amount: number }[]>(
      `reservation_deposits?select=status,amount,reservation:stock_reservations!inner(number)&reservation.number=eq.${number}`,
    );
    expect(deps).toEqual([expect.objectContaining({ status: "held", amount: PRICE / 10 })]);
  });

  test("otro día cobra el saldo desde Reservas con la seña precargada", async ({ page }) => {
    test.skip(!number || !code, "Depende de la reserva con seña");
    await gotoClean(page, "/reservas-stock");
    const row = page.locator("li", { hasText: `#${number} · ${CUSTOMER}` }).first();
    await expect(row).toBeVisible();
    await expect(row.getByText(/Retenida \$\s?1\.000/)).toBeVisible();
    await row.getByRole("button", { name: "Cobrar saldo" }).click();

    const deliver = dialog(page, new RegExp(`Cobrar saldo de la reserva #${number}`));
    await expect(deliver).toBeVisible();
    await expect(deliver.getByTestId("reservation-held-deposit")).toContainText(/\$\s?9\.000/);
    await deliver.getByLabel("Código de retiro").fill(code);
    await deliver.getByRole("button", { name: "Cobrar saldo en el POS" }).click();

    await page.waitForURL(/\/pos\?reservation=/);
    await ensureShiftOpen(page);
    await expect(page.getByText(`Retiro de la reserva #${number}`)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Seña cobrada: \$\s?1\.000/)).toBeVisible();
    await expect(page.getByText(ITEM).first()).toBeVisible();

    const sheet = await openCheckout(page);
    await expect(sheet.getByText("Seña de la reserva").first()).toBeVisible();
    await sheet.getByRole("button", { name: /^Efectivo/ }).first().click();
    const saleRes = page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/rest\/v1\/rpc\/(create_sale|pos_sale_create_\w+)$/.test(new URL(r.url()).pathname),
    );
    await sheet.getByRole("button", { name: /^(Confirmar venta|Cobrar) \$/ }).first().click();
    expect((await saleRes).ok(), "la venta del saldo se grabó").toBe(true);
    await closeTicket(page).catch(() => undefined);
    await settle(page);

    // Un solo descuento de stock, la reserva entregada y la seña aplicada.
    await expect.poll(productStock, { timeout: 15_000 }).toBe(stockBefore - 1);
    const res = await rest<{ status: string }[]>(`stock_reservations?select=status&number=eq.${number}`);
    expect(res[0]?.status).toBe("entregada");
    const deps = await rest<{ status: string; applied_amount: number }[]>(
      `reservation_deposits?select=status,applied_amount,reservation:stock_reservations!inner(number)&reservation.number=eq.${number}`,
    );
    expect(deps).toEqual([expect.objectContaining({ status: "applied", applied_amount: PRICE / 10 })]);
    await closeDialogs(page);
    await clearCart(page);
  });
});
