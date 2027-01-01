import ExcelJS from "exceljs";
import { test, expect, requireSession } from "./support/fixtures";
import { BASE_URL, RUN_PREFIX } from "./support/env";
import { dialog, gotoClean, productRow } from "./support/app";

// PRD-18 (ADR-308): importar productos desde Excel, verlos en el historial,
// simular deshacer (dry-run) y deshacer de verdad. El producto creado pasa a
// baja lógica y deja de aparecer en /productos.
//
// Escribe datos reales (productos y un lote de importación) y necesita el
// addon importacion_excel en el tenant QA y las migraciones 20270213120000 y
// 20270214100000. Por eso NO corre por defecto ni contra producción: sólo con
// E2E_IMPORTS=1 y BASE_URL local (stack local o una rama de Supabase).
//
//   E2E_IMPORTS=1 pnpm test:e2e tests/e2e/importaciones.spec.ts
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const ENABLED = process.env.E2E_IMPORTS === "1" && LOCAL;

const PRODUCT = `${RUN_PREFIX} Importado`;
const FILE = `e2e-importacion-${Date.now()}.xlsx`;

async function productsXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Productos");
  ws.addRow(["Nombre", "SKU", "Precio"]);
  ws.addRow([PRODUCT, `E2E-${Date.now()}`, 1234]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test.describe("Importaciones: deshacer desde el historial (PRD-18)", () => {
  test.skip(!ENABLED, "Importaciones: E2E_IMPORTS=1 y BASE_URL local (escribe datos; nunca contra producción)");
  requireSession();

  test("importar productos, simular deshacer y deshacer", async ({ page }) => {
    await gotoClean(page, "/importaciones");

    // Importar: Productos → subir → revisar → confirmar.
    const productos = page.getByRole("listitem").filter({ hasText: /^Productos/ }).first();
    await productos.getByRole("button", { name: /Importar/ }).click();
    const wizard = dialog(page, /Importar .* desde Excel/);
    await expect(wizard).toBeVisible();
    await wizard.locator('input[type="file"]').setInputFiles({
      name: FILE,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: await productsXlsx(),
    });
    await wizard.getByRole("button", { name: "Continuar" }).click();
    await wizard.getByRole("button", { name: /Importar 1 fila/ }).click();
    await expect(wizard.getByText("Importación terminada")).toBeVisible();
    await expect(wizard.getByText(/Historial de importaciones/)).toBeVisible();
    await wizard.getByRole("button", { name: "Listo" }).click();

    await productRow(page, PRODUCT);

    // Historial: el lote aparece con el archivo.
    await gotoClean(page, "/importaciones");
    const lote = page.getByRole("list", { name: "Importaciones" }).getByRole("listitem").filter({ hasText: FILE });
    await expect(lote).toBeVisible();
    await lote.getByRole("button", { name: /Ver detalle/ }).click();
    const detalle = dialog(page, /Detalle: Productos/);
    await expect(detalle.getByText(PRODUCT)).toBeVisible();
    await detalle.getByRole("button", { name: "Cerrar" }).first().click();

    // Simular (no escribe) y deshacer.
    await lote.getByRole("button", { name: /Simular deshacer/ }).click();
    const deshacer = dialog(page, /Deshacer: Productos/);
    await expect(deshacer.getByText(/todavía no se cambió nada/)).toBeVisible();
    await expect(deshacer.getByText(/Se van a revertir 1 fila/)).toBeVisible();
    await deshacer.getByRole("button", { name: /Deshacer 1 fila/ }).click();
    await expect(deshacer.getByText(/Se revirtieron 1 fila/)).toBeVisible();
    await deshacer.getByRole("button", { name: "Listo" }).click();
    await expect(lote.getByText("Deshecha", { exact: true })).toBeVisible();

    // El producto quedó dado de baja (no aparece en el catálogo).
    await gotoClean(page, "/productos");
    await page.getByPlaceholder("Buscar por nombre, SKU o código…").fill(PRODUCT);
    await expect(page.getByRole("row").filter({ hasText: PRODUCT })).toHaveCount(0);
  });
});
