import { test, expect, requireSession } from "./support/fixtures";
import { ACCESS_TOKEN, AUTH_STATE_PATH, BASE_URL, RUN_PREFIX } from "./support/env";
import {
  addToCart,
  clearCart,
  closeTicket,
  createSimpleProduct,
  deleteProduct,
  dialog,
  ensureShiftOpen,
  escapeRe,
  gotoClean,
  openCheckout,
  voidSale,
} from "./support/app";

// PRD-30 (ADR-340): membresías en el POS, punta a punta (sobre PRD-29).
//   1. Se vende la membresía (pack con período) desde "Vender pack": al cobrar,
//      el cliente queda con "Membresía activa hasta DD/MM".
//   2. "Usar sesión" del chip cubre el servicio del carrito (extra
//      pack_session) y la sesión se descuenta del período.
//   3. "Renovar" (un toque) agrega el pack; al cobrar la membresía suma un
//      período desde el fin de lo pagado.
//
// Escribe ventas y membresías: sólo contra un stack local (CI e2e-full o
// `pnpm e2e:local`), donde el tenant QA tiene todas las features.
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const LOCAL_API = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(SUPABASE_URL);
const ENABLED = LOCAL && LOCAL_API && Boolean(ANON_KEY);

const PACK = `${RUN_PREFIX} Pase mensual`;
const SERVICE = `${RUN_PREFIX} Clase membresia`;
const EXTRA = `${RUN_PREFIX} Agua membresia`;
const CUSTOMER = `${RUN_PREFIX} Cliente membresia`;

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
  await page.getByRole("button", { name: /Elegir|Consumidor final|Obligatorio/ }).first().click();
  const picker = dialog(page, "Cliente de la venta");
  await picker.getByPlaceholder("Buscar por nombre, documento o teléfono").fill(name);
  await picker.getByRole("button", { name: new RegExp(escapeRe(name)) }).first().click();
  await expect(picker).toHaveCount(0);
}

async function payCash(page: import("@playwright/test").Page): Promise<string | null> {
  const sheet = await openCheckout(page);
  await sheet.getByRole("button", { name: /^Efectivo/ }).first().click();
  await sheet.getByRole("button", { name: /^(Confirmar venta|Cobrar) \$/ }).first().click();
  return closeTicket(page);
}

type Membership = { id: string; periods_count: number; status: string; current_period_end: string };
type Credit = { id: string; membership_id: string | null; sessions_used: number; sessions_total: number };

test.describe("Membresías en el POS (PRD-30)", () => {
  test.skip(!ENABLED, "Membresías: sólo contra un stack local (escribe ventas)");
  requireSession();
  test.describe.configure({ mode: "serial" });

  let customerId = "";
  let packId = "";
  const sales: (string | null)[] = [];

  test.beforeAll(async ({ browser }) => {
    const [c] = (await rest("customers", { method: "POST", body: { name: CUSTOMER } })) as { id: string }[];
    customerId = c!.id;
    const [p] = (await rest("service_packs", {
      method: "POST",
      body: {
        name: PACK,
        sessions: 4,
        sessions_per_period: 4,
        period: "month",
        renewable: true,
        price: 1000,
        is_active: true,
      },
    })) as { id: string }[];
    packId = p!.id;
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    await createSimpleProduct(page, SERVICE, 3000);
    await createSimpleProduct(page, EXTRA, 500);
    await page.close();
  });

  test.afterAll(async ({ browser }) => {
    const now = new Date().toISOString();
    if (packId) await rest(`service_packs?id=eq.${packId}`, { method: "PATCH", body: { deleted_at: now, is_active: false } }).catch(() => undefined);
    if (customerId) await rest(`customers?id=eq.${customerId}`, { method: "PATCH", body: { deleted_at: now } }).catch(() => undefined);
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    for (const n of sales.reverse()) {
      if (n) await voidSale(page, n, `${RUN_PREFIX} limpieza membresía`).catch(() => undefined);
    }
    await deleteProduct(page, SERVICE).catch(() => undefined);
    await deleteProduct(page, EXTRA).catch(() => undefined);
    await page.close();
  });

  async function memberships(): Promise<Membership[]> {
    return (await rest(
      `customer_memberships?customer_id=eq.${customerId}&select=id,periods_count,status,current_period_end`,
    )) as Membership[];
  }

  test("vende la membresía y el cliente queda con 'Membresía activa hasta'", async ({ page }) => {
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await clearCart(page);
    await pickCustomer(page, CUSTOMER);

    await page.getByRole("button", { name: "Vender pack" }).click();
    const modal = dialog(page, "Vender paquete");
    const row = modal.getByRole("button", { name: new RegExp(escapeRe(PACK)) });
    await expect(row).toContainText("Membresía mensual · 4 sesiones por mes");
    await row.click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByText(PACK).first()).toBeVisible();
    sales.push(await payCash(page));

    await expect.poll(async () => (await memberships()).length, { timeout: 15_000 }).toBe(1);
    const m = (await memberships())[0]!;
    expect(m.status).toBe("active");
    expect(m.periods_count).toBe(1);

    await clearCart(page);
    if (await page.getByRole("button", { name: /Elegir|Consumidor final|Obligatorio/ }).first().isVisible()) {
      await pickCustomer(page, CUSTOMER);
    }
    await expect(page.getByTestId("pos-membership-chip")).toContainText(/Membresía activa hasta \d{2}\/\d{2}/, {
      timeout: 15_000,
    });
    await expect(page.getByTestId("pos-membership-chip")).toContainText("4 restantes");
  });

  test("'Usar sesión' cubre el servicio y descuenta una sesión del período", async ({ page }) => {
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await clearCart(page);
    await addToCart(page, SERVICE);
    await addToCart(page, EXTRA);
    await pickCustomer(page, CUSTOMER);

    const chip = page.getByTestId("pos-membership-chip");
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await chip.getByRole("button", { name: /Usar sesión/ }).click();
    await expect(page.getByText("Cubierto por el pack").first()).toBeVisible();
    await expect(chip).toContainText("3 restantes");
    sales.push(await payCash(page));

    await expect
      .poll(
        async () => {
          const credits = (await rest(
            `customer_pack_credits?customer_id=eq.${customerId}&select=id,membership_id,sessions_used,sessions_total`,
          )) as Credit[];
          return credits.find((c) => c.membership_id)?.sessions_used ?? -1;
        },
        { timeout: 15_000 },
      )
      .toBe(1);
  });

  test("'Renovar' con un toque suma un período desde el fin de lo pagado", async ({ page }) => {
    const before = (await memberships())[0]!;
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await clearCart(page);
    await pickCustomer(page, CUSTOMER);

    const chip = page.getByTestId("pos-membership-chip");
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await chip.getByRole("button", { name: /Renovar/ }).click();
    await expect(page.getByText(PACK).first()).toBeVisible();
    sales.push(await payCash(page));

    await expect.poll(async () => (await memberships())[0]?.periods_count ?? 0, { timeout: 15_000 }).toBe(2);
    const after = (await memberships())[0]!;
    expect(Date.parse(after.current_period_end)).toBeGreaterThan(Date.parse(before.current_period_end));
  });
});
