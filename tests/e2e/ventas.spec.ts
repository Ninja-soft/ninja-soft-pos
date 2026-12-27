import { test, expect, requireSession, settle } from "./support/fixtures";
import { appears, closeDialogs, gotoClean } from "./support/app";

// Ventas: detalle con la pestaña Cobros y el filtro "Con alertas"
// (contracargos y devoluciones de Mercado Pago, ADR-064). Sólo lectura.

test.describe("ventas", () => {
  requireSession();

  test("detalle de venta: pestaña Cobros", async ({ page }) => {
    await gotoClean(page, "/ventas");
    // Ventas rediseñada: lista de ventas (no tabla) con "Ticket" por venta.
    const ticketBtn = page.getByRole("list", { name: "Ventas" }).getByRole("button", { name: "Ticket" }).first();
    test.skip(!(await appears(ticketBtn, 8_000)), "El tenant QA no tiene ventas (corré pos.spec.ts antes)");
    await ticketBtn.click();

    const detail = page.getByRole("dialog").first();
    await expect(detail).toBeVisible();
    const tabs = detail.getByRole("radiogroup", { name: "Vista del detalle" });
    await expect(tabs.getByRole("radio", { name: "Ticket" })).toHaveAttribute("aria-checked", "true");
    await tabs.getByRole("radio", { name: "Cobros" }).click();

    // Los cobros se ven en la misma ventana (pestaña "Cobros"), no en otra (OPS-18).
    await expect(tabs.getByRole("radio", { name: "Cobros" })).toHaveAttribute("aria-checked", "true");
    await expect(detail.getByText(/^\d+ cobros?/).first()).toBeVisible();
    await expect(detail.getByText(/\$\s?[\d.]+,\d{2}/).first()).toBeVisible();
    // Volver a Ticket.
    await tabs.getByRole("radio", { name: "Ticket" }).click();
    await expect(tabs.getByRole("radio", { name: "Ticket" })).toHaveAttribute("aria-checked", "true");
    await closeDialogs(page);
  });

  test("filtro Con alertas", async ({ page }) => {
    await gotoClean(page, "/ventas");
    // Select propio (combobox + listbox), no un <select> nativo.
    const status = page.getByRole("combobox", { name: "Estado" });
    await expect(status).toBeVisible();
    await status.click();
    const alertsOpt = page.getByRole("listbox", { name: "Estado" }).getByRole("option", { name: /^Con alertas/ });
    test.skip(!(await appears(alertsOpt, 3_000)), "Filtro Con alertas (ADR-064) todavía no está desplegado");
    await alertsOpt.click();
    await expect(status).toContainText("Con alertas");

    // El link de los avisos (/ventas?alertas=1) deja el filtro aplicado.
    await gotoClean(page, "/ventas?alertas=1");
    await expect(status).toContainText("Con alertas");
    await settle(page);
    await expect(page.getByText("Error al cargar")).toHaveCount(0);
    // Con alertas: sólo ventas marcadas; sin alertas en QA: estado vacío del
    // filtro (no el de "todavía no vendiste") con "Limpiar filtros".
    const filteredEmpty = page.getByText("No hay ventas con alertas en este período");
    const alertSale = page
      .getByRole("list", { name: "Ventas" })
      .getByRole("listitem")
      .filter({ hasText: /contracargo|reclamo|devoluci|devuelto|reintegr/i });
    await expect(filteredEmpty.or(alertSale).first()).toBeVisible();
    if (await filteredEmpty.isVisible()) {
      await page.getByRole("button", { name: "Limpiar filtros" }).click();
    } else {
      await status.click();
      await page.getByRole("listbox", { name: "Estado" }).getByRole("option", { name: "Todos los estados" }).click();
    }
    await expect(status).toContainText("Todos los estados");
  });
});
