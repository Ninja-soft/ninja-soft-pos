// =============================================================================
// Edge Function: getnet_webhook · notificaciones + retorno del checkout de
// Getnet Argentina (F8 · H18, ADR-031, ADR-065). verify_jwt = false (la llaman
// Getnet y el navegador del cliente).
//
//   * GET  ?view=success|failed → pantalla neutra de retorno para el cliente
//     (redirect_urls de la orden). El POS se entera por su propio poll.
//   * POST ?intent=<uuid> → webhookUrl por orden (API Geopagos).
//   * POST sin ?intent → webhook de Web Checkout (URL única del comercio,
//     configurada en el Portal Getnet): el cobro se busca por el
//     payment_intent_id del cuerpo (preference_id del intent).
//   En los dos casos NUNCA confía en el cuerpo: re-consulta la orden con el
//   token del tenant y acredita sólo con la confirmación de la API y el monto
//   verificado. Idempotente: updates condicionales por estado; un intent ya
//   approved no se toca. Un intent que el POS dio por rechazado puede pasar a
//   approved si Getnet lo confirma (queda en la conciliación como cobro sin
//   venta). 200 salvo falla transitoria de Getnet o de la base: 503 para
//   que reintente (PAY-29, ADR-225); lo permanente nunca se reintenta.
//   * SEC-30 (ADR-202): la webhookUrl por orden (?intent=) lleva `&t=` (HMAC
//     del intent, _shared/hookToken.ts); sin token válido → 200 sin
//     re-consultar (nota `bad_token`). El aviso de Web Checkout (URL única del
//     Portal) no lleva token: sólo el límite por IP. Más de IP_LIMITS.webhook
//     POST/min por IP (por isolate) → 200 sin procesar (`ip_rate_limited`).
//
// OPS-24: la lógica vive en _shared/getnetWebhookHandler.ts
// (handleGetnetWebhook, testeada con Vitest en tests/unit/getnetWebhook.test.ts);
// acá sólo se aplica el límite por IP y se arman las dependencias reales.
// =============================================================================
import { clientIp, createIpLimiter, IP_LIMIT_WINDOW_MS, IP_LIMITS, IP_RATE_LIMITED_NOTE } from "../_shared/requestGuard.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { getnetAuth, loadGetnetSlot } from "../_shared/getnet_server.ts";
import { intentSecretScope } from "../_shared/paymentSecrets.ts";
import { handleGetnetWebhook } from "../_shared/getnetWebhookHandler.ts";
import type { WebhookDbPort } from "../_shared/webhookDbPort.ts";
import { withWebhookLog } from "../_shared/webhookLog.ts";
import { WEBHOOK_PROVIDER_TIMEOUT_MS, withTimeout } from "../_shared/webhookRetry.ts";

// PAY-29 (ADR-225): los pedidos de token también tienen tope (red colgada →
// intento con http_status 0 → 503 para que Getnet reintente).
const tokenFetch = withTimeout((input, init) => fetch(input, init), WEBHOOK_PROVIDER_TIMEOUT_MS);

const ok = () => new Response("ok", { status: 200 });

// SEC-30 (ADR-202): límite por IP (en memoria por isolate) en los POST. Al
// pasarse responde 200 sin procesar (que el proveedor no reintente en loop).
// Las GET (retorno del navegador) y los demás métodos no cuentan, como antes.
const limiter = createIpLimiter(IP_LIMITS.webhook, IP_LIMIT_WINDOW_MS);

Deno.serve(withWebhookLog("getnet", "getnet_webhook", (req: Request, wh) => {
  if (req.method === "POST" && !limiter.hit(clientIp(req))) {
    wh.note(IP_RATE_LIMITED_NOTE);
    return ok();
  }
  return handleGetnetWebhook(req, wh, {
    db: () => {
      const url = Deno.env.get("SUPABASE_URL")!;
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
      return createClient(url, serviceKey, { auth: { persistSession: false } }) as unknown as WebhookDbPort;
    },
    secretScope: (db, intentId) => intentSecretScope(db, intentId),
    loadSlot: (db, tenantId, slot, opts) => loadGetnetSlot(db, tenantId, slot, opts),
    auth: (db, tenantId, row, fn) => getnetAuth(db, tenantId, row, fn, tokenFetch),
    fetch: (input, init) => fetch(input, init),
    log: { error: (...args: unknown[]) => console.error(...args) },
  });
}));
