// =============================================================================
// _shared/modoWebhookHandler.ts (SEC-63 · PAY-02)
//
// Lógica del webhook de MODO (modo_webhook), separada de Deno.serve para que
// la prueben los tests de Vitest (tests/unit/modoWebhook.test.ts) con una base
// y una API de MODO falsas. Mismo patrón que _shared/mpWebhookHandlers.ts
// (OPS-23): sin imports de URL ni Deno.*; la base, la credencial, la red y el
// log llegan por `deps`. modo_webhook/index.ts arma las deps reales y llama al
// handler dentro de withWebhookLog.
//
// PAY-02 · dialecto REAL (SDK del plugin oficial "paga-con-modo", ver
// _shared/modo.ts): el aviso trae {id, external_intention_id, status}; se
// re-consulta GET {base}/ecommerce/payment-intention/{id} con el token de
// /middleman/token (mismo cliente que modo_create_qr, _shared/modo_server.ts)
// y la decisión es decideModo() del módulo puro.
//
// ANTIFRAUDE — NO se aplica ningún estado sobre la sola palabra del cuerpo:
//   1. (obligatorio) el aviso DEBE traer external_intention_id (= intent.id,
//      lo seteamos en modo_create_qr). Si además viene ?intent=<id> en la URL,
//      tienen que coincidir. Si el aviso trae `id`, tiene que ser la intención
//      de MODO guardada en el intent (preference_id). Si no, 200 sin escribir.
//   2. (obligatorio) re-consulta a MODO con la credencial del negocio, por el
//      preference_id guardado (nunca por un id del cuerpo). El ÚNICO estado que
//      se aplica es el que devuelve esa consulta; ACCEPTED además exige `price`
//      igual al monto del intent (si falta o difiere, no se escribe).
//   3. SEC-63: si la re-consulta falla (red, timeout, HTTP no-2xx del token o
//      de la intención, respuesta ilegible) se responde 503 para que MODO
//      reintente y NO se escribe nada.
//      Intent pending sin intención de MODO guardada todavía (el aviso le ganó
//      a modo_create_qr): 503 para que MODO reintente.
//      Sin credenciales del negocio (o intent cerrado sin intención de MODO)
//      no hay re-consulta posible y reintentar no lo arregla: 200 sin escribir,
//      registrado como error (wh.fail). Una respuesta 2xx sin estado legible
//      tampoco aplica nada (200 + wh.fail).
// =============================================================================
import { readJsonLimited } from "./requestGuard.ts";
import type { WebhookCtx } from "./webhookLog.ts";
import {
  decideModo,
  type ModoBaseEnv,
  modoBase,
  modoCredentials,
  type ModoSecretsRaw,
  parseIntentionStatus,
  parseNotification,
} from "./modo.ts";
import { createModoClient, type ModoFetch, MODO_TIMEOUT_MS } from "./modo_server.ts";

// ---------------------------------------------------------------------------
// Puertos
// ---------------------------------------------------------------------------

export type ModoDbResult = { data: unknown; error?: unknown };

/** Lo mínimo del query builder de supabase-js que usa el webhook. */
export interface ModoWebhookQuery extends PromiseLike<ModoDbResult> {
  select(columns: string): ModoWebhookQuery;
  update(values: Record<string, unknown>): ModoWebhookQuery;
  eq(column: string, value: unknown): ModoWebhookQuery;
  neq(column: string, value: unknown): ModoWebhookQuery;
  maybeSingle(): PromiseLike<ModoDbResult>;
}

/** Cliente service_role (en la Edge, el de createClient). */
export interface ModoWebhookDb {
  from(table: string): ModoWebhookQuery;
}

export type ModoSecrets = ModoSecretsRaw;

export interface ModoWebhookDeps {
  /** Crea el cliente service_role (se llama recién al procesar). */
  db: () => ModoWebhookDb;
  /**
   * Credencial MODO con la que se creó el cobro (loadProviderSecret con el
   * alcance de intentSecretScope). null si no hay.
   */
  loadSecret: (db: ModoWebhookDb, tenantId: string, intentId: string) => Promise<ModoSecrets | null>;
  fetch: ModoFetch;
  /** Overrides de base por env (los mismos que modo_create_qr). */
  bases?: ModoBaseEnv;
  log: { error(message: string, data?: unknown): void };
  /** Tope de cada llamada a MODO (default MODO_READ_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Caché de tokens (default: la de la instancia). */
  tokenCache?: Map<string, { token: string; exp: number }>;
}

/** Tope de cada llamada a MODO (token y consulta de la intención). */
export const MODO_READ_TIMEOUT_MS = MODO_TIMEOUT_MS;

const ok = () =>
  new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

/** SEC-63: no se pudo re-consultar a MODO → MODO reintenta; nada se escribió. */
const retryLater = () =>
  new Response(JSON.stringify({ ok: false, retry: true }), {
    status: 503,
    headers: { "Content-Type": "application/json", "Retry-After": "60" },
  });

type IntentRow = { id: string; tenant_id: string; amount: unknown; status: string; preference_id: string | null };

