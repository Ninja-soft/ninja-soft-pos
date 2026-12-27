// =============================================================================
// _shared/getnetWebhookHandler.ts (OPS-24)
//
// Lógica de getnet_webhook, separada de Deno.serve para que la prueben los
// tests de Vitest (tests/unit/getnetWebhook.test.ts) con una base y una API de
// Getnet falsas. Mismo patrón que _shared/mpWebhookHandlers.ts (OPS-23): sin
// imports de URL ni Deno.*; la base, la credencial, el token de la URL, la red
// y el log llegan por `deps`. getnet_webhook/index.ts arma las deps reales y
// llama al handler dentro del mismo withWebhookLog. El comportamiento es el de
// antes de la extracción (mismos códigos, cuerpos, orden de validaciones,
// escrituras y logs).
//
//   * GET  ?view=success|failed → pantalla neutra de retorno para el cliente.
//   * POST ?intent=<uuid> → webhookUrl por orden (API Geopagos), con `&t=`
//     (SEC-30, ADR-202): sin token válido → 200 sin re-consultar (`bad_token`).
//   * POST sin ?intent → webhook de Web Checkout (URL única del comercio): el
//     cobro se busca por el payment_intent_id del cuerpo (preference_id).
//   NUNCA confía en el cuerpo: re-consulta la orden con el token del tenant y
//   acredita sólo con la confirmación de la API y el monto verificado.
//   Idempotente: updates condicionales por estado; un intent ya approved no se
//   toca. Siempre responde 200 para que Getnet no reintente en loop.
// =============================================================================
import { readJsonLimited } from "./requestGuard.ts";
import { checkHookToken } from "./hookToken.ts";
import {
  decideFor,
  extractWebhookIntentId,
  extractWebhookOrderId,
  fetchGetnetOrderFor,
  type GetnetProfile,
} from "./getnet.ts";
import type { LoadedSecret } from "./paymentSecrets.ts";
import type { WebhookCtx } from "./webhookLog.ts";
import {
  returnPage,
  type WebhookDbPort,
  type WebhookErrorLog,
  type WebhookSecretScopeFn,
} from "./webhookDbPort.ts";

/** fetch inyectable de fetchGetnetOrderFor (_shared/getnet.ts). */
export type GetnetFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type GetnetAuthResult = { ok: true; profile: GetnetProfile; token: string } | { ok: false };

