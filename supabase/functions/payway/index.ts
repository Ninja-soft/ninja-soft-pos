// =============================================================================
// Edge Function: payway (F8 · H17 / H17b). Cobro con Payway por el CHECKOUT
// PROPIO de NinjaPos: el formulario hosted (checkout-payment-button) ya no se
// usa (su link no se pudo validar en sandbox: 412 con las keys públicas).
//
// Actions (body.action):
//   * create {amount, origin} → intent local (mp_payment_intents,
//     provider_key='payway') y init_point = {origin}/pagar/{intent}. Ahí el
//     cliente tokeniza la tarjeta contra Payway y la Edge payway_checkout
//     (action pay) cobra con la API Key privada. No se manda notifications_url.
//   * status {intent_id} → si el intent sigue pendiente y payway_checkout dejó
//     un id de pago (mp_payment_id numérico, caso "en revisión"), re-verifica
//     contra GET {v2}/payments/{id}: approved + monto EXACTO en centavos +
//     site_transaction_id del intent → approved; rejected/annulled o monto
//     distinto → rejected. Sin id → pending (el cobro sincrónico de
//     payway_checkout es el que aprueba en el caso normal).
//   * refund {intent_id, return_refund_id} (PAY-21) → pata de una devolución
//     del wizard (mp_refunds): POST {v2}/payments/{id}/refunds con el monto
//     de la pata en centavos (total o parcial), fila en payway_refunds y
//     audit_logs. Ver _shared/paywayRefundLeg.ts y _shared/returnRefundLeg.ts.
//
// Bases v2 (elige tenant_payment_methods.sandbox): sandbox
// https://developers.decidir.com/api/v2 · prod
// https://ventasonline.payway.com.ar/api/v2. Lógica pura en _shared/payway.ts.
// Gating real: tenant_has_feature_for(tenant,'payway') en create y refund
// (refund además reintegro_mp, en el claim y en return_sale_v2).
// Credenciales: public_apikey + private_apikey + site en payment_secrets
// provider_key='payway'.
//
// Latencia (PAY-12, ADR-287, patrón de ADR-048): auth y body en paralelo;
// credencial, ambiente y plan en una sola ronda (después de la membresía); el
// intent se inserta ya con su init_point (id generado acá). Tiempos por
// etapa en el log y en Server-Timing.
// =============================================================================
import { authenticateTenantUser, requireTenantMember } from "../_shared/tenantAuth.ts";
import { decidePaymentStatus, paywayPaymentId, paywayV2Base } from "../_shared/payway.ts";
import { bodyStoreId, insertIntentWithScope, intentSecretScope, loadProviderSecret } from "../_shared/paymentSecrets.ts";
import { returnRefundId, runReturnLeg } from "../_shared/returnRefundLeg.ts"; // PAY-21
import { executePaywayLeg, type PaywayLegStore } from "../_shared/paywayRefundLeg.ts"; // PAY-21
import { edgeTimer } from "../_shared/timing.ts"; // PAY-12

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-ninja-scope",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const timer = edgeTimer("payway");
  const json = (b: unknown, s = 200) =>
    new Response(JSON.stringify(b), {
      status: s,
      headers: { ...cors, ...timer.headers(), "Content-Type": "application/json" },
    });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  // SEC-27b: getUser + claim con el helper (401 / 400 no_tenant), en paralelo
  // con el body.
  const [session, body] = await Promise.all([
    authenticateTenantUser(req, { respond: json }),
    req.json().catch(() => null) as Promise<Record<string, unknown> | null>,
  ]);
  timer.mark("auth");
  if (session instanceof Response) return session;
  if (!body) return json({ error: "invalid_json" }, 400);
  const b: Record<string, unknown> = body;
  const action = String(b.action ?? "");

  // Miembro activo (no suspendido) del tenant de la sesión: 403 si no. Va
  // ANTES de leer la credencial (SEC-27b).
  const member = await requireTenantMember(session, { respond: json });
  timer.mark("member");
  if (member instanceof Response) return member;
  const { tenantId, admin, user } = member;

  // Una sola ronda: credencial, ambiente y (en create) plan.
  const [secretRow, { data: methodRow }, allowedCreate] = await Promise.all([
    action === "create"
      ? loadProviderSecret(admin, tenantId, "payway", { storeId: bodyStoreId(b) })
      : intentSecretScope(admin, String(b.intent_id ?? "")).then((scope) =>
          loadProviderSecret(admin, tenantId, "payway", { scopeStoreId: scope })
        ),
    admin
      .from("tenant_payment_methods")
      .select("sandbox")
      .eq("tenant_id", tenantId)
      .eq("provider_key", "payway")
      .maybeSingle(),
    action === "create"
      ? admin
          .rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "payway" })
          .then((r: { data: unknown }) => r.data === true)
      : Promise.resolve(true),
  ]);
  timer.mark("prechecks");
  const sec = (secretRow?.secrets ?? {}) as {
    public_apikey?: string;
    private_apikey?: string;
    site?: string;
  };
  if (!sec.public_apikey || !sec.private_apikey || !sec.site) {
    return json({ error: "not_connected" }, 400);
  }

  const v2 = paywayV2Base(methodRow?.sandbox);

  // ── create ─────────────────────────────────────────────────────────────────
  // Checkout PROPIO (H17b): ya no se usa el formulario hosted de Payway. El
  // POS recibe como init_point la página pública /pagar/{intent} de la app
  // (marca del negocio, cuotas de los Planes, tarjeta). El cobro real lo hace
  // payway_checkout (action pay) con el token del navegador.
  if (action === "create") {
    if (!allowedCreate) return json({ error: "payment_method_not_allowed" }, 403);

    const amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return json({ error: "invalid_amount" }, 400);
    }
    // Origen de la app que abre el checkout (multi-dominio: lo manda el POS).
    let origin = "";
    try {
      const o = new URL(String(b.origin ?? ""));
      if (o.protocol !== "https:" && o.hostname !== "localhost") {
        return json({ error: "invalid_origin" }, 400);
      }
      origin = o.origin;
    } catch {
      return json({ error: "invalid_origin" }, 400);
    }

    // Id generado acá: el intent se inserta ya con su init_point (antes era
    // insert + update).
    const intentId = crypto.randomUUID();
    const initPoint = `${origin}/pagar/${intentId}`;
    const { data: intent, error: intErr } = await insertIntentWithScope<{ id: string }>(
      admin,
      { id: intentId, tenant_id: tenantId, amount, provider_key: "payway", init_point: initPoint },
      secretRow?.scopeStoreId ?? null,
    );
    timer.mark("intent");
    if (intErr || !intent) {
      timer.log({ action, error: "intent_failed" });
      return json({ error: "intent_failed" }, 500);
    }
    timer.log({ action });
    return json({ intent_id: intent.id, init_point: initPoint });
  }

  // ── status ─────────────────────────────────────────────────────────────────
  if (action === "status") {
    const intentId = String(b.intent_id ?? "");
    if (!intentId) return json({ error: "invalid_intent" }, 400);
    const { data: row } = await admin
      .from("mp_payment_intents")
      .select("id, status, amount, mp_payment_id")
      .eq("id", intentId)
      .eq("tenant_id", tenantId)
      .eq("provider_key", "payway")
      .maybeSingle();
    if (!row) return json({ error: "intent_not_found" }, 404);

    if (row.status !== "pending") {
      // amount: el checkout propio puede haber sumado recargo de cuotas — el
      // POS registra la venta por el TOTAL final.
      return json({
        status: row.status,
        mp_payment_id: paywayPaymentId(row.mp_payment_id),
        amount: Number(row.amount),
      });
    }

    // Sólo hay algo que verificar si payway_checkout guardó un id de pago.
    const paymentId = paywayPaymentId(row.mp_payment_id);
    if (!paymentId) {
      return json({ status: "pending", mp_payment_id: null });
    }
    let r: Response;
    try {
      r = await fetch(`${v2}/payments/${paymentId}`, {
        headers: { apikey: sec.private_apikey },
      });
    } catch {
      return json({ status: "pending", mp_payment_id: null });
    }
    if (r.status === 404) {
      return json({ status: "pending", mp_payment_id: null });
    }
    if (!r.ok) {
      return json(
        { error: "payway_error", detail: (await r.text()).slice(0, 300) },
        502,
      );
    }
    const decision = decidePaymentStatus(
      await r.json().catch(() => null),
      Number(row.amount),
      row.id,
    );
    if (decision.status === "approved" || decision.status === "rejected") {
      await admin
        .from("mp_payment_intents")
        .update({ status: decision.status })
        .eq("id", row.id)
        .eq("status", "pending");
      return json({
        status: decision.status,
        mp_payment_id: decision.status === "approved" ? paymentId : null,
        amount: Number(row.amount),
      });
    }
    return json({ status: "pending", mp_payment_id: null });
  }

  // ── refund (PAY-21) ────────────────────────────────────────────────────────
  // Pata de una devolución del wizard (mp_refunds, return_refund_id). La
  // autorizó return_sale_v2 (PIN 'reintegro_mp'); el claim valida medio,
  // intent, quien la pide (quien la registró o dueño / encargado) y la
  // feature reintegro_mp antes de tocarla.
  if (action === "refund") {
    const legId = returnRefundId(b);
    if (!legId) return json({ error: "invalid_refund" }, 400);
    const intentId = String(b.intent_id ?? "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(intentId)) {
      return json({ error: "invalid_intent" }, 400);
    }
    const { data: allowed } = await admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "payway" });
    if (allowed !== true) return json({ error: "payment_method_not_allowed" }, 403);
    const { data: row } = await admin
      .from("mp_payment_intents")
      .select("id, status, amount, mp_payment_id")
      .eq("id", intentId)
      .eq("tenant_id", tenantId)
      .eq("provider_key", "payway")
      .maybeSingle();
    if (!row) return json({ error: "intent_not_found" }, 404);

    const sandbox = methodRow?.sandbox === true;
    const http = async (method: "GET" | "POST", path: string, body?: unknown) => {
      const r = await fetch(`${v2}${path}`, {
        method,
        headers: { apikey: sec.private_apikey!, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await r.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      return { status: r.status, body: parsed };
    };
    const store: PaywayLegStore = {
      priorRows: async (id) => {
        const { data, error } = await admin
          .from("payway_refunds")
          .select("id, status, error_code, refund_ref")
          .eq("tenant_id", tenantId)
          .eq("return_refund_id", id);
        return { data, error };
      },
      intentRows: async (iid) => {
        const { data, error } = await admin
          .from("payway_refunds")
          .select("amount, status, error_code")
          .eq("tenant_id", tenantId)
          .eq("intent_id", iid);
        return { data, error };
      },
      insertRow: async (r) => {
        const { data, error } = await admin.from("payway_refunds").insert(r).select("id").single();
        return { id: (data as { id?: string } | null)?.id ?? null, error };
      },
      updateRow: async (id, patch) => {
        const { data, error } = await admin
          .from("payway_refunds")
          .update(patch)
          .eq("id", id)
          .eq("tenant_id", tenantId)
          .eq("status", "requested")
          .select("id");
        // Sin fila cerrada no se da por registrada (needs_review:ledger_write_*).
        if (!error && (!data || data.length === 0)) return { error: { message: "no_row_updated" } };
        return { error };
      },
      audit: async (e) => {
        const { error } = await admin.from("audit_logs").insert({
          tenant_id: tenantId,
          actor_user_id: user.id,
          entity_type: "payway_refunds",
          entity_id: e.entity_id,
          action: e.action,
          after_data: e.after_data,
        });
        return { error };
      },
    };
    const out = await runReturnLeg(
      admin,
      { refundId: legId, tenantId, userId: user.id, provider: "payway", intentId: row.id },
      (leg) =>
        executePaywayLeg({
          store,
          http,
          tenantId,
          userId: user.id,
          intent: row as { id: string; status: string; amount: number; mp_payment_id: unknown },
          leg,
          sandbox,
        }),
    );
    if (out.http >= 500 || out.body.status === "error") {
      console.error("payway return leg", { leg: legId, http: out.http, error: out.body.error });
    }
    return json(out.body, out.http);
  }

  return json({ error: "invalid_action" }, 400);
});