export async function handleModoWebhook(req: Request, wh: WebhookCtx, deps: ModoWebhookDeps): Promise<Response> {
  try {
    if (req.method !== "POST") return ok();
    const queryIntent = new URL(req.url).searchParams.get("intent");
    if (queryIntent) wh.ref(queryIntent);

    let body: unknown;
    try {
      body = await readJsonLimited(req);
    } catch {
      return ok();
    }
    const n = parseNotification(body);
    if (!n) return ok();

    // Antifraude #1 (OBLIGATORIO): el aviso tiene que referenciar ESTE intent.
    const intentId = n.externalIntentionId;
    if (!intentId || (queryIntent && intentId !== queryIntent)) {
      deps.log.error("[modo_webhook] missing_or_mismatched_external_ref, ignoring", {
        intentId: queryIntent,
        extRef: intentId,
      });
      return ok();
    }
    wh.ref(intentId);

    const admin = deps.db();
    const { data } = await admin
      .from("mp_payment_intents")
      .select("id, tenant_id, amount, status, preference_id")
      .eq("id", intentId)
      .eq("provider_key", "modo")
      .maybeSingle();
    const intent = data as IntentRow | null;
    if (!intent) return ok();
    wh.tenant(intent.tenant_id);
    if (intent.status === "approved") return ok(); // idempotencia barata.

    const modoIntentId = intent.preference_id ? String(intent.preference_id) : null;
    if (n.id && modoIntentId && n.id !== modoIntentId) {
      deps.log.error("[modo_webhook] notification_id_mismatch, ignoring", { intentId });
      wh.fail("reference_mismatch");
      return ok();
    }

    if (!modoIntentId && intent.status === "pending") {
      // Carrera: el aviso llegó antes de que modo_create_qr guardara la
      // intención de MODO. Nunca se re-consulta con el id del cuerpo: MODO
      // reintenta y para entonces ya está guardada.
      deps.log.error("[modo_webhook] intent_without_modo_id_yet, retry", { intentId });
      wh.fail("intent_without_modo_id_yet");
      return retryLater();
    }

    // ── Antifraude #2: re-consulta a MODO (única fuente del estado). ─────────
    const creds = modoCredentials(await deps.loadSecret(admin, intent.tenant_id, intent.id));
    if (!creds || !modoIntentId) {
      // Sin re-consulta posible y reintentar no lo arregla: no se aplica nada.
      deps.log.error("[modo_webhook] unverifiable_no_credentials, ignoring body status", {
        intentId,
        hasCredentials: Boolean(creds),
        hasModoIntentId: Boolean(modoIntentId),
      });
      wh.fail("unverifiable: sin credenciales de MODO o sin id de intención");
      return ok();
    }

    const { data: method } = await admin
      .from("tenant_payment_methods")
      .select("sandbox")
      .eq("tenant_id", intent.tenant_id)
      .eq("provider_key", "modo")
      .maybeSingle();
    const base = modoBase((method as { sandbox?: boolean } | null)?.sandbox, deps.bases);
    const client = createModoClient(base, creds, {
      fetch: deps.fetch,
      timeoutMs: deps.timeoutMs ?? MODO_READ_TIMEOUT_MS,
      cache: deps.tokenCache,
    });

    let remoteBody: unknown;
    try {
      const res = await client.getIntention(modoIntentId);
      if (!res.ok) {
        deps.log.error("[modo_webhook] reconsult_http_error", { intentId, status: res.status });
        wh.fail(`MODO respondió ${res.status} al re-consultar`);
        return retryLater();
      }
      remoteBody = await res.json();
    } catch (e) {
      // SEC-63: token rechazado, red caída, timeout o JSON ilegible → reintento.
      deps.log.error("[modo_webhook] reconsult_unreachable", { intentId, detail: String(e).slice(0, 200) });
      wh.fail(`MODO no respondió: ${String(e).slice(0, 200)}`);
      return retryLater();
    }

    const decision = decideModo({
      expectedAmount: intent.amount,
      intentId,
      remote: parseIntentionStatus(remoteBody),
    });
    if (decision.reason === "reference_mismatch") {
      deps.log.error("[modo_webhook] reconsult_reference_mismatch, leaving pending", { intentId });
      wh.fail("reference_mismatch");
      return ok();
    }
    if (decision.reason === "no_status") {
      deps.log.error("[modo_webhook] reconsult_without_status, ignoring body status", { intentId });
      wh.fail("reconsult_without_status");
      return ok();
    }
    if (decision.reason === "amount_mismatch" || decision.reason === "amount_missing") {
      deps.log.error("[modo_webhook] reconsult_amount_mismatch, leaving pending (NOT crediting)", {
        intentId,
        reason: decision.reason,
      });
      wh.fail(decision.reason);
      return ok();
    }

    await admin
      .from("mp_payment_intents")
      .update({ status: decision.status, mp_payment_id: modoIntentId })
      .eq("id", intentId)
      .neq("status", "approved");

    wh.done();
    return ok();
  } catch (e) {
    deps.log.error("[modo_webhook] unexpected", String(e).slice(0, 200));
    wh.fail(e);
    return ok();
  }
}
