// =============================================================================
// Edge Function: nave_webhook: notificaciones de Nave (F8 · H21c, ADR-030).
// verify_jwt = false (lo llama Nave). Esta URL se informa a Nave en el
// onboarding (una para sandbox y otra para producción; no viaja por request):
//   {SUPABASE_URL}/functions/v1/nave_webhook
//
//   * POST {payment_id, payment_check_url, external_payment_id} → NUNCA se
//     confía en el cuerpo: external_payment_id ubica el intent local (uuid,
//     provider 'nave' | 'nave_point'); la URL a consultar se valida contra los
//     hosts Nave del ambiente del tenant (anti-SSRF) o se construye desde la
//     base confiable con el payment_id; GET autenticado con el token del
//     tenant; sólo APPROVED + correlación + monto exacto acredita. Idempotente
//     (transiciones condicionales): los reintentos de Nave no duplican nada.
//   * POST {payment_request_id, status, disabled_reason, external_payment_id}
//     (baja de una intención Point) → se re-consulta la payment_request.
//   * GET ?view=return → pantalla neutra de "volver" del checkout hosted
//     (callback_url): NO confirma el pago.
//
// Respuestas: 200 cuando la notificación quedó procesada o es descartable
// (payload inválido / intent ajeno); 5xx ante fallas transitorias de Nave para
// que Nave reintente (10 s, 70 s, 490 s, …).
//
// OPS-24: el handler vive en _shared/naveWebhookHandler.ts (handleNaveWebhook,
// testeado con Vitest en tests/unit/naveWebhook.test.ts); acá sólo se aplica
// el límite por IP y se arman las dependencias reales.
// =============================================================================
import { clientIp, createIpLimiter, IP_LIMIT_WINDOW_MS, IP_LIMITS, IP_RATE_LIMITED_NOTE } from "../_shared/requestGuard.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import {
  type Admin,
  INTENT_COLS,
  channelOf,
  loadNaveConnection,
  syncIntent,
  verifyAndApply,
} from "../_shared/nave_server.ts";
import { intentSecretScope } from "../_shared/paymentSecrets.ts";
import { handleNaveWebhook } from "../_shared/naveWebhookHandler.ts";
import type { WebhookDbPort } from "../_shared/webhookDbPort.ts";
import { withWebhookLog } from "../_shared/webhookLog.ts";

// SEC-30 (ADR-202): sólo límite por IP (URL fija por cuenta: no hay token por
// cobro). En memoria por isolate, en los POST; al pasarse responde 200 sin
// procesar (que el proveedor no reintente en loop).
const limiter = createIpLimiter(IP_LIMITS.webhook, IP_LIMIT_WINDOW_MS);

const ok = () => new Response("ok", { status: 200 });
const asAdmin = (db: WebhookDbPort) => db as unknown as Admin;

Deno.serve(withWebhookLog("nave", "nave_webhook", (req: Request, wh) => {
  if (req.method === "POST" && !limiter.hit(clientIp(req))) {
    wh.note(IP_RATE_LIMITED_NOTE);
    return ok();
  }
  return handleNaveWebhook(req, wh, {
    db: () =>
      createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
        { auth: { persistSession: false } },
      ) as unknown as WebhookDbPort,
    intentColumns: INTENT_COLS,
    channelOf,
    secretScope: (db, intentId) => intentSecretScope(db, intentId),
    loadConnection: (db, tenantId, opts) => loadNaveConnection(asAdmin(db), tenantId, opts),
    syncIntent: (db, conn, row, source) => syncIntent(asAdmin(db), conn, row, source),
    verifyAndApply: (db, conn, row, url, source) => verifyAndApply(asAdmin(db), conn, row, url, source),
  });
}));
