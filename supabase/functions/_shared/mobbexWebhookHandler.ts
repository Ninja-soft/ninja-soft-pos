// =============================================================================
// _shared/mobbexWebhookHandler.ts (OPS-24)
//
// Lógica de mobbex_webhook, separada de Deno.serve para que la prueben los
// tests de Vitest (tests/unit/mobbexWebhook.test.ts) con una base y una API de
// Mobbex falsas. Mismo patrón que _shared/mpWebhookHandlers.ts (OPS-23): sin
// imports de URL ni Deno.*; la base, la credencial, la red y el log llegan por
// `deps`. mobbex_webhook/index.ts aplica el límite por IP, arma las deps
// reales y llama al handler dentro del mismo withWebhookLog. El comportamiento
// es el de antes de la extracción (mismos códigos, cuerpos, orden de
// validaciones, escrituras y logs).
//
// ANTIFRAUDE (espeja mp_webhook): NO confía en el body. Con las credenciales
// Mobbex del tenant re-consulta la operación REAL (GET /p/operations/{id} y,
// si no se resuelve, el listado por reference) y sólo acredita con reference
// == intent, estado aprobado y monto pedido == mp_payment_intents.amount
// (_shared/mobbex.ts). SEC-30 (ADR-202): el aviso lleva `&t=` (HMAC del
// intent); sin token válido → 200 sin re-consultar (`bad_token`). Siempre
// responde 200.
// =============================================================================
import { readJsonLimited } from "./requestGuard.ts";
import { checkHookToken } from "./hookToken.ts";
import {
  decideMobbex,
  type MobbexPayment,
  operationLookupUrls,
  pickOperationFromList,
  unwrapOperation,
  webhookPaymentId,
  webhookType,
} from "./mobbex.ts";
import type { LoadedSecret } from "./paymentSecrets.ts";
import type { WebhookCtx } from "./webhookLog.ts";
import type { WebhookDbPort, WebhookErrorLog, WebhookSecretScopeFn } from "./webhookDbPort.ts";

export interface MobbexWebhookDeps {
  /** Crea el cliente service_role (se llama recién al procesar, como antes). */
  db: () => WebhookDbPort;
  /**
   * Clave del token `t` (SEC-30). En la Edge no se pasa: checkHookToken la
   * toma del entorno, como antes. Los tests pasan una fija.
   */
  hookSecret?: Uint8Array;
  secretScope: WebhookSecretScopeFn;
  /** loadProviderSecret (_shared/paymentSecrets.ts) con provider 'mobbex'. */
  loadProviderSecret: (
    db: WebhookDbPort,
    tenantId: string,
    providerKey: "mobbex",
    opts: { scopeStoreId: string | null },
  ) => Promise<LoadedSecret | null>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  log: WebhookErrorLog;
}

type IntentRow = { id: string; tenant_id: string; amount: number | string; status: string; created_at: string };

export async function handleMobbexWebhook(req: Request, wh: WebhookCtx, deps: MobbexWebhookDeps): Promise<Response> {
  const ok = () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  try {
    const reqUrl = new URL(req.url);
    const intentId = reqUrl.searchParams.get("intent");
    if (!intentId || req.method !== "POST") return ok();
    // El límite por IP (SEC-30) lo aplica mobbex_webhook/index.ts antes de
    // llamar al handler, en este mismo punto del flujo (POST con ?intent).
    wh.ref(intentId);

    // El body sólo se usa como PISTA (id de la operación y tipo de webhook).
    let body: unknown;
    try {
      body = await readJsonLimited(req);
    } catch {
      return ok();
    }

    const admin = deps.db();

    const { data } = await admin
      .from("mp_payment_intents")
      .select("id, tenant_id, amount, status, created_at")
      .eq("id", intentId)
      .eq("provider_key", "mobbex")
      .maybeSingle();
    const intent = data as IntentRow | null;
    if (!intent) return ok();
    wh.tenant(intent.tenant_id);
    // SEC-30 (ADR-202): sin token válido no se re-consulta a Mobbex.
    const tok = await checkHookToken(intent.id, reqUrl.searchParams.get("t"), intent.created_at, deps.hookSecret);
    if (tok === "bad_token") {
      wh.note("bad_token");
      return ok();
    }
    if (tok === "legacy") wh.note("legacy_no_token");
    if (intent.status === "approved") return ok(); // idempotencia barata.

    const secretRow = await deps.loadProviderSecret(admin, intent.tenant_id, "mobbex", { scopeStoreId: await deps.secretScope(admin, intent.id) });
    const sec = (secretRow?.secrets ?? {}) as { api_key?: string; access_token?: string };
    if (!sec.api_key || !sec.access_token) {
      deps.log.error("[mobbex_webhook] no_credentials, leaving pending", { intentId });
      wh.fail("sin credenciales de Mobbex");
      return ok();
    }
    const headers = {
      "x-api-key": sec.api_key,
      "x-access-token": sec.access_token,
      Accept: "application/json",
    };

    const paymentId = webhookPaymentId(body);
    const kind = webhookType(body);
    const [first, second] = operationLookupUrls(paymentId, intentId);
    const getJson = async (u: string): Promise<unknown> => {
      try {
        const r = await deps.fetch(u, { headers });
        return r.ok ? await r.json().catch(() => null) : null;
      } catch {
        return null;
      }
    };

    let payment: MobbexPayment | null = null;
    if (paymentId && first) {
      payment = unwrapOperation(await getJson(first));
      if (payment && payment.reference !== intentId) payment = null;
    }
    const listUrl = paymentId ? second : first;
    if (!payment && listUrl) {
      payment = pickOperationFromList(await getJson(listUrl), paymentId);
    }

    const decision = decideMobbex({
      payment,
      intentId,
      expectedAmount: Number(intent.amount),
      webhookType: kind,
    });
    if (decision.status === null) {
      deps.log.error(`[mobbex_webhook] ${decision.reason}, leaving as is`, {
        intentId,
        paymentId,
        kind,
      });
      return ok();
    }

    // mp_payment_id = id real de la operación Mobbex (nunca el CHK).
    const opId = payment?.id ?? paymentId ?? null;
    const q = admin
      .from("mp_payment_intents")
      .update(
        opId ? { status: decision.status, mp_payment_id: opId } : { status: decision.status },
      )
      .eq("id", intentId);
    // approved gana sobre un intent cancelado (plata cobrada: queda para la
    // conciliación); pending/rejected sólo mueven un intent todavía pendiente.
    await (decision.status === "approved" ? q.neq("status", "approved") : q.eq("status", "pending"));

    wh.done();
    return ok();
  } catch (e) {
    deps.log.error("[mobbex_webhook] unexpected", String(e).slice(0, 200));
    wh.fail(e);
    return ok();
  }
}
