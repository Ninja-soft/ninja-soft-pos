import type { Page } from "@playwright/test";
import { test, expect } from "./support/fixtures";
import { appears, closeDialogs, dialog, gotoClean, QA_CUSTOMER } from "./support/app";
import { RUN_PREFIX } from "./support/env";
import { roleSkipReason, roleStorageState, type QaRole } from "./support/roles";

// OPS-28 · Permisos por rol en la UI (docs/06-permissions-roles.md §4) con el
// encargado y el solo lectura del tenant QA LOCAL (supabase/seed-e2e.sql). Las
// sesiones las exporta scripts/e2e-local-setup.mjs (E2E_MANAGER_* /
// E2E_VIEWER_*): sólo existen en e2e-full (o con `pnpm e2e:local`). En
// e2e-smoke, en el nightly y contra producción se saltea entero.
//
// Criterio: lo que la UI muestra habilitado y la base rechaza se marca
// `test.fail` (deuda de UX, sin tocar la UI en esta tarjeta). Cuando se
// arregle, Playwright avisa ("expected to fail") y se saca el test.fail.

const ROLE_LABEL: Record<QaRole, string> = { manager: "Encargado", viewer: "Solo lectura" };

/** Espera a que el menú del panel tenga el rol cargado (shell-ctx resuelto). */
async function shellReady(page: Page, role: QaRole) {
  await expect(
    page.getByRole("button", { name: new RegExp(`^Cuenta: .+, ${ROLE_LABEL[role]}$`) }).first(),
  ).toBeVisible();
}

/** Menú lateral del panel (el que tiene el link "Ventas"). */
function sideNav(page: Page) {
  return page
    .getByRole("navigation")
    .filter({ has: page.getByRole("link", { name: "Ventas", exact: true }) })
    .first();
}

// Con estos roles algunas lecturas del panel responden 4xx por permiso (lo
// esperable): el navegador lo loguea como "Failed to load resource".
const PERMISSION_4XX = /Failed to load resource: the server responded with a status of 40[0134]/;

/** Aviso fijo del rol solo lectura (components/permissions/RoleGate.tsx). */
function readOnlyBanner(page: Page) {
  return page.getByText("Modo solo lectura", { exact: true }).first();
}

