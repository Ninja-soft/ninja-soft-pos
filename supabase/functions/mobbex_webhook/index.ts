// =============================================================================
// Edge Function: mobbex_webhook: recibe notificaciones de Mobbex (público, sin
// JWT). Identifica el intent por ?intent=<id>.
//
// ANTIFRAUDE (espeja mp_webhook): NO confía en el body. Con las credenciales
// Mobbex del tenant (payment_secrets, las mismas que usó mobbex_create_qr)
// re-consulta la operación REAL y sólo entonces decide:
//   1. Operación: GET /p/operations/{data.payment.id del body} y, si no se
//      resuelve (Mobbex responde HTTP 200 con result:false), GET
//      /p/entity/operations?reference=<intentId> (docs[]). NUNCA el id del
//      checkout (CHK:…): no es una operación (GENERIC:EFCS en la API real).
//   2. reference de la operación == intentId.
//   3. Estado (status.code u `status` plano, número o string): 200/300/301 =
//      aprobado; 0/1/2/3/100/210 = pendiente; resto = rechazo.
//   4. Monto pedido (requestedTotal, o total) == mp_payment_intents.amount.
// El checkout se crea con webhooksType "final" (no llegan intentos fallidos);
// igual, un rechazo con el checkout abierto deja el intent PENDIENTE (el
// cliente puede reintentar) y sólo `checkout:expired` sin pago aprobado lo
// rechaza. Si no se puede verificar, NO se acredita. 200 salvo falla
// transitoria de Mobbex o de la base: 503 para que reintente (PAY-29, ADR-225).
// Lógica pura en _shared/mobbex.ts (tests/unit/mobbexSandbox.test.ts).
// SEC-30 (ADR-202): el webhook del checkout lleva `&t=` (HMAC del intent,
// _shared/hookToken.ts); sin token válido → 200 sin re-consultar (nota
// `bad_token`). Más de IP_LIMITS.webhook POST/min por IP (por isolate) → 200
// sin procesar (nota `ip_rate_limited`).
//
// OPS-24: el handler vive en _shared/mobbexWebhookHandler.ts
// (handleMobbexWebhook, testeado con Vitest en tests/unit/mobbexWebhook.test.ts);
// acá sólo se aplica el límite por IP y se arman las dependencias reales.
// =============================================================================
import { clientIp, createIpLimiter, IP_LIMIT_WINDOW_MS, IP_LIMITS, IP_RATE_LIMITED_NOTE } from "../_shared/requestGuard.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { intentSecretScope, loadProviderSecret } from "../_shared/paymentSecrets.ts";
import { handleMobbexWebhook } from "../_shared/mobbexWebhookHandler.ts";
import type { WebhookDbPort } from "../_shared/webhookDbPort.ts";
import { withWebhookLog } from "../_shared/webhookLog.ts";

// SEC-30 (ADR-202): límite por IP (en memoria por isolate) en los POST con
// ?intent (los demás responden 200 sin procesar y no cuentan, como antes). Al
// pasarse responde 200 sin procesar (que el proveedor no reintente en loop).
const limiter = createIpLimiter(IP_LIMITS.webhook, IP_LIMIT_WINDOW_MS);

Deno.serve(withWebhookLog("mobbex", "mobbex_webhook", (req: Request, wh) => {
  // Mismo orden que antes: el URL se parsea dentro del try del handler; si
  // fallara acá, el handler responde como siempre (200 + "unexpected").
  let intentId: string | null = null;
  try {
    intentId = new URL(req.url).searchParams.get("intent");
  } catch {
    /* lo resuelve el handler */
  }
  if (intentId && req.method === "POST" && !limiter.hit(clientIp(req))) {
    wh.note(IP_RATE_LIMITED_NOTE);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  return handleMobbexWebhook(req, wh, {
    db: () => {
      const url = Deno.env.get("SUPABASE_URL")!;
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
      return createClient(url, serviceKey, { auth: { persistSession: false } }) as unknown as WebhookDbPort;
    },
    secretScope: (db, intentId) => intentSecretScope(db, intentId),
    loadProviderSecret: (db, tenantId, providerKey, opts) => loadProviderSecret(db, tenantId, providerKey, opts),
    fetch: (url, init) => fetch(url, init),
    log: { error: (...args: unknown[]) => console.error(...args) },
  });
}));
