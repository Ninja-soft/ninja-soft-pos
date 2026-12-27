// =============================================================================
// _shared/paywayWebhookHandler.ts (OPS-24)
//
// Lógica de payway_webhook, separada de Deno.serve para que la prueben los
// tests de Vitest (tests/unit/paywayWebhook.test.ts) con una base y una API de
// Payway falsas. Mismo patrón que _shared/mpWebhookHandlers.ts (OPS-23): sin
// imports de URL ni Deno.*; la base, la credencial, la red y el reloj llegan
// por `deps`. payway_webhook/index.ts aplica el límite por IP, arma las deps
// reales y llama al handler dentro del mismo withWebhookLog. El
// comportamiento es el de antes de la extracción (mismos códigos, cuerpos,
// orden de validaciones y escrituras).
//
// Hoy NO es parte del flujo de cobro (el checkout propio aprueba sincrónico y
// el poll del POS re-verifica); se mantiene inofensivo por compatibilidad:
//   * GET  ?view=success|cancel → pantalla neutra de retorno.
//   * POST ?i=<12 hex del intent> → NUNCA acredita a ciegas: toma el id de
//     pago del cuerpo y re-verifica contra GET {v2}/payments/{id} con la apikey
//     privada del tenant (approved + monto EXACTO en centavos +
//     site_transaction_id == intent).
//   PAY-29 (ADR-225): 503 + Retry-After ante fallas TRANSITORIAS (la
//   re-consulta da 5xx / 429 / 408, la red falla o vence
//   WEBHOOK_PROVIDER_TIMEOUT_MS, o la base falla), por si Payway reintenta; si
//   no reintenta, el poll del POS lo cubre igual que antes. 200 en lo
//   permanente: sin ?i, prefijo ambiguo, sin apikey, sin id, 4xx de Payway
//   (pago inexistente / forjado), pago ajeno. Idempotente: sólo se escriben
//   intents todavía pending.
// =============================================================================
import { readJsonLimited } from "./requestGuard.ts";
import { decidePaymentStatus, paywayPaymentId, paywayV2Base } from "./payway.ts";
import type { LoadedSecret } from "./paymentSecrets.ts";
import type { WebhookCtx } from "./webhookLog.ts";
import { returnPage, type WebhookDbPort, type WebhookSecretScopeFn } from "./webhookDbPort.ts";
import { isTransientHttp, retryLater, WEBHOOK_PROVIDER_TIMEOUT_MS, withTimeout } from "./webhookRetry.ts";

export interface PaywayWebhookDeps {
  /** Crea el cliente service_role (se llama recién al procesar, como antes). */
  db: () => WebhookDbPort;
  secretScope: WebhookSecretScopeFn;
  /** loadProviderSecret (_shared/paymentSecrets.ts) con provider 'payway'. */
  loadProviderSecret: (
    db: WebhookDbPort,
    tenantId: string,
    providerKey: "payway",
    opts: { scopeStoreId: string | null },
  ) => Promise<LoadedSecret | null>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Reloj (ms). Default Date.now. */
  now?: () => number;
  /** Tope de la re-consulta del pago (default WEBHOOK_PROVIDER_TIMEOUT_MS). */
  timeoutMs?: number;
}

type PendingRow = { id: string; tenant_id: string; status: string; amount: number | string };

export async function handlePaywayWebhook(req: Request, wh: WebhookCtx, deps: PaywayWebhookDeps): Promise<Response> {
  try {
    return await processPaywayWebhook(req, wh, deps);
  } catch (e) {
    // Base caída (u otra excepción): 503 para que Payway reintente.
    wh.fail(e);
    return retryLater();
  }
}

