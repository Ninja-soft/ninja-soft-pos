// =============================================================================
// Edge Function: gocuotas · GO Cuotas (cuotas sin interés con débito) por QR +
// link (F8 · ADR-033). API Redirect V1 de GO Cuotas, auth con la API Key de la
// sucursal como Bearer.
//
// Actions (body.action):
//   * create {amount, title?, email?, phone?} → intent local
//     (mp_payment_intents, provider_key='gocuotas', mp_env por el switch
//     Sandbox) + checkout POST /api_redirect/v1/checkouts con
//     order_reference_id = intent.id y webhook_url por intent. El url_init es
//     el init_point que el POS muestra como QR y link. Mínimo $1.500
//     (error gocuotas_min_amount).
//   * status {intent_id} → re-consulta la orden (por la pista guardada o por
//     order_reference_id) y sincroniza: approved + referencia propia + monto
//     exacto (centavos) → approved · denied → rejected.
//   * cancel {intent_id} → baja local del intent (Redirect no tiene endpoint
//     para anular un checkout sin pagar). Si el cliente igual paga, el webhook
//     lo registra como approved y queda en la conciliación.
//
// Gating real: tenant_has_feature_for(tenant,'gocuotas') en create.
// Credencial: payment_secrets provider 'gocuotas' { api_key } (set_payment_secret).
// Ambiente: tenant_payment_methods.sandbox (sandbox.gocuotas.com vs www).
//
// Latencia (PAY-12, ADR-287, patrón de ADR-048): auth y body en paralelo;
// credencial, plan y ambiente en una sola ronda (después de la membresía); el
// id del intent se genera acá para crear el checkout en GO Cuotas en paralelo
// con el insert. Tiempos por etapa en el log y en Server-Timing.
// =============================================================================
import { buildCheckoutUrl, parseCheckoutResponse } from "../_shared/gocuotas.ts";
import {
  INTENT_COLS,
  intentEnvValue,
  loadApiKeyScoped,
  loadEnv,
  syncIntent,
  type IntentRow,
} from "../_shared/gocuotas_server.ts";
import { bodyStoreId, insertIntentWithScope, intentSecretScope } from "../_shared/paymentSecrets.ts";
import { authenticateTenantUser, requireTenantMember } from "../_shared/tenantAuth.ts";
import { withHookToken } from "../_shared/hookToken.ts"; // SEC-30
import { edgeTimer } from "../_shared/timing.ts"; // PAY-12

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-ninja-scope",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const timer = edgeTimer("gocuotas");
  const json = (b: unknown, s = 200) =>
    new Response(JSON.stringify(b), {
      status: s,
      headers: { ...cors, ...timer.headers(), "Content-Type": "application/json" },
    });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;

  // SEC-27: getUser + claim current_tenant_id (401 / 400 no_tenant), en
  // paralelo con el body.
  const [session, body] = await Promise.all([
    authenticateTenantUser(req, { respond: json }),
    req.json().catch(() => null) as Promise<Record<string, unknown> | null>,
  ]);
  timer.mark("auth");
  if (session instanceof Response) return session;
  if (!body) return json({ error: "invalid_json" }, 400);
  const b: Record<string, unknown> = body;
  const action = String(b.action ?? "");

  // Miembro activo (y no suspendido) del tenant del JWT (SEC-27): 403 si no.
  // Va ANTES de leer la credencial (SEC-27b).
  const member = await requireTenantMember(session, { respond: json });
  timer.mark("member");
  if (member instanceof Response) return member;
  const { user, tenantId, admin } = member;

  // Una sola ronda: credencial, plan y ambiente (los dos últimos sólo en
  // create). ADR-057: al crear, la API Key de la sucursal del POS (si tiene);
  // sobre un intent, la misma con la que se creó.
  const isCreate = action === "create";
  const [cred, allowed, env] = await Promise.all([
    isCreate
      ? loadApiKeyScoped(admin, tenantId, { storeId: bodyStoreId(b) })
      : intentSecretScope(admin, String(b.intent_id ?? "")).then((scope) =>
          loadApiKeyScoped(admin, tenantId, { scopeStoreId: scope })
        ),
    isCreate
      ? admin
          .rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "gocuotas" })
          .then((r: { data: unknown }) => r.data === true)
      : Promise.resolve(true),
    isCreate ? loadEnv(admin, tenantId) : Promise.resolve(null),
  ]);
  timer.mark("prechecks");
  if (!cred) return json({ error: "not_connected" }, 400);
  const apiKey = cred.key;

  // ── create ─────────────────────────────────────────────────────────────────
  if (isCreate && env) {
    if (!allowed) return json({ error: "payment_method_not_allowed" }, 403);

    const amount = Math.round(Number(b.amount) * 100) / 100;
    const hook = `${url}/functions/v1/gocuotas_webhook`;
    const checkoutInput = {
      amount,
      orderReferenceId: "",
      webhookUrl: "",
      successUrl: `${hook}?view=success`,
      failureUrl: `${hook}?view=failed`,
      email: typeof b.email === "string" ? b.email : null,
      phone: typeof b.phone === "string" ? b.phone : null,
    };
    // Valida monto y mínimo ANTES de crear el intent.
    try {
      buildCheckoutUrl(env, { ...checkoutInput, orderReferenceId: "x", webhookUrl: hook });
    } catch (e) {
      const code = e instanceof Error ? e.message : "invalid_amount";
      return json({ error: code }, 400);
    }

    // Id generado acá: el insert del intent corre en paralelo con el checkout
    // en GO Cuotas (order_reference_id = intent).
    const intentId = crypto.randomUUID();
    // .then() arranca la consulta ya (los builders de supabase-js son perezosos).
    const insP = insertIntentWithScope(
      admin,
      {
        id: intentId,
        tenant_id: tenantId,
        amount,
        provider_key: "gocuotas",
        mp_env: intentEnvValue(env),
      },
      cred.scopeStoreId,
    ).then((r) => r);

    // Resultado del proveedor; los errores se responden recién después de que
    // el insert terminó (el rechazo actualiza el intent).
    type Outcome =
      | { ok: true; urlInit: string }
      | { ok: false; error: "gocuotas_auth_failed" | "gocuotas_error"; detail: string };
    let outcome: Outcome;
    try {
      const r = await fetch(
        buildCheckoutUrl(env, {
          ...checkoutInput,
          orderReferenceId: intentId,
          webhookUrl: await withHookToken(`${hook}?intent=${intentId}`, intentId), // SEC-30
        }),
        {
          method: "POST",
          headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
        },
      );
      const status = r.status;
      const text = await r.text();
      if (status === 401 || status === 403) {
        outcome = { ok: false, error: "gocuotas_auth_failed", detail: text };
      } else {
        let created: ReturnType<typeof parseCheckoutResponse> = null;
        if (r.ok) {
          try {
            created = parseCheckoutResponse(JSON.parse(text));
          } catch {
            created = null;
          }
        }
        outcome = created
          ? { ok: true, urlInit: created.urlInit }
          : { ok: false, error: "gocuotas_error", detail: `${status} ${text}` };
      }
    } catch (e) {
      outcome = { ok: false, error: "gocuotas_error", detail: String(e) };
    }

    const { data: intent, error: intErr } = await insP;
    timer.mark("provider");
    if (intErr || !intent) {
      timer.log({ action, error: "intent_failed" });
      return json({ error: "intent_failed" }, 500);
    }
    if (!outcome.ok) {
      await admin.from("mp_payment_intents").update({ status: "rejected" }).eq("id", intentId);
      timer.log({ action, error: outcome.error });
      return json({ error: outcome.error, detail: outcome.detail.slice(0, 300) }, 502);
    }

    const { error: upErr } = await admin
      .from("mp_payment_intents")
      .update({ init_point: outcome.urlInit })
      .eq("id", intentId);
    if (upErr) return json({ error: "intent_failed" }, 500);

    await admin.from("audit_logs").insert({
      tenant_id: tenantId,
      actor_user_id: user.id,
      entity_type: "mp_payment_intents",
      entity_id: intentId,
      action: "gocuotas_checkout_created",
      after_data: { amount, env },
    });
    timer.mark("save");
    timer.log({ action });

    return json({ intent_id: intentId, init_point: outcome.urlInit });
  }

  // ── status / cancel ─────────────────────────────────────────────────────────
  const intentId = String(b.intent_id ?? "");
  if (!intentId) return json({ error: "invalid_intent" }, 400);
  const { data: rowData } = await admin
    .from("mp_payment_intents")
    .select(INTENT_COLS)
    .eq("id", intentId)
    .eq("tenant_id", tenantId)
    .eq("provider_key", "gocuotas")
    .maybeSingle();
  const row = rowData as IntentRow | null;
  if (!row) return json({ error: "intent_not_found" }, 404);

  if (action === "status") {
    if (row.status !== "pending") {
      return json({ status: row.status, mp_payment_id: row.mp_payment_id });
    }
    const res = await syncIntent(admin, row, apiKey, "status", null, user.id);
    if ("error" in res) return json(res, 502);
    return json({ status: res.status, mp_payment_id: res.mp_payment_id });
  }

  if (action === "cancel") {
    if (row.status !== "pending") return json({ ok: true, status: row.status });
    // Última verificación: si el cliente justo pagó, gana el pago.
    const res = await syncIntent(admin, row, apiKey, "status", null, user.id);
    if (!("error" in res) && res.status !== "pending") {
      return json({ ok: true, status: res.status });
    }
    const { data: changed } = await admin
      .from("mp_payment_intents")
      .update({ status: "cancelled" })
      .eq("id", row.id)
      .eq("status", "pending")
      .select("id");
    if (changed && changed.length > 0) {
      await admin.from("audit_logs").insert({
        tenant_id: tenantId,
        actor_user_id: user.id,
        entity_type: "mp_payment_intents",
        entity_id: row.id,
        action: "gocuotas_checkout_cancelled",
        after_data: { amount: Number(row.amount) },
      });
    }
    return json({ ok: true, status: "cancelled" });
  }

  return json({ error: "invalid_action" }, 400);
});
