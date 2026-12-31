// =============================================================================
// Edge Function: mp_create_qr — crea una preferencia de Checkout Pro de Mercado
// Pago (link de pago). Lee el Access Token del tenant (payment_secrets,
// service_role), registra un mp_payment_intents y devuelve el init_point.
//
// Desde ADR-032 es el camino "Enviar link" (link compartible por WhatsApp /
// mail) y el respaldo cuando el tenant todavía no configuró su caja QR; el QR
// en el local va por la Orders API (Edge mp_qr). Respeta el switch Sandbox
// (token de prueba) y guarda el ambiente en el intent (mp_env) para que
// mp_webhook consulte el pago con la misma credencial.
//
// PAY-23 (ADR-297): con body.purpose = 'account_collection' y customer_id, el
// link cobra la deuda de cuenta corriente de ese cliente (total o parcial,
// nunca más que el saldo deudor). Sólo dueño o encargado, con las features
// cuenta_corriente y mercado_pago (además el trigger del intent las vuelve a
// exigir). La preferencia vence a las 72 h. El cobro lo registra el trigger
// mpi_account_link_collect cuando mp_webhook verifica el pago: no hay venta.
// =============================================================================
import { MP_API, tenantMpCredential } from "../_shared/mpAuth.ts";
import {
  ACCOUNT_LINK_ROLES,
  accountLinkAmountError,
  accountLinkTitle,
  parseLinkPurpose,
  preferenceExpiry,
} from "../_shared/accountLink.ts";
import { bodyStoreId, insertIntentWithScope } from "../_shared/paymentSecrets.ts";
import { edgeTimer } from "../_shared/timing.ts";
import { authenticateTenantUser, requireTenantMember } from "../_shared/tenantAuth.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-ninja-scope",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const timer = edgeTimer("mp_create_qr");
  const json = (b: unknown, s = 200) =>
    new Response(JSON.stringify(b), {
      status: s,
      headers: { ...cors, ...timer.headers(), "Content-Type": "application/json" },
    });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;

  // Auth y body en paralelo (ADR-048, "QR más rápido"). SEC-27: getUser +
  // claim current_tenant_id (401 / 400 no_tenant).
  const [session, b] = await Promise.all([
    authenticateTenantUser(req, { respond: json }),
    req.json().catch(() => null) as Promise<Record<string, unknown> | null>,
  ]);
  timer.mark("auth");
  if (session instanceof Response) return session;
  const { tenantId, admin } = session;
  if (!b) return json({ error: "invalid_json" }, 400);
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0) return json({ error: "invalid_amount" }, 400);
  let title = String(b.title ?? "Venta").slice(0, 120);
  const purpose = parseLinkPurpose(b);
  if (!purpose.ok) return json({ error: purpose.error }, 400);
  const isAccount = purpose.purpose === "account_collection";

  // SEC-27b: la membresía va ANTES de leer la credencial. Antes corría en
  // paralelo (ADR-048) y un no-miembro disparaba la lectura —y el refresh
  // OAuth— del Access Token de un negocio ajeno aunque después recibiera 403.
  const member = await requireTenantMember(session, { respond: json });
  timer.mark("member");
  if (member instanceof Response) return member;
  if (isAccount && !ACCOUNT_LINK_ROLES.includes(member.role)) return json({ error: "forbidden" }, 403);

  // Plan y credencial en paralelo (ya validado el miembro).
  // Gating de plan (enforcement real): el botón del POS sólo se oculta en la
  // UI; acá se bloquea de verdad. Esta Edge corre con service_role (saltea
  // RLS) y crea el intent ANTES del cobro, así que es el primer punto donde hay
  // que validar el plan del tenant. Sin el feature 'mercado_pago' no se genera
  // el link. (El trigger en `payments` es la red de seguridad de la venta.)
  const [{ data: mpAllowed }, cred, ccAllowed] = await Promise.all([
    admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "mercado_pago" }),
    // Access Token del tenant (producción o prueba según el switch Sandbox;
    // refresh OAuth incluido). ADR-057: la de la sucursal si tiene una propia.
    tenantMpCredential(admin, tenantId, null, { storeId: bodyStoreId(b) }),
    // PAY-23: link de cuenta corriente → además la feature cuenta_corriente.
    isAccount
      ? admin
          .rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "cuenta_corriente" })
          .then((r: { data: unknown }) => r.data === true)
      : Promise.resolve(true),
  ]);
  timer.mark("prechecks");
  if (mpAllowed !== true) return json({ error: "payment_method_not_allowed" }, 403);
  if (!ccAllowed) return json({ error: "feature_not_in_plan: cuenta_corriente" }, 403);
  if (!cred) return json({ error: "not_connected" }, 400);

  // PAY-23: cliente del negocio y monto contra su saldo deudor (del servidor).
  let customerName = "";
  if (purpose.purpose === "account_collection") {
    const [{ data: cust }, { data: bal, error: balErr }, { data: biz }] = await Promise.all([
      admin
        .from("customers")
        .select("id, name")
        .eq("id", purpose.customerId)
        .eq("tenant_id", tenantId)
        .is("deleted_at", null)
        .maybeSingle(),
      admin.rpc("account_balance", { p_customer: purpose.customerId }),
      admin.from("tenants").select("name").eq("id", tenantId).maybeSingle(),
    ]);
    if (!cust) return json({ error: "customer_not_found" }, 404);
    if (balErr) return json({ error: "balance_unavailable" }, 500);
    const amountErr = accountLinkAmountError(amount, Number(bal));
    if (amountErr) return json({ error: amountErr, balance: Number(bal) }, 400);
    customerName = String((cust as { name?: string }).name ?? "");
    title = accountLinkTitle((biz as { name?: string } | null)?.name);
  }

  // Intent (pending) → external_reference. El id se genera acá para crear la
  // preferencia en paralelo con el insert (el webhook llega recién cuando el
  // cliente paga, con el intent ya guardado).
  const intentId = crypto.randomUUID();
  const notificationUrl = `${url}/functions/v1/mp_webhook?intent=${intentId}`;

  const [ins, prefRes] = await Promise.all([
    insertIntentWithScope(
      admin,
      {
        id: intentId,
        tenant_id: tenantId,
        amount,
        provider_key: "mercadopago",
        mp_env: cred.env,
        ...(purpose.purpose === "account_collection"
          ? { purpose: "account_collection", customer_id: purpose.customerId, created_by: member.user.id }
          : {}),
      },
      cred.scopeStoreId,
    ),
    fetch(`${MP_API}/checkout/preferences`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cred.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        items: [
          {
            title,
            quantity: 1,
            unit_price: Math.round(amount * 100) / 100,
            currency_id: "ARS",
          },
        ],
        external_reference: intentId,
        notification_url: notificationUrl,
        binary_mode: true,
        // PAY-23: el link de cuenta corriente vence (72 h, como el barrido).
        ...(isAccount ? preferenceExpiry(new Date()) : {}),
      }),
    }).catch(() => null),
  ]);
  timer.mark("provider");
  if (ins.error) {
    timer.log({ error: "intent_failed" });
    return json({ error: "intent_failed" }, 500);
  }

  if (!prefRes || !prefRes.ok) {
    const detail = prefRes ? await prefRes.text() : "unreachable";
    await admin
      .from("mp_payment_intents")
      .update({ status: "rejected" })
      .eq("id", intentId);
    timer.log({ error: "mp_error" });
    return json({ error: "mp_error", detail: detail.slice(0, 300) }, 502);
  }
  const pref = (await prefRes.json()) as {
    id: string;
    init_point: string;
    sandbox_init_point?: string;
  };
  // Con credenciales de prueba el checkout válido es el sandbox_init_point.
  const initPoint =
    cred.env === "test"
      ? pref.sandbox_init_point || pref.init_point || ""
      : pref.init_point || pref.sandbox_init_point || "";

  await admin
    .from("mp_payment_intents")
    .update({ preference_id: pref.id, init_point: initPoint })
    .eq("id", intentId);
  timer.mark("save");
  if (purpose.purpose === "account_collection") {
    await admin.from("audit_logs").insert({
      tenant_id: tenantId,
      actor_user_id: member.user.id,
      entity_type: "mp_payment_intents",
      entity_id: intentId,
      action: "account_link_created",
      after_data: {
        customer_id: purpose.customerId,
        customer_name: customerName,
        amount,
        provider_key: "mercadopago",
        env: cred.env,
      },
    });
  }
  timer.log();

  return json({ intent_id: intentId, init_point: initPoint });
});
