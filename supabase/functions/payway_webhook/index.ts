// =============================================================================
// Edge Function: payway_webhook (F8 · H17). verify_jwt = false.
//
// Hoy NO es parte del flujo de cobro: el checkout propio (/pagar + Edge
// payway_checkout) aprueba de forma SINCRÓNICA con la respuesta de POST
// /payments, y el poll del POS (Edge payway action status) re-verifica los
// pagos en revisión con row.mp_payment_id. No se manda notifications_url.
// Se mantiene inofensivo por compatibilidad (links viejos del formulario
// hosted y notificaciones configuradas a mano en el panel del comercio):
//   * GET  ?view=success|cancel → pantalla neutra de retorno.
//   * POST ?i=<12 hex del intent> → NUNCA acredita a ciegas: toma el id de
//     pago del cuerpo y re-verifica contra GET {v2}/payments/{id} con la apikey
//     privada del tenant (approved + monto EXACTO en centavos +
//     site_transaction_id == intent). Lógica en _shared/payway.ts.
//
// OPS-24: el handler vive en _shared/paywayWebhookHandler.ts
// (handlePaywayWebhook, testeado con Vitest en tests/unit/paywayWebhook.test.ts);
// acá sólo se aplica el límite por IP y se arman las dependencias reales.
// =============================================================================
import { clientIp, createIpLimiter, IP_LIMIT_WINDOW_MS, IP_LIMITS, IP_RATE_LIMITED_NOTE } from "../_shared/requestGuard.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { intentSecretScope, loadProviderSecret } from "../_shared/paymentSecrets.ts";
import { handlePaywayWebhook } from "../_shared/paywayWebhookHandler.ts";
import type { WebhookDbPort } from "../_shared/webhookDbPort.ts";
import { withWebhookLog } from "../_shared/webhookLog.ts";

// SEC-30 (ADR-202): sólo límite por IP (URL fija por cuenta: no hay token por
// cobro). En memoria por isolate, en los POST; al pasarse responde 200 sin
// procesar (que el proveedor no reintente en loop).
const limiter = createIpLimiter(IP_LIMITS.webhook, IP_LIMIT_WINDOW_MS);

Deno.serve(withWebhookLog("payway", "payway_webhook", (req: Request, wh) => {
  if (req.method === "POST" && !limiter.hit(clientIp(req))) {
    wh.note(IP_RATE_LIMITED_NOTE);
    return new Response("ok", { status: 200 });
  }
  return handlePaywayWebhook(req, wh, {
    db: () => {
      const url = Deno.env.get("SUPABASE_URL")!;
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
      return createClient(url, serviceKey, { auth: { persistSession: false } }) as unknown as WebhookDbPort;
    },
    secretScope: (db, intentId) => intentSecretScope(db, intentId),
    loadProviderSecret: (db, tenantId, providerKey, opts) => loadProviderSecret(db, tenantId, providerKey, opts),
    fetch: (url, init) => fetch(url, init),
  });
}));