test.describe("permisos por rol · solo lectura (viewer)", () => {
  test.use({ storageState: roleStorageState("viewer") });
  test.beforeEach(({ allowConsole }) => {
    const why = roleSkipReason("viewer");
    test.skip(why !== null, why ?? "");
    allowConsole(PERMISSION_4XX);
  });

  test("menú: sin Vender/Cobrar ni Panel del dueño, con el aviso de solo lectura", async ({ page }) => {
    await gotoClean(page, "/ventas");
    await shellReady(page, "viewer");
    await expect(readOnlyBanner(page)).toBeVisible();
    const nav = sideNav(page);
    await expect(nav.getByRole("link", { name: "Ventas", exact: true })).toBeVisible();
    // Acceso rápido "Vender" (o "Cobrar" con carrito): sólo roles que venden.
    await expect(page.getByRole("link", { name: /^Ir (a vender|al cobro)/ })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Panel del dueño", exact: true })).toHaveCount(0);
  });

  test("menú: no ve Configuración", async ({ page }) => {
    // PRD-73: "Configuración" es hideForReadOnly en AppShell (todas sus
    // secciones son escritura que la base le rechaza al solo lectura).
    await gotoClean(page, "/ventas");
    await shellReady(page, "viewer");
    const nav = sideNav(page);
    // El grupo de Configuración (Clientes, Reportes…) ya está pintado.
    await expect(nav.getByRole("link", { name: "Reportes", exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Configuración", exact: true })).toHaveCount(0);
  });

  test("ventas: Anular venta deshabilitado con el motivo", async ({ page }) => {
    await gotoClean(page, "/ventas");
    await shellReady(page, "viewer");
    // El seed deja ventas completadas de "E2E Cliente QA".
    const card = page
      .getByRole("listitem")
      .filter({ has: page.locator('[aria-label^="Venta "][aria-label$=", Completada"]') })
      .first();
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Más acciones" }).click();
    const item = page.getByRole("menuitem", { name: /Anular venta/ });
    await expect(item).toBeVisible();
    await expect(item).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByRole("menu").getByText("Tu usuario es de solo lectura")).toBeVisible();
    await page.keyboard.press("Escape");
  });

  test("productos: sin editor de precios y alta deshabilitada", async ({ page }) => {
    await gotoClean(page, "/productos");
    await shellReady(page, "viewer");
    await expect(readOnlyBanner(page)).toBeVisible();
    const create = page.getByRole("button", { name: "Nuevo producto" }).first();
    await expect(create).toBeVisible();
    await expect(create).toHaveAttribute("aria-disabled", "true");
    await expect(create).toHaveAttribute("title", /solo lectura/);
    // ADR-151: el editor rápido de precios (muestra costos) es de dueño o encargado.
    await expect(page.getByText("Editor de precios", { exact: true })).toHaveCount(0);
  });

  test("URL directa a Listas de precios: muestra el aviso de solo lectura", async ({ page }) => {
    // No hay pantalla de "sin permiso": lo que muestra hoy la app es el aviso
    // fijo "Modo solo lectura" arriba de la sección.
    await gotoClean(page, "/configuracion?seccion=precios");
    await shellReady(page, "viewer");
    await expect(readOnlyBanner(page)).toBeVisible();
    await expect(page.getByText("no modificar datos", { exact: false }).first()).toBeVisible();
  });

  test("Listas de precios: Nueva lista deshabilitada", async ({ page }) => {
    // PRD-73: PriceListsCard deshabilita el botón con el motivo (la base,
    // price_can_write, igual rechaza).
    await gotoClean(page, "/configuracion?seccion=precios");
    await shellReady(page, "viewer");
    const add = page.getByRole("button", { name: "Nueva lista" });
    await expect(add).toBeVisible();
    await expect(add).toBeDisabled({ timeout: 5_000 });
    await expect(add).toHaveAttribute("title", /solo lectura/);
    // PRD-74: Importar tampoco (y Actualizar precios, Activa, editar / eliminar).
    const importBtn = page.getByRole("button", { name: "Importar" });
    await expect(importBtn).toBeDisabled();
    await expect(importBtn).toHaveAttribute("title", /solo lectura/);
  });

  test("POS: sin Abrir caja ni cobro", async ({ page }) => {
    // PRD-73: el POS no ofrece abrir/cerrar caja ni cobrar al solo lectura
    // (la base rechaza open_cash_shift / create_sale): muestra el aviso.
    await gotoClean(page, "/pos");
    // En el POS el menú lateral arranca oculto: el rol se ve por el aviso.
    await expect(readOnlyBanner(page)).toBeVisible();
    await expect(
      page.getByLabel("Buscar producto").or(page.getByPlaceholder("Escaneá o tipeá PLU, código o nombre")).first(),
    ).toBeVisible();
    await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => undefined);
    await expect(page.getByTitle(/^(Cerrar caja \(arqueo\)|Abrir caja)$/)).toHaveCount(0, { timeout: 5_000 });
    await expect(page.getByRole("button", { name: /Abrí la caja para vender/ })).toHaveCount(0);
  });
});

test.describe("permisos por rol · encargado (manager)", () => {
  test.use({ storageState: roleStorageState("manager") });
  test.beforeEach(({ allowConsole }) => {
    const why = roleSkipReason("manager");
    test.skip(why !== null, why ?? "");
    allowConsole(PERMISSION_4XX);
  });

  test("anula una venta de un día anterior", async ({ page }) => {
    await gotoClean(page, "/ventas");
    await shellReady(page, "manager");
    // seed-e2e.sql (2b2): venta con débito a "E2E Cliente QA" de "QA Venta de
    // días anteriores" con la fecha 2 días atrás.
    await page.getByPlaceholder("N°, ticket o cliente").fill(QA_CUSTOMER);
    const card = page
      .getByRole("listitem")
      .filter({ hasText: "QA Venta de días anteriores" })
      .filter({ has: page.locator('[aria-label^="Venta "][aria-label$=", Completada"]') })
      .first();
    test.skip(
      !(await appears(card, 15_000)),
      "La venta de un día anterior del seed ya se anuló: regenerá la base (pnpm db:reset + pnpm e2e:local)",
    );
    await expect(card).not.toContainText(/\bhoy\b/i);
    await card.getByRole("button", { name: "Más acciones" }).click();
    const item = page.getByRole("menuitem", { name: /Anular venta/ });
    await expect(item).toBeVisible();
    await expect(item).not.toHaveAttribute("aria-disabled", "true");
    await item.click();
    const confirm = dialog(page, /^Anular venta/);
    await confirm.getByLabel("Motivo de anulación").fill(`${RUN_PREFIX} anulación de día anterior (encargado)`);
    await confirm.getByRole("button", { name: "Anular venta" }).click();
    await expect(page.getByText(/Venta \S+ anulada/).first()).toBeVisible();
    await closeDialogs(page);
    await expect(
      page
        .getByRole("listitem")
        .filter({ hasText: "QA Venta de días anteriores" })
        .filter({ has: page.locator('[aria-label^="Venta "][aria-label$=", Anulada"]') })
        .first(),
    ).toBeVisible();
  });

  test("no accede a la facturación de la plataforma (suscripción del dueño)", async ({ page }) => {
    await gotoClean(page, "/dashboard-team#suscripcion");
    await shellReady(page, "manager");
    await expect(page.getByText("Tu rol: Encargado")).toBeVisible();
    // Ve el resumen del panel, pero no la suscripción ni el cambio de plan
    // (las RPC de suscripción son del dueño).
    await expect(page.getByRole("region", { name: "Resumen" }).getByText("Uso del plan")).toBeVisible();
    await expect(page.getByRole("link", { name: "Ver o cambiar plan" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Suscripción y facturación/ })).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 2, name: "Suscripción", exact: true })).toHaveCount(0);
  });
});
