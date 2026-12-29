// =============================================================================
// Edge Function: ualabis · Ualá Bis por link de pago + QR (F8 · ADR-143).
// API Cobros Online v2 (developers.ualabis.com.ar): token por username +
// client_id + client_secret_id del comercio y orden con checkout hosted de
// Ualá (tarjeta de crédito, débito o prepaga, con cuotas).
//
// Actions (body.action):
//   * create {amount, title?} → intent local (mp_payment_intents,
//     provider_key='ualabis', mp_env por el switch Sandbox = stage) + orden
//     POST /checkout con external_reference = intent.id y notification_url por
//     intent (dominio de hooks). El checkout_link es el init_point que el POS
//     muestra como QR y link. El uuid de la orden queda en preference_id.
//   * status {intent_id} → re-consulta la orden y sincroniza (respaldo del
//     webhook): PROCESSED o APPROVED + referencia propia + monto exacto →
//     approved · REJECTED → rejected.
//   * cancel {intent_id} → baja local del intent (la API no anula órdenes sin
//     pagar). Si el cliente igual paga, el webhook lo registra como approved y
//     queda en la conciliación.
//   * probe {username?, client_id?, client_secret_id?, environment?,
//     store_id?} → "Probar conexión": pide un token (dueño o encargado). Sin
//     credenciales tipeadas prueba las guardadas. No guarda nada.
//   * refund {intent_id} → devolución TOTAL de un cobro aprobado (dueño o
//     encargado) que no tiene una venta vigente (la venta se anula primero).
//     Fila en ualabis_refunds (una devolución viva por cobro) + POST
//     /orders/{uuid}/refund. El resultado final llega por ualabis_webhook.
//   * refund {intent_id, return_refund_id} (PAY-20) → pata de una devolución
//     del wizard (mp_refunds), con la venta vigente: sólo el cobro completo.
//     Ver _shared/returnRefundLeg.ts.
//
// Gating real: tenant_has_feature_for(tenant,'ualabis') en create y refund (y
// el trigger de payments vía payment_method_plan_key('ualabis')).
// Credencial: payment_secrets provider 'ualabis' (set_payment_secret). Nunca
// sale del servidor ni se loguea.
// =============================================================================
import {
  classifyRefundResponse,
  isAuthFailure,
  orderAmount,
  parseCreds,
  ualabisClient,
  UUID_RE,
  type UalaEnv,
} from "../_shared/ualabis.ts";
import {
  INTENT_COLS,
  clientFor,
  envOfIntent,
  hooksBase,
  intentEnvValue,
  loadCredsScoped,
  loadEnv,
  syncIntent,
  type IntentRow,
} from "../_shared/ualabis_server.ts";
import { bodyStoreId, insertIntentWithScope, intentSecretScope, isScopeUuid } from "../_shared/paymentSecrets.ts";
import { withHookToken } from "../_shared/hookToken.ts"; // SEC-29
import {
  afterProviderWrites,
  priorAttempt,
  returnRefundId,
  runReturnLeg,
  type PriorLedgerRow,
} from "../_shared/returnRefundLeg.ts"; // PAY-20
import { authenticateTenantUser, requireTenantMember } from "../_shared/tenantAuth.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), {
    status: s,
    headers: { ...cors, "Content-Type": "application/json" },
  });

