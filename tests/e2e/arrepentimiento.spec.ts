import { test, expect, requireSession } from "./support/fixtures";
import { BASE_URL } from "./support/env";

// FIS-055 (ADR-237) · Botón de arrepentimiento (Res. 424/2020 SCI, Ley 24.240
// art. 34). Página pública sin registro; el link se ve desde la página de
// inicio (/ redirige a /login) en un celular de 360 px.

const CODE_RE = /^ARR-\d{6}-[0-9A-F]{6}$/;
// La prueba contra la base crea un pedido y encola un email: sólo contra el
// stack local de CI (mismo flag que los specs que escriben datos), nunca contra
// producción ni en el nightly.
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const WRITES = process.env.E2E_PEDIDOS === "1" && LOCAL;

test.describe("arrepentimiento · página pública", () => {
  test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 360, height: 740 } });

  test("el link se ve en la página de inicio a 360 px y lleva a la página sin sesión", async ({ page }) => {
    await page.goto("/login");
    const link = page.getByRole("link", { name: "Botón de arrepentimiento" });
    await link.scrollIntoViewIfNeeded();
    await expect(link).toBeVisible();
    const box = await link.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 360).toBe(true);
    await link.click();
    await expect(page).toHaveURL(/\/arrepentimiento$/);
    await expect(page.getByRole("heading", { level: 1, name: "Botón de arrepentimiento" })).toBeVisible();
  });

  test("valida sin llamar a la base y muestra el código al enviar", async ({ page }) => {
    let calls = 0;
    let body: Record<string, unknown> | null = null;
    await page.route("**/rest/v1/rpc/public_withdrawal_request", (route) => {
      calls++;
      body = route.request().postDataJSON() as Record<string, unknown>;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, code: "ARR-261227-4F9C2A" }),
      });
    });
    await page.goto("/arrepentimiento");
    await page.getByRole("button", { name: "Enviar pedido de arrepentimiento" }).click();
    await expect(page.getByText("Revisá el email.").first()).toBeVisible();
    expect(calls).toBe(0);

    await page.getByLabel("Email con el que contrataste").fill("cliente@example.com");
    await page.getByLabel("CUIT o DNI del titular").fill("20-12345678-9");
    await page.getByRole("button", { name: "Enviar pedido de arrepentimiento" }).click();
    await expect(page.getByTestId("withdrawal-code")).toHaveText("ARR-261227-4F9C2A");
    expect(calls).toBe(1);
    expect(body).toMatchObject({ p_email: "cliente@example.com", p_doc: "20123456789", p_website: null });
  });

  test("si la base limita, muestra el aviso", async ({ page, allowConsole }) => {
    allowConsole(/status of 400|Failed to load resource/);
    await page.route("**/rest/v1/rpc/public_withdrawal_request", (route) =>
      route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ message: "rate_limited", code: "P0001" }) }),
    );
    await page.goto("/arrepentimiento");
    await page.getByLabel("Email con el que contrataste").fill("cliente@example.com");
    await page.getByLabel("CUIT o DNI del titular").fill("12345678");
    await page.getByRole("button", { name: "Enviar pedido de arrepentimiento" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "demasiados pedidos" })).toBeVisible();
  });
});

test.describe("arrepentimiento · contra la base", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("la RPC real devuelve un código de identificación", async ({ page }) => {
    test.skip(!WRITES, "Escribe datos: E2E_PEDIDOS=1 y BASE_URL local (nunca contra producción)");
    requireSession();
    await page.goto("/arrepentimiento");
    await page.getByLabel("Email con el que contrataste").fill(`e2e-arr-${process.env.E2E_RUN_ID}@test.local`);
    await page.getByLabel("CUIT o DNI del titular").fill("27333444");
    await page.getByRole("button", { name: "Enviar pedido de arrepentimiento" }).click();
    await expect(page.getByTestId("withdrawal-code")).toHaveText(CODE_RE);
  });
});
