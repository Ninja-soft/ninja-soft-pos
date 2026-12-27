// =============================================================================
// _shared/naveWebhookHandler.ts (OPS-24)
//
// Lógica de nave_webhook, separada de Deno.serve para que la prueben los tests
// de Vitest (tests/unit/naveWebhook.test.ts) con una base y una API de Nave
// falsas. Mismo patrón que _shared/mpWebhookHandlers.ts (OPS-23): sin imports
// de URL ni Deno.*; la base, la conexión del negocio y las operaciones de
// _shared/nave_server.ts (que importa supabase-js desde esm.sh) llegan por
// `deps`. nave_webhook/index.ts aplica el límite por IP, arma las deps reales
// y llama al handler dentro del mismo withWebhookLog. El comportamiento es el
// de antes de la extracción (mismos códigos, cuerpos, orden de validaciones y
// escrituras).
//
//   * POST {payment_id, payment_check_url, external_payment_id} → NUNCA se
//     confía en el cuerpo: external_payment_id ubica el intent local; la URL a
//     consultar se valida contra los hosts Nave del ambiente (anti-SSRF) o se
//     construye desde la base confiable; sólo APPROVED + correlación + monto
//     exacto acredita (verifyAndApply). Idempotente.
//   * POST {payment_request_id, ...} (baja de una intención Point) → se
//     re-consulta la payment_request (syncIntent).
//   * GET → pantalla neutra de "volver": NO confirma el pago.
// Respuestas: 200 si quedó procesada o es descartable; 503 ante fallas
// transitorias de Nave para que Nave reintente.
// =============================================================================
import { readJsonLimited } from "./requestGuard.ts";
import { type NaveChannel, type NaveEnv, parseNotification, resolvePaymentCheckUrl } from "./nave.ts";
import type { WebhookCtx } from "./webhookLog.ts";
import { returnPage, type WebhookDbPort, type WebhookSecretScopeFn } from "./webhookDbPort.ts";

/** IntentRow de _shared/nave_server.ts (INTENT_COLS). */
export type NaveIntentRow = {
  id: string;
  tenant_id: string;
  provider_key: string;
  status: string;
  amount: number | string;
  preference_id: string | null;
  mp_payment_id: string | null;
};

/** Lo que el handler usa de NaveConnection (_shared/nave_server.ts). */
export type NaveConnectionLike = { env: NaveEnv };

export interface NaveWebhookDeps<C extends NaveConnectionLike = NaveConnectionLike> {
  /** Crea el cliente service_role (se llama recién al procesar, como antes). */
  db: () => WebhookDbPort;
  /** INTENT_COLS de _shared/nave_server.ts. */
  intentColumns: string;
  /** channelOf de _shared/nave_server.ts. */
  channelOf: (providerKey: string) => NaveChannel;
  secretScope: WebhookSecretScopeFn;
  /** loadNaveConnection (_shared/nave_server.ts). */
  loadConnection: (db: WebhookDbPort, tenantId: string, opts: { scopeStoreId: string | null }) => Promise<C | null>;
  /** syncIntent (_shared/nave_server.ts). */
  syncIntent: (
    db: WebhookDbPort,
    conn: C,
    row: NaveIntentRow,
    source: "webhook",
  ) => Promise<object | { error: string; detail?: string }>;
  /** verifyAndApply (_shared/nave_server.ts). */
  verifyAndApply: (
    db: WebhookDbPort,
    conn: C,
    row: NaveIntentRow,
    paymentUrl: string,
    source: "webhook",
  ) => Promise<object | { error: number }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ok = () => new Response("ok", { status: 200 });
const retry = () => new Response("retry", { status: 503 });

export async function handleNaveWebhook<C extends NaveConnectionLike>(
  req: Request,
  wh: WebhookCtx,
  deps: NaveWebhookDeps<C>,
): Promise<Response> {
  if (req.method === "GET") {
    return returnPage(
      "<h1>Listo</h1><p>Si el pago se aprobó, la venta se registra sola en el mostrador. Podés cerrar esta pantalla.</p>",
    );
  }
  if (req.method !== "POST") return new Response("method_not_allowed", { status: 405 });
  // El límite por IP de los POST (SEC-30) lo aplica nave_webhook/index.ts
  // antes de llamar al handler (mismo punto del flujo que antes).

  let raw: unknown = null;
  try {
    raw = await readJsonLimited(req);
  } catch {
    return ok();
  }
  const n = parseNotification(raw);
  if (!n || !UUID.test(n.externalPaymentId)) return ok();
  wh.ref(n.externalPaymentId);

  const admin = deps.db();

  // Correlación: external_payment_id = id del intent local.
  const { data } = await admin
    .from("mp_payment_intents")
    .select(deps.intentColumns)
    .eq("id", n.externalPaymentId)
    .in("provider_key", ["nave", "nave_point"])
    .maybeSingle();
  if (!data) return ok();
  const row = data as NaveIntentRow;
  wh.tenant(row.tenant_id);

  // ADR-057: la conexión (negocio o sucursal) con la que se creó el cobro.
  const conn = await deps.loadConnection(admin, row.tenant_id, {
    scopeStoreId: await deps.secretScope(admin, row.id),
  });
  if (!conn) {
    wh.fail("sin conexión de Nave");
    return ok();
  }

  try {
    if (n.kind === "payment_request") {
      // La baja tiene que ser de NUESTRA payment_request.
      if (n.paymentRequestId !== row.preference_id) return ok();
      const res = await deps.syncIntent(admin, conn, row, "webhook");
      if ("error" in res) {
        wh.fail(`Nave: error ${String(res.error)} al sincronizar`);
        return retry();
      }
      wh.done();
      return ok();
    }

    const url = resolvePaymentCheckUrl(n, conn.env, deps.channelOf(row.provider_key));
    if (!url) return ok();
    const res = await deps.verifyAndApply(admin, conn, row, url, "webhook");
    if ("error" in res) {
      // 404: pago inexistente para este comercio (o forjado) → descartar.
      if (res.error === 404 || res.error === 400) return ok();
      wh.fail(`Nave: error ${String(res.error)} al verificar el pago`);
      return retry();
    }
    wh.done();
    return ok();
  } catch (e) {
    // Red / auth de Nave caída: que Nave reintente.
    wh.fail(e);
    return retry();
  }
}