export interface GetnetWebhookDeps {
  /** Crea el cliente service_role (se llama recién al procesar, como antes). */
  db: () => WebhookDbPort;
  /**
   * Clave del token `t` (SEC-30). En la Edge no se pasa: checkHookToken la
   * toma del entorno, como antes. Los tests pasan una fija.
   */
  hookSecret?: Uint8Array;
  secretScope: WebhookSecretScopeFn;
  /** loadGetnetSlot (_shared/getnet_server.ts). */
  loadSlot: (
    db: WebhookDbPort,
    tenantId: string,
    slot: "web_checkout",
    opts: { scopeStoreId: string | null },
  ) => Promise<LoadedSecret | null>;
  /** getnetAuth (_shared/getnet_server.ts). */
  auth: (db: WebhookDbPort, tenantId: string, row: LoadedSecret, fn: string) => Promise<GetnetAuthResult>;
  /** fetch para fetchGetnetOrderFor (en la Edge, el global: el default de antes). */
  fetch: GetnetFetch;
  log: WebhookErrorLog;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ok = () => new Response("ok", { status: 200 });

type Row = {
  id: string;
  tenant_id: string;
  status: string;
  amount: number | string;
  preference_id: string | null;
  created_at: string;
};
const COLS = "id, tenant_id, status, amount, preference_id, created_at";

export async function handleGetnetWebhook(req: Request, wh: WebhookCtx, deps: GetnetWebhookDeps): Promise<Response> {
  const reqUrl = new URL(req.url);

  if (req.method === "GET") {
    if (reqUrl.searchParams.get("view") === "failed") {
      return returnPage(
        "<h1>Pago no completado</h1><p>Avisale al cajero para reintentar el cobro.</p>",
      );
    }
    return returnPage(
      "<h1>¡Listo!</h1><p>Si el pago se aprobó, la venta se registra sola en el mostrador. Podés cerrar esta pantalla.</p>",
    );
  }
  if (req.method !== "POST") return new Response("method_not_allowed", { status: 405 });
  // El límite por IP de los POST (SEC-30) lo aplica getnet_webhook/index.ts
  // antes de llamar al handler (mismo punto del flujo que antes).

  try {
    let body: unknown = null;
    try {
      body = await readJsonLimited(req);
    } catch {
      /* cuerpo no-JSON: se ignora (igual re-consultamos) */
    }
    const hinted = extractWebhookOrderId(body) ?? extractWebhookIntentId(body);
    const intentParam = reqUrl.searchParams.get("intent") ?? "";
    wh.ref(hinted ?? intentParam);

    const admin = deps.db();

    let row: Row | null = null;
    if (UUID_RE.test(intentParam)) {
      const { data } = await admin
        .from("mp_payment_intents")
        .select(COLS)
        .eq("id", intentParam)
        .eq("provider_key", "getnet")
        .maybeSingle();
      row = (data as Row | null) ?? null;
      if (row && hinted && hinted !== String(row.preference_id)) return ok(); // notificación ajena
      if (row) {
        // SEC-30 (ADR-202): sin token válido no se re-consulta a Getnet.
        wh.tenant(row.tenant_id);
        const tok = await checkHookToken(row.id, reqUrl.searchParams.get("t"), row.created_at, deps.hookSecret);
        if (tok === "bad_token") {
          wh.note("bad_token");
          return ok();
        }
        if (tok === "legacy") wh.note("legacy_no_token");
      }
    } else if (hinted) {
      // Web Checkout: el id del cuerpo sólo elige QUÉ intent re-consultar.
      const { data } = await admin
        .from("mp_payment_intents")
        .select(COLS)
        .eq("provider_key", "getnet")
        .eq("preference_id", hinted)
        .limit(1);
      row = ((data as Row[] | null) ?? [])[0] ?? null;
    }
    if (!row || !row.preference_id) return ok();
    wh.tenant(row.tenant_id);
    if (row.status === "approved") return ok(); // idempotente
    const orderId = String(row.preference_id);

    // Slot Web Checkout (ADR-069): el checkout propio no usa este webhook.
    const secretRow = await deps.loadSlot(admin, row.tenant_id, "web_checkout", {
      scopeStoreId: await deps.secretScope(admin, row.id),
    });
    const sec = (secretRow?.secrets ?? {}) as { client_id?: string; client_secret?: string };
    if (!secretRow || !sec.client_id || !sec.client_secret) {
      wh.fail("sin credenciales de Getnet");
      return ok();
    }

    const auth = await deps.auth(admin, row.tenant_id, secretRow, "getnet_webhook");
    if (!auth.ok) {
      wh.fail("Getnet rechazó la autenticación");
      return ok();
    }
    const res = await fetchGetnetOrderFor(auth.profile, auth.token, orderId, deps.fetch);
    if (!res.ok) {
      deps.log.error(JSON.stringify({
        fn: "getnet_webhook",
        step: "status",
        profile: auth.profile.key,
        status: res.httpStatus,
        detail: res.detail.slice(0, 200),
      }));
      wh.fail(`Getnet respondió ${res.httpStatus} al consultar la orden`);
      return ok();
    }

    const d = decideFor(auth.profile, res.order, Number(row.amount));
    if (d.status === "pending") return ok();

    wh.done();
    // approved puede venir después de que el POS lo dio por rechazado; el
    // resto de los estados sólo resuelve intents pendientes.
    const from = d.status === "approved" ? ["pending", "rejected"] : ["pending"];
    const { data: changed } = await admin
      .from("mp_payment_intents")
      .update({
        status: d.status,
        mp_payment_id: d.status === "approved" ? (d.paymentId ?? orderId) : null,
      })
      .eq("id", row.id)
      .in("status", from)
      .select("id");

    if (changed && (changed as unknown[]).length > 0) {
      await admin.from("audit_logs").insert({
        tenant_id: row.tenant_id,
        actor_user_id: null,
        entity_type: "mp_payment_intents",
        entity_id: row.id,
        action: `getnet_payment_${d.status}`,
        after_data: {
          order_id: orderId,
          payment_id: d.paymentId,
          state: d.state,
          reason: d.reason ?? null,
          amount: Number(row.amount),
          previous_status: row.status,
          api_profile: auth.profile.key,
          via: "webhook",
        },
      });
    }
  } catch (e) {
    deps.log.error(JSON.stringify({ fn: "getnet_webhook", step: "unhandled", error: String(e).slice(0, 300) }));
    wh.fail(e);
  }
  return ok();
}