const envLabel = (e: UalaEnv) => (e === "stage" ? "Prueba" : "Producción");

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  // SEC-27: getUser + claim current_tenant_id (401 / 400 no_tenant).
  const session = await authenticateTenantUser(req, { respond: json });
  if (session instanceof Response) return session;

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const action = String(b.action ?? "");

  // Miembro activo (y no suspendido) del tenant del JWT (SEC-27): 403 si no.
  const member = await requireTenantMember(session, { respond: json });
  if (member instanceof Response) return member;
  const { user, tenantId, admin, role } = member;
  const isManager = ["owner", "manager"].includes(String(role));

  // ── probe ("Probar conexión") ──────────────────────────────────────────────
  if (action === "probe") {
    if (!isManager) return json({ error: "forbidden" }, 403);
    const typed = parseCreds({
      username: b.username,
      client_id: b.client_id,
      client_secret_id: b.client_secret_id,
    });
    const storeId = isScopeUuid(b.store_id) ? b.store_id : null;
    const creds =
      typed ?? (await loadCredsScoped(admin, tenantId, { scopeStoreId: storeId }))?.creds ?? null;
    if (!creds) return json({ ok: false, error: "not_connected" });
    const env: UalaEnv =
      b.environment === "test" ? "stage" : b.environment === "prod" ? "prod" : await loadEnv(admin, tenantId);
    const r = await ualabisClient({ creds, env }).token(true);
    if (r.ok) {
      return json({
        ok: true,
        environment: env === "stage" ? "test" : "prod",
        label: `${envLabel(env)}: Ualá Bis aceptó las credenciales`,
      });
    }
    // ¿Son del otro ambiente? Se prueba el otro sin guardar nada.
    const other: UalaEnv = env === "stage" ? "prod" : "stage";
    const alt = isAuthFailure(r.httpStatus) ? await ualabisClient({ creds, env: other }).token(true) : null;
    return json({
      ok: false,
      environment: env === "stage" ? "test" : "prod",
      mismatch: alt?.ok ? (other === "stage" ? "test" : "prod") : null,
      summary: alt?.ok
        ? `Estas credenciales son de ${envLabel(other).toLowerCase()}, no de ${envLabel(env).toLowerCase()}.`
        : isAuthFailure(r.httpStatus)
          ? "Ualá Bis rechazó el usuario, el Client ID o el Client Secret. Copialos de nuevo desde Ualá Bis, Cobros online, API."
          : "No pudimos comunicarnos con Ualá Bis. Probá de nuevo en unos segundos.",
    });
  }

  // ADR-057: al crear, la conexión de la sucursal del POS (si tiene); sobre
  // un intent, la misma con la que se creó.
  const conn = await loadCredsScoped(
    admin,
    tenantId,
    action === "create"
      ? { storeId: bodyStoreId(b) }
      : { scopeStoreId: await intentSecretScope(admin, String(b.intent_id ?? "")) },
  );
  if (!conn) return json({ error: "not_connected" }, 400);
  const creds = conn.creds;

  // ── create ─────────────────────────────────────────────────────────────────
  if (action === "create") {
    const { data: allowed } = await admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "ualabis" });
    if (allowed !== true) return json({ error: "payment_method_not_allowed" }, 403);

    const amount = Math.round(Number(b.amount) * 100) / 100;
    const check = orderAmount(amount);
    if (!check.ok) return json({ error: check.error }, 400);

    const env = await loadEnv(admin, tenantId);
    const hooks = `${hooksBase()}/ualabis`;
    const description = typeof b.title === "string" ? b.title.slice(0, 120) : "Venta";

    const { data: intent, error: intErr } = await insertIntentWithScope(
      admin,
      { tenant_id: tenantId, amount, provider_key: "ualabis", mp_env: intentEnvValue(env) },
      conn.scopeStoreId,
    );
    if (intErr || !intent) return json({ error: "intent_failed" }, 500);
    const intentId = (intent as { id: string }).id;

    const appUrl = (Deno.env.get("APP_URL") ?? "https://pos.soft.ninja").replace(/\/+$/, "");
    // Marca del negocio para la pantalla de regreso (dato público: nombre y logo).
    const { data: br } = await admin.from("tenant_branding").select("trade_name, logo_url").eq("tenant_id", tenantId).maybeSingle();
    const { data: tn } = await admin.from("tenants").select("name").eq("id", tenantId).maybeSingle();
    const shopName = String((br as { trade_name?: string } | null)?.trade_name || (tn as { name?: string } | null)?.name || "").trim().slice(0, 80);
    const shopLogo = String((br as { logo_url?: string } | null)?.logo_url ?? "").trim();
    const brandQs =
      (shopName ? `&n=${encodeURIComponent(shopName)}` : "") +
      (/^https:\/\//.test(shopLogo) && shopLogo.length < 600 ? `&l=${encodeURIComponent(shopLogo)}` : "");
    const input = {
      amount,
      description,
      // Regreso del cliente a una página real de la app: las Edge Functions
      // sirven HTML como texto plano (se veía el código de la página).
      callbackSuccess: `${appUrl}/pagar/listo?estado=ok&medio=ualabis${brandQs}`,
      callbackFail: `${appUrl}/pagar/listo?estado=error&medio=ualabis${brandQs}`,
      notificationUrl: await withHookToken(`${hooks}?intent=${intentId}`, intentId),
      externalReference: intentId,
    };

    const created = await clientFor(creds, env).createOrder(input);
    if (!created.ok) {
      await admin.from("mp_payment_intents").update({ status: "rejected" }).eq("id", intentId);
      const auth = created.httpStatus === 401 || created.httpStatus === 403;
      return json({ error: auth ? "ualabis_auth_failed" : "ualabis_error", detail: created.detail }, 502);
    }

    const { error: upErr } = await admin
      .from("mp_payment_intents")
      .update({ init_point: created.value.checkoutLink, preference_id: created.value.uuid })
      .eq("id", intentId);
    if (upErr) return json({ error: "intent_failed" }, 500);

    await admin.from("audit_logs").insert({
      tenant_id: tenantId,
      actor_user_id: user.id,
      entity_type: "mp_payment_intents",
      entity_id: intentId,
      action: "ualabis_order_created",
      after_data: { amount, env, order_uuid: created.value.uuid },
    });

    return json({ intent_id: intentId, init_point: created.value.checkoutLink });
  }

  // ── status / cancel / refund ───────────────────────────────────────────────
  const intentId = String(b.intent_id ?? "");
  if (!UUID_RE.test(intentId)) return json({ error: "invalid_intent" }, 400);
  const { data: rowData } = await admin
    .from("mp_payment_intents")
    .select(INTENT_COLS)
    .eq("id", intentId)
    .eq("tenant_id", tenantId)
    .eq("provider_key", "ualabis")
    .maybeSingle();
  const row = rowData as IntentRow | null;
  if (!row) return json({ error: "intent_not_found" }, 404);

  const resync = async () =>
    row.status === "pending" && row.preference_id ? await syncIntent(admin, row, creds, "status", user.id) : null;

  if (action === "status") {
    const res = await resync();
    if (!res) return json({ status: row.status, mp_payment_id: row.mp_payment_id });
    if ("error" in res) return json(res, 502);
    return json({ status: res.status, mp_payment_id: res.mp_payment_id });
  }

  if (action === "cancel") {
    if (row.status !== "pending") return json({ ok: true, status: row.status });
    // Última verificación: si el cliente justo pagó, gana el pago.
    const res = await resync();
    if (res && !("error" in res) && res.status !== "pending") return json({ ok: true, status: res.status });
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
        action: "ualabis_order_cancelled",
        after_data: { amount: Number(row.amount) },
      });
    }
    return json({ ok: true, status: "cancelled" });
  }

  if (action === "refund") {
    // PAY-20: pata de una devolución del wizard (mp_refunds, return_refund_id).
    // La autorizó return_sale_v2 (PIN 'reintegro_mp'); el claim valida que la
    // pida quien la registró o un dueño o encargado, y la feature reintegro_mp.
    const legId = returnRefundId(b);
    if (legId) {
      const { data: legAllowed } = await admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "ualabis" });
      if (legAllowed !== true) return json({ error: "payment_method_not_allowed" }, 403);
      const out = await runReturnLeg(
        admin,
        { refundId: legId, tenantId, userId: user.id, provider: "ualabis", intentId: row.id },
        async (leg) => {
          // Sólo el cobro completo (return_sale_v2 ya lo exige: provider_refund_full_only).
          if (row.status !== "approved" || !row.preference_id) return { state: "failed", code: "not_refundable" };
          const amount = Number(row.amount);
          if (Math.abs(leg.amount - amount) > 0.005) return { state: "failed", code: "full_only" };
          // Lo que ya se pidió para ESTA pata: no se vuelve a mandar si pudo salir.
          const { data: prior, error: priorErr } = await admin
            .from("ualabis_refunds")
            .select("id, status, error_code")
            .eq("tenant_id", tenantId)
            .eq("return_refund_id", leg.id);
          if (priorErr) return { state: "failed", code: "needs_review:prior_read" };
          const again = priorAttempt((prior ?? []) as PriorLedgerRow[]);
          if (again) return again;
          const { data: refund, error: insErr } = await admin
            .from("ualabis_refunds")
            .insert({
              tenant_id: tenantId,
              intent_id: row.id,
              return_refund_id: leg.id,
              order_uuid: row.preference_id,
              amount,
              status: "requested",
              requested_by: user.id,
            })
            .select("id")
            .single();
          if (insErr || !refund) {
            const dup = (insErr as { code?: string } | null)?.code === "23505";
            return { state: "failed", code: dup ? "refund_in_progress" : "retry_insert" };
          }
          const refundId = (refund as { id: string }).id;
          const r = await clientFor(creds, envOfIntent(row)).refund(
            row.preference_id,
            amount,
            await withHookToken(`${hooksBase()}/ualabis?refund=${refundId}`, refundId),
          );
          const c = classifyRefundResponse(r.httpStatus, r.body);
          const ledgerUpd = await admin
            .from("ualabis_refunds")
            .update({ status: c.state, error_code: c.code })
            .eq("id", refundId)
            .eq("status", "requested");
          const auditIns = await admin.from("audit_logs").insert({
            tenant_id: tenantId,
            actor_user_id: user.id,
            entity_type: "ualabis_refunds",
            entity_id: refundId,
            action: `ualabis_refund_${c.state}`,
            after_data: {
              intent_id: row.id,
              order_uuid: row.preference_id,
              amount,
              code: c.code,
              env: envOfIntent(row),
              return_refund_id: leg.id,
              sale_id: leg.sale_id,
            },
          });
          if (ledgerUpd.error || auditIns.error) {
            console.error("ualabis return leg write failed", { leg: leg.id, refundId, ledger: ledgerUpd.error?.message, audit: auditIns.error?.message });
          }
          return afterProviderWrites(
            { state: c.state, code: c.code, ref: refundId },
            { ledger: ledgerUpd, audit: auditIns },
            refundId,
          );
        },
      );
      return json(out.body, out.http);
    }
    if (!isManager) return json({ error: "forbidden" }, 403);
    const { data: allowed } = await admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "ualabis" });
    if (allowed !== true) return json({ error: "payment_method_not_allowed" }, 403);
    if (row.status !== "approved" || !row.preference_id) return json({ error: "not_refundable" }, 409);

    // Con una venta vigente, primero se anula la venta (la devolución es total).
    const { data: pays } = await admin
      .from("payments")
      .select("sale_id, sales(status)")
      .eq("tenant_id", tenantId)
      .eq("method", "qr")
      .in("reference", [row.id, row.preference_id]);
    const liveSale = ((pays ?? []) as { sales: { status?: string } | null }[]).some(
      (p) => p.sales && p.sales.status !== "voided",
    );
    if (liveSale) return json({ error: "sale_active" }, 409);

    // Una devolución viva por cobro (índice único parcial): el reintento de un
    // pedido que ya salió no manda otro.
    const amount = Number(row.amount);
    const { data: refund, error: insErr } = await admin
      .from("ualabis_refunds")
      .insert({
        tenant_id: tenantId,
        intent_id: row.id,
        order_uuid: row.preference_id,
        amount,
        status: "requested",
        requested_by: user.id,
      })
      .select("id")
      .single();
    if (insErr || !refund) {
      const dup = (insErr as { code?: string } | null)?.code === "23505";
      return json({ error: dup ? "refund_in_progress" : "refund_failed" }, dup ? 409 : 500);
    }
    const refundId = (refund as { id: string }).id;

    const r = await clientFor(creds, envOfIntent(row)).refund(
      row.preference_id,
      amount,
      await withHookToken(`${hooksBase()}/ualabis?refund=${refundId}`, refundId),
    );
    const c = classifyRefundResponse(r.httpStatus, r.body);
    await admin
      .from("ualabis_refunds")
      .update({ status: c.state, error_code: c.code })
      .eq("id", refundId)
      .eq("status", "requested");
    await admin.from("audit_logs").insert({
      tenant_id: tenantId,
      actor_user_id: user.id,
      entity_type: "ualabis_refunds",
      entity_id: refundId,
      action: `ualabis_refund_${c.state}`,
      after_data: { intent_id: row.id, order_uuid: row.preference_id, amount, code: c.code, env: envOfIntent(row) },
    });
    return json({ refund_id: refundId, status: c.state, error: c.state === "failed" ? c.code : undefined });
  }

  return json({ error: "invalid_action" }, 400);
});
