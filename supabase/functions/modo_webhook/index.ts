// =============================================================================
// Edge Function: modo_webhook — recibe notificaciones de MODO (público, sin
// JWT: lo llama MODO). verify_jwt = false. PAY-02: dialecto real del SDK
// oficial — aviso {id, external_intention_id, status}; el intent sale de
// external_intention_id (y, si viene, tiene que coincidir con ?intent=<id>).
//
// Re-consulta la intención a MODO (GET /ecommerce/payment-intention/{id}, token
// de /middleman/token: mismo cliente que modo_create_qr) con las credenciales
// del negocio: sólo se aplica el estado que devuelve MODO (ACCEPTED además con
// el monto esperado). SEC-63: si la re-consulta falla
// (red, timeout, HTTP no-2xx) responde 503 para que MODO reintente y no aplica
// nada del cuerpo; antes aplicaba rejected / cancelled / expired sin verificar.
//
// La lógica vive en _shared/modoWebhookHandler.ts (handleModoWebhook, testeada
// con Vitest en tests/unit/modoWebhook.test.ts); acá sólo se arman las
// dependencias reales; el dialecto y la decisión, en _shared/modo.ts.
// =============================================================================
import { clientIp, createIpLimiter, IP_LIMIT_WINDOW_MS, IP_LIMITS, IP_RATE_LIMITED_NOTE } from "../_shared/requestGuard.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { intentSecretScope, loadProviderSecret } from "../_shared/paymentSecrets.ts";
import { handleModoWebhook, type ModoSecrets, type ModoWebhookDb } from "../_shared/modoWebhookHandler.ts";
import { withWebhookLog } from "../_shared/webhookLog.ts";

// SEC-30 (ADR-202): sólo límite por IP (URL fija por cuenta: no hay token por
// cobro). En memoria por isolate, en los POST; al pasarse responde 200 sin
// procesar (que el proveedor no reintente en loop).
const limiter = createIpLimiter(IP_LIMITS.webhook, IP_LIMIT_WINDOW_MS);

// Bases: las de _shared/modo.ts según el switch Sandbox del intent, con los
// mismos overrides por env que modo_create_qr.
const MODO_BASES = {
  prod: Deno.env.get("MODO_API_BASE") ?? null,
  preprod: Deno.env.get("MODO_API_BASE_PREPROD") ?? null,
};

Deno.serve(withWebhookLog("modo", "modo_webhook", (req: Request, wh) => {
  if (req.method === "POST" && !limiter.hit(clientIp(req))) {
    wh.note(IP_RATE_LIMITED_NOTE);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  return handleModoWebhook(req, wh, {
    db: () => {
      const url = Deno.env.get("SUPABASE_URL")!;
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
      return createClient(url, serviceKey, { auth: { persistSession: false } }) as unknown as ModoWebhookDb;
    },
    loadSecret: async (db, tenantId, intentId) => {
      const row = await loadProviderSecret(db, tenantId, "modo", {
        scopeStoreId: await intentSecretScope(db, intentId),
      });
      return (row?.secrets ?? null) as ModoSecrets | null;
    },
    fetch: (url, init) => fetch(url, init),
    bases: MODO_BASES,
    log: { error: (message, data) => console.error(message, data) },
  });
}));
