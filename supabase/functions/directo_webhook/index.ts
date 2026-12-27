// =============================================================================
// Edge Function: directo_webhook · notificaciones de órdenes de Directo
// (F8 · ADR-181, API Ecommerce 2.0). verify_jwt = false (la llama Directo, vía
// hooks.soft.ninja/directo).
//
//   * POST ?intent=<uuid> → notifyUrl de la orden, cuerpo { notification_id }.
//     NUNCA confía en el cuerpo: el id sólo indica qué notificación
//     re-consultar (GET /api/v1/services/get_by_notification/{id}) con la
//     credencial del negocio (o sucursal) con la que se creó el cobro. Acredita
//     sólo status Success + merchantOrderId = el de la orden guardada en el
//     intent. Cancel → cancelled; Pending → sigue. Idempotente (updates
//     condicionales; un intent approved no se toca). Siempre 200 para que
//     Directo no reintente en loop.
//   * SEC-30 (ADR-202): el notifyUrl lleva `&t=` (HMAC del intent,
//     _shared/hookToken.ts). Sin token válido → 200 sin re-consultar (nota
//     `bad_token`). Más de IP_LIMITS.webhook POST/min por IP (por isolate) →
//     200 sin procesar (nota `ip_rate_limited`).
//   * GET ?view=success|failed → pantalla neutra para órdenes viejas (ADR-041)
//     que todavía apuntan acá. Las nuevas regresan a /pagar/listo.
// =============================================================================
import { clientIp, createIpLimiter, IP_LIMIT_WINDOW_MS, IP_LIMITS, IP_RATE_LIMITED_NOTE, readJsonLimited } from "../_shared/requestGuard.ts";
import { checkHookToken } from "../_shared/hookToken.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { extractNotificationId } from "../_shared/directo.ts";
import { INTENT_COLS, loadCreds, syncIntent, type IntentRow } from "../_shared/directo_server.ts";
import { intentSecretScope } from "../_shared/paymentSecrets.ts";
import { withWebhookLog } from "../_shared/webhookLog.ts";

const html = (body: string) =>
  new Response(
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>NinjaPos</title><style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100dvh;margin:0;background:#f6f5fc;color:#15111f}main{text-align:center;padding:2rem}h1{font-size:1.4rem}</style></head><body><main>${body}</main></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ok = () => new Response("ok", { status: 200 });

// SEC-30 (ADR-202): límite por IP (en memoria por isolate) en los POST. Al
// pasarse responde 200 sin procesar (que el proveedor no reintente en loop).
const limiter = createIpLimiter(IP_LIMITS.webhook, IP_LIMIT_WINDOW_MS);

Deno.serve(withWebhookLog("directo", "directo_webhook", async (req: Request, wh) => {
  const reqUrl = new URL(req.url);

  if (req.method === "GET") {
    if (reqUrl.searchParams.get("view") === "failed") {
      return html("<h1>Pago no completado</h1><p>Avisale al cajero para reintentar el cobro.</p>");
    }
    return html(
      "<h1>¡Listo!</h1><p>Si Directo aprobó el crédito, la venta se registra sola en el mostrador. Podés cerrar esta pantalla.</p>",
    );
  }
  if (req.method !== "POST") return new Response("method_not_allowed", { status: 405 });
  if (!limiter.hit(clientIp(req))) {
    wh.note(IP_RATE_LIMITED_NOTE);
    return ok();
  }

  try {
    const intentId = reqUrl.searchParams.get("intent") ?? "";
    if (!UUID_RE.test(intentId)) return ok();
    wh.ref(intentId);

    let notificationId: string | null = null;
    try {
      notificationId = extractNotificationId(await readJsonLimited(req));
    } catch {
      /* cuerpo no-JSON: sin id no hay nada que re-consultar */
    }
    if (!notificationId) return ok();
    wh.ref(notificationId);

    const url = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

    const { data } = await admin
      .from("mp_payment_intents")
      .select(INTENT_COLS)
      .eq("id", intentId)
      .eq("provider_key", "directo")
      .maybeSingle();
    const row = data as IntentRow | null;
    if (!row) return ok();
    wh.tenant(row.tenant_id);
    // SEC-30 (ADR-202): sin token válido no se re-consulta al proveedor.
    const tok = await checkHookToken(row.id, reqUrl.searchParams.get("t"), row.created_at);
    if (tok === "bad_token") {
      wh.note("bad_token");
      return ok();
    }
    if (tok === "legacy") wh.note("legacy_no_token");
    if (row.status === "approved") return ok(); // idempotente
    if (!row.preference_id) {
      // Orden sin merchantOrderId guardado (vieja o creación cortada): no hay
      // contra qué verificar.
      wh.fail("intent sin merchantOrderId");
      return ok();
    }

    // ADR-057: la conexión (negocio o sucursal) con la que se creó el cobro.
    const creds = await loadCreds(admin, row.tenant_id, {
      scopeStoreId: await intentSecretScope(admin, row.id),
    });
    if (!creds) {
      wh.fail("sin credenciales de Directo");
      return ok();
    }

    const res = await syncIntent(admin, row, creds, "webhook", null, notificationId);
    if ("error" in res) {
      console.error("directo_webhook", res.error, res.detail ?? "");
      wh.fail(`Directo: ${String(res.error)}`);
    } else if (res.state === "order_mismatch") {
      wh.fail("la notificación es de otra orden");
    } else {
      wh.done();
    }
  } catch (e) {
    console.error("directo_webhook", e);
    wh.fail(e);
  }
  return ok();
}));
