// =============================================================================
// Edge Function: modo_create_qr — cobro por QR/deeplink de MODO (F8 · H16).
//
// DIALECTO REAL validado contra el SDK del plugin oficial de WooCommerce
// ("paga-con-modo", Ecomerciar\MODO\Sdk\MODOSdk) y el instructivo de alta que
// MODO manda a los comercios (credenciales Username/Password [+ Store ID
// opcional + Processor code]). PAY-02: el dialecto, el armado de los pedidos y
// la decisión viven en _shared/modo.ts (puro, tests/unit/modo.test.ts); el
// cliente con el token cacheado de /middleman/token, en _shared/modo_server.ts
// (lo comparte modo_webhook). Bases según tenant_payment_methods.sandbox, con
// override por env (MODO_API_BASE / MODO_API_BASE_PREPROD).
//
// Actions (body.action; sin action = "create", backward-compatible con el POS
// ya deployado):
//   * create {amount, title?} → intent local (mp_payment_intents,
//     provider_key='modo') + payment-intention en MODO; init_point =
//     deeplink ?? qr (el POS lo muestra como QR).
//   * status {intent_id} → sincroniza contra MODO (patrón pagos360/mp_point):
//     decideModo(): ACCEPTED + price exacto → approved · price distinto →
//     rejected · sin price → sigue pending · REJECTED → rejected ·
//     CANCELLED/EXPIRED → cancelled. Sólo acredita con la API (conservador).
//
// El alta del webhook account-level de MODO (PATCH /middleman/ {callbackUrl})
// queda como mejora futura; el polling server-side cubre el cobro completo. El
// processor_code y los cc_codes (planes de cuotas) los administra MODO por
// comercio: se guardan con las credenciales pero no viajan en la intención
// (el plugin oficial tampoco los manda).
// Gating real de plan: tenant_has_feature_for(tenant,'modo') en create.
// =============================================================================
import { authenticateTenantUser, requireTenantMember } from "../_shared/tenantAuth.ts";
import { edgeTimer } from "../_shared/timing.ts";
import { bodyStoreId, insertIntentWithScope, intentSecretScope, loadProviderSecret } from "../_shared/paymentSecrets.ts";
import {
  decideModo,
  modoBase,
  modoCredentials,
  type ModoSecretsRaw,
  parseCreatedIntention,
  parseIntentionStatus,
} from "../_shared/modo.ts";
import { createModoClient, ModoApiError } from "../_shared/modo_server.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-ninja-scope",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Token de MODO cacheado por instancia (ADR-048, "QR más rápido"): lo maneja
// createModoClient (_shared/modo_server.ts), clave ambiente + usuario + contraseña.
const MODO_BASES = {
  prod: Deno.env.get("MODO_API_BASE") ?? null,
  preprod: Deno.env.get("MODO_API_BASE_PREPROD") ?? null,
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const timer = edgeTimer("modo_create_qr");
  const json = (b: unknown, s = 200) =>
    new Response(JSON.stringify(b), {
      status: s,
      headers: { ...cors, ...timer.headers(), "Content-Type": "application/json" },
    });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  // Auth y body en paralelo. SEC-27b: getUser + claim con el helper
  // (401 / 400 no_tenant).
  const [session, body] = await Promise.all([
    authenticateTenantUser(req, { respond: json }),
    req.json().catch(() => null) as Promise<Record<string, unknown> | null>,
  ]);
  timer.mark("auth");
  if (session instanceof Response) return session;
  if (!body) return json({ error: "invalid_json" }, 400);
  const b: Record<string, unknown> = body;
  const action = String(b.action ?? "create");

  // SEC-27b: miembro activo ANTES de leer la credencial (antes iba en la misma
  // ronda y un no-miembro disparaba la lectura de secretos ajenos).
  const member = await requireTenantMember(session, { respond: json });
  timer.mark("member");
  if (member instanceof Response) return member;
  const { tenantId, admin } = member;

  // Una sola ronda: credenciales, ambiente y plan.
  // Credenciales del comercio: acepta las keys nuevas (username/password, el
  // esquema real de MODO) y las históricas (client_id/client_secret) para no
  // romper conexiones guardadas antes de validar el dialecto.
  const [secretRow, { data: methodRow }, allowedCreate] = await Promise.all([
    // ADR-057: al crear, la credencial de la sucursal del POS (si tiene); sobre
    // un intent, la misma con la que se creó.
    action === "create"
      ? loadProviderSecret(admin, tenantId, "modo", { storeId: bodyStoreId(b) })
      : intentSecretScope(admin, String(b.intent_id ?? "")).then((scope) =>
          loadProviderSecret(admin, tenantId, "modo", { scopeStoreId: scope })
        ),
    admin
      .from("tenant_payment_methods")
      .select("sandbox")
      .eq("tenant_id", tenantId)
      .eq("provider_key", "modo")
      .maybeSingle(),
    action === "create"
      ? admin
          .rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "modo" })
          .then((r: { data: unknown }) => r.data === true)
      : Promise.resolve(true),
  ]);
  timer.mark("prechecks");
  const creds = modoCredentials((secretRow?.secrets ?? null) as ModoSecretsRaw | null);
  if (!creds) return json({ error: "not_connected" }, 400);
  const base = modoBase(methodRow?.sandbox, MODO_BASES);
  if (action === "create" && !allowedCreate) {
    return json({ error: "payment_method_not_allowed" }, 403);
  }

  // ── Token (middleman), cacheado por instancia ──────────────────────────────
  const modo = createModoClient(base, creds, { fetch: (u, i) => fetch(u, i) });
  try {
    const { cached } = await modo.token();
    timer.mark(cached ? "token_cached" : "token");
  } catch (e) {
    if (e instanceof ModoApiError && e.kind === "unreachable") {
      return json({ error: "modo_unreachable", detail: e.detail }, 502);
    }
    return json({ error: "modo_no_token", detail: e instanceof ModoApiError ? e.detail : undefined }, 502);
  }

  // ── create ─────────────────────────────────────────────────────────────────
  if (action === "create") {
    // Gating de plan (enforcement real): ya validado arriba (allowedCreate) en
    // la misma ronda que las credenciales. El trigger en `payments` es la red
    // de seguridad para el registro de la venta.
    const amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return json({ error: "invalid_amount" }, 400);
    }
    const title = String(b.title ?? "Venta NinjaPos").slice(0, 120);

    // Id generado acá: el insert del intent corre en paralelo con la intención
    // en MODO (externalIntentionId = intent).
    const intent = { id: crypto.randomUUID() };
    // .then() arranca la consulta ya (los builders de supabase-js son perezosos).
    const insP = insertIntentWithScope(
      admin,
      { id: intent.id, tenant_id: tenantId, amount, provider_key: "modo" },
      secretRow?.scopeStoreId ?? null,
    ).then((res: { error: unknown }) => res);

    let r: Response;
    try {
      r = await modo.createIntention({
        intentId: intent.id,
        amount,
        title,
        storeId: creds.storeId,
      });
    } catch (e) {
      await insP;
      await admin
        .from("mp_payment_intents")
        .update({ status: "rejected" })
        .eq("id", intent.id);
      const detail = e instanceof ModoApiError ? e.detail : String(e).slice(0, 200);
      return json({ error: "modo_unreachable", detail }, 502);
    }
    const { error: intErr } = await insP;
    timer.mark("provider");
    if (intErr) {
      timer.log({ action, error: "intent_failed" });
      return json({ error: "intent_failed" }, 500);
    }
    if (!r.ok) {
      const detail = await r.text();
      await admin
        .from("mp_payment_intents")
        .update({ status: "rejected" })
        .eq("id", intent.id);
      return json({ error: "modo_error", detail: detail.slice(0, 300) }, 502);
    }
    const piBody = await r.json().catch(() => null);
    const created = parseCreatedIntention(piBody);
    if (!created.ok) {
      await admin
        .from("mp_payment_intents")
        .update({ status: "rejected" })
        .eq("id", intent.id);
      return created.error === "no_checkout"
        ? json({ error: "modo_no_checkout" }, 502)
        : json({ error: "modo_error", detail: JSON.stringify(piBody).slice(0, 300) }, 502);
    }
    // El POS renderiza init_point como QR; el deeplink abre la app de MODO.
    const { id: modoId, initPoint } = created.intention;
    await admin
      .from("mp_payment_intents")
      .update({ preference_id: modoId, init_point: initPoint })
      .eq("id", intent.id);
    timer.mark("save");
    timer.log({ action });
    return json({ intent_id: intent.id, init_point: initPoint });
  }

  // ── status ─────────────────────────────────────────────────────────────────
  if (action === "status") {
    const intentId = String(b.intent_id ?? "");
    if (!intentId) return json({ error: "invalid_intent" }, 400);
    const { data: row } = await admin
      .from("mp_payment_intents")
      .select("id, status, amount, preference_id, mp_payment_id")
      .eq("id", intentId)
      .eq("tenant_id", tenantId)
      .eq("provider_key", "modo")
      .maybeSingle();
    if (!row) return json({ error: "intent_not_found" }, 404);

    if (row.status !== "pending") {
      return json({ status: row.status, mp_payment_id: row.mp_payment_id });
    }

    if (!row.preference_id) return json({ status: "pending", mp_payment_id: null, state: "" });
    let r: Response;
    try {
      r = await modo.getIntention(String(row.preference_id));
    } catch (e) {
      const detail = e instanceof ModoApiError ? e.detail : String(e).slice(0, 200);
      return json({ error: "modo_unreachable", detail }, 502);
    }
    if (!r.ok) {
      return json(
        { error: "modo_error", detail: (await r.text()).slice(0, 300) },
        502,
      );
    }
    const d = decideModo({
      expectedAmount: row.amount,
      intentId: row.id,
      remote: parseIntentionStatus(await r.json().catch(() => null)),
    });

    if (d.status === "approved") {
      await admin
        .from("mp_payment_intents")
        .update({ status: "approved", mp_payment_id: String(row.preference_id) })
        .eq("id", row.id);
      return json({ status: "approved", mp_payment_id: String(row.preference_id) });
    }
    if (d.status === "rejected" || d.status === "cancelled") {
      await admin
        .from("mp_payment_intents")
        .update({ status: d.status })
        .eq("id", row.id);
      return json({ status: d.status, mp_payment_id: null });
    }
    return json({ status: "pending", mp_payment_id: null, state: d.state });
  }

  return json({ error: "invalid_action" }, 400);
});
