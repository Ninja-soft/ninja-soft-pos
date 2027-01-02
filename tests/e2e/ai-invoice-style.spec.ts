import { test, expect, requireSession, settle } from "./support/fixtures";
import { fulfillJson } from "./support/mocks";
import { buildInvoiceStyleProposal } from "../../supabase/functions/_shared/invoiceStyle";

// PLT-03 · H88 (ADR-322): la IA propone un diseño de comprobante y el usuario
// lo aplica desde el chat. La Edge ai_assistant está MOCKEADA (ni LLM ni
// escritura real): la primera llamada devuelve la propuesta firmada de mentira
// y la segunda (`apply_pending_action`) responde ok. También se mockea
// ai_available (acceso al asistente) y el historial (vacío) para no depender
// del add-on del tenant QA.

const PROPOSAL_ID = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";

function pendingAction() {
  const p = buildInvoiceStyleProposal({ model: "clasico", show_logo: false, font: "serif" }, {}, "#2563EB", {
    pro: false,
    unbranded: false,
  });
  return {
    kind: "invoice_style",
    proposal_id: PROPOSAL_ID,
    patch: p.patch,
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    sig: "e2e".padEnd(43, "x"),
    preview: { ...p, brand: { accent: "#2563EB", logo_url: null } },
  };
}

test.describe("asistente IA: aplicar diseño de comprobante", () => {
  requireSession();

  test("propuesta → Aplicar manda sólo lo firmado y queda aplicada", async ({ page }, testInfo) => {
    const action = pendingAction();
    const applyBodies: Record<string, unknown>[] = [];

    await page.route("**/rest/v1/rpc/ai_available*", (route) => fulfillJson(route, true));
    await page.route("**/rest/v1/ai_conversations*", (route) =>
      route.request().method() === "GET" ? fulfillJson(route, []) : route.fallback(),
    );
    await page.route("**/functions/v1/ai_assistant", async (route) => {
      const req = route.request();
      if (req.method() === "OPTIONS") return route.fulfill({ status: 200, body: "ok" });
      const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
      if (body.action === "apply_pending_action") {
        applyBodies.push(body);
        return fulfillJson(route, { ok: true, proposal_id: PROPOSAL_ID });
      }
      return fulfillJson(route, {
        reply: "Te propongo este diseño. ¿Lo aplico?",
        tools_used: ["propose_invoice_style"],
        conversation_id: null,
        pending_action: action,
      });
    });

    await page.goto("/dashboard");
    await settle(page);
    const bubble = page.getByRole("button", { name: "Abrir asistente IA" });
    await expect(bubble).toBeVisible({ timeout: 30_000 });
    await bubble.click();
    const panel = page.getByRole("dialog", { name: "Asistente IA" });
    await expect(panel).toBeVisible();

    await panel.getByLabel("Mensaje para el asistente").fill("Quiero una factura con letra serif y sin logo");
    await panel.getByRole("button", { name: "Enviar mensaje" }).click();

    const card = panel.getByRole("region", { name: "Propuesta de diseño de comprobante" });
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(card.getByText("Sin aplicar")).toBeVisible();
    await testInfo.attach("antes", { body: await card.screenshot(), contentType: "image/png" });

    await card.getByRole("button", { name: "Aplicar" }).click();
    await expect(card.getByText("Aplicada")).toBeVisible();
    await testInfo.attach("despues", { body: await card.screenshot(), contentType: "image/png" });

    expect(applyBodies).toHaveLength(1);
    const sent = applyBodies[0]?.pending_action as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["expires_at", "kind", "patch", "proposal_id", "sig"]);
    expect(sent.patch).toEqual(action.patch);
  });
});