async function processPaywayWebhook(req: Request, wh: WebhookCtx, deps: PaywayWebhookDeps): Promise<Response> {
  const reqUrl = new URL(req.url);

  // Pantallas de retorno del cliente (GET desde el navegador).
  if (req.method === "GET") {
    const view = reqUrl.searchParams.get("view");
    if (view === "cancel") {
      return returnPage(
        "<h1>Pago cancelado</h1><p>Avisale al cajero para reintentar el cobro.</p>",
      );
    }
    return returnPage(
      "<h1>¡Listo!</h1><p>Si el pago se aprobó, la venta se registra sola en el mostrador. Podés cerrar esta pantalla.</p>",
    );
  }

  if (req.method !== "POST") {
    return new Response("method_not_allowed", { status: 405 });
  }
  // El límite por IP de los POST (SEC-30) lo aplica payway_webhook/index.ts
  // antes de llamar al handler (mismo punto del flujo que antes).

  const admin = deps.db();

  // Correlación por prefijo corto (?i=<12 hex del intent>): el validador de
  // notifications_url de Payway limita la URL a ~100 caracteres, así que el
  // UUID entero no entra. Se resuelve contra los intents payway PENDIENTES
  // recientes; con ambigüedad (prefijo repetido) no se acredita.
  const shortRef = (reqUrl.searchParams.get("i") ?? "").toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(shortRef)) {
    return new Response("ok", { status: 200 });
  }
  wh.ref(shortRef);
  const since = new Date((deps.now ?? Date.now)() - 48 * 60 * 60 * 1000).toISOString();
  const { data: pendings, error: readErr } = await admin
    .from("mp_payment_intents")
    .select("id, tenant_id, status, amount")
    .eq("provider_key", "payway")
    .eq("status", "pending")
    .gte("created_at", since)
    .limit(200);
  if (readErr) throw readErr;
  const matches = ((pendings as PendingRow[] | null) ?? []).filter(
    (p) => String(p.id).replace(/-/g, "").toLowerCase().startsWith(shortRef),
  );
  if (matches.length !== 1) return new Response("ok", { status: 200 });
  const row = matches[0];
  if (!row || row.status !== "pending") {
    return new Response("ok", { status: 200 });
  }
  wh.tenant(row.tenant_id);

  const secretRow = await deps.loadProviderSecret(admin, row.tenant_id, "payway", { scopeStoreId: await deps.secretScope(admin, row.id) });
  const sec = (secretRow?.secrets ?? {}) as { private_apikey?: string };
  if (!sec.private_apikey) {
    wh.fail("sin apikey privada de Payway");
    return new Response("ok", { status: 200 });
  }

  const { data: methodRow, error: methodErr } = await admin
    .from("tenant_payment_methods")
    .select("sandbox")
    .eq("tenant_id", row.tenant_id)
    .eq("provider_key", "payway")
    .maybeSingle();
  // Sin leer el ambiente se consultaría producción por error: 503.
  if (methodErr) throw methodErr;
  const base = paywayV2Base((methodRow as { sandbox?: unknown } | null)?.sandbox);

  // El payment_id viene en el cuerpo de la notificación (sólo como pista: se
  // re-verifica). Se aceptan las formas conocidas; sin id no se acredita.
  let notifiedId: string | null = null;
  try {
    const body = (await readJsonLimited(req)) as Record<string, unknown>;
    const cand =
      body.payment_id ??
      body.id ??
      (body.payment as { id?: unknown } | undefined)?.id ??
      (Array.isArray(body.payments)
        ? (body.payments[0] as { id?: unknown } | undefined)?.id
        : undefined);
    notifiedId = paywayPaymentId(cand);
  } catch {
    /* cuerpo no-JSON: se ignora */
  }
  if (!notifiedId) return new Response("ok", { status: 200 });
  wh.ref(notifiedId);

  // Verificación independiente (nunca confiar en el cuerpo del webhook).
  const r = await withTimeout(deps.fetch, deps.timeoutMs ?? WEBHOOK_PROVIDER_TIMEOUT_MS)(
    `${base}/payments/${notifiedId}`,
    { headers: { apikey: sec.private_apikey } },
  ).catch(() => null);
  if (!r || !r.ok) {
    wh.fail(r ? `Payway respondió ${r.status} al consultar el pago` : "Payway no respondió");
    // 5xx / 429 / red / tope → reintento; 4xx (inexistente, forjado) no.
    return isTransientHttp(r?.status ?? 0) ? retryLater() : new Response("ok", { status: 200 });
  }
  const decision = decidePaymentStatus(
    await r.json().catch(() => null),
    Number(row.amount),
    row.id,
  );
  if (decision.status === "ignore") return new Response("ok", { status: 200 });
  const { error: updErr } = await admin
    .from("mp_payment_intents")
    .update(
      decision.status === "pending"
        ? // Estado intermedio: guardamos el id para que el poll del POS
          // (Edge payway action status) lo re-verifique.
          { mp_payment_id: notifiedId }
        : { status: decision.status, mp_payment_id: notifiedId },
    )
    .eq("id", row.id)
    .eq("status", "pending");
  if (updErr) throw updErr;
  wh.done();
  return new Response("ok", { status: 200 });
}
