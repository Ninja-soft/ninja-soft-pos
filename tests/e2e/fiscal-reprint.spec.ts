import type { Route } from "@playwright/test";
import { test, expect, requireSession } from "./support/fixtures";
import { appears, closeDialogs, gotoClean } from "./support/app";
import { fulfillJson, wantsObject } from "./support/mocks";

// FIS-002 · ADR-232: el ticket de una venta fiscal se actualiza solo cuando
// llega el CAE y, si lo impreso era provisorio, ofrece "Reimprimir con CAE"
// (nunca reimprime solo). El comprobante fiscal se simula en el navegador con
// page.route sobre `fiscal_documents`: no se toca ARCA ni se escribe la base.
//
// No corre en CI (opt-in): E2E_FISCAL_REPRINT=1 pnpm test:e2e tests/e2e/fiscal-reprint.spec.ts

test.describe("ticket con CAE y reimpresión", () => {
  requireSession();
  test.skip(process.env.E2E_FISCAL_REPRINT !== "1", "Opt-in: E2E_FISCAL_REPRINT=1");

  test("provisorio → CAE: se actualiza sin recargar y ofrece reimprimir", async ({ page }) => {
    let approved = false;
    let saleId = "";
    const doc = () => ({
      id: "00000000-0000-4000-8000-00000000f002",
      sale_id: saleId,
      return_id: null,
      origin: "sale",
      environment: "homologacion",
      store_id: null,
      cbte_letter: "B",
      cbte_tipo: 6,
      pto_vta: 3,
      cbte_nro: approved ? 45 : null,
      cbte_fch: null,
      imp_total: 1000,
      status: approved ? "aprobado" : "pendiente",
      attempts: 1,
      next_attempt_at: null,
      dead_letter_at: null,
      cae: approved ? "75123456789012" : null,
      cae_vto: approved ? "2026-12-31" : null,
      qr_url: approved ? "https://www.afip.gob.ar/fe/qr/?p=e2e" : null,
      last_error_code: approved ? null : "wsaa_timeout",
      last_error_msg: approved ? null : "ARCA no responde",
      observations: null,
      emission_type: "CAE",
      inform_status: null,
      informed_at: null,
      approved_at: approved ? new Date().toISOString() : null,
      created_at: new Date().toISOString(),
    });
    await page.route(/\/rest\/v1\/fiscal_documents(\?|$)/, (route: Route) => {
      const m = /sale_id=(?:eq\.|in\.\()([0-9a-f-]{36})/.exec(route.request().url());
      if (m && !saleId) saleId = m[1]!;
      const row = doc();
      return fulfillJson(route, wantsObject(route.request()) ? row : [row]);
    });
    // Impresión del navegador: se cuenta, no se abre el diálogo.
    await page.addInitScript(() => {
      (window as unknown as { __prints: number }).__prints = 0;
      window.print = () => {
        (window as unknown as { __prints: number }).__prints++;
      };
    });
    const prints = () => page.evaluate(() => (window as unknown as { __prints: number }).__prints);

    await gotoClean(page, "/ventas");
    const ticketBtn = page.getByRole("list", { name: "Ventas" }).getByRole("button", { name: "Ticket" }).first();
    test.skip(!(await appears(ticketBtn, 8_000)), "El tenant QA no tiene ventas (corré pos.spec.ts antes)");
    await ticketBtn.click();
    const detail = page.getByRole("dialog").first();

    await detail.getByRole("button", { name: /Imprimir provisorio/ }).click();
    await expect(detail.getByText("Comprobante provisorio")).toBeVisible();
    await expect.poll(prints).toBeGreaterThanOrEqual(1);
    const before = await prints();
    await page.screenshot({ path: "test-results/e2e/fiscal-reprint-antes.png" });

    approved = true;
    await expect(detail.getByText("Llegó el CAE")).toBeVisible({ timeout: 20_000 });
    await expect(detail.getByText("Comprobante provisorio")).toHaveCount(0);
    await expect(detail.getByText(/Factura B N° 00003-00000045/)).toBeVisible();
    await page.screenshot({ path: "test-results/e2e/fiscal-reprint-despues.png" });
    expect(await prints()).toBe(before);

    await detail.getByRole("button", { name: /Reimprimir con CAE/ }).click();
    await expect.poll(prints).toBe(before + 1);
    await expect(detail.getByText("Llegó el CAE")).toHaveCount(0);
    await closeDialogs(page);
  });
});
