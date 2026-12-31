// =============================================================================
// Edge Function: mobbex_create_qr — crea un checkout de Mobbex para cobrar por
// QR. Lee las credenciales del tenant (payment_secrets: api_key + access_token,
// service_role), registra un mp_payment_intents (provider 'mobbex') y devuelve
// la URL del checkout para mostrar como QR.
//
// Body: { amount, title?, customer_id? }. El checkout lleva:
//   * customer {email,name,identification}: del cliente de la venta
//     (customer_id del tenant) o, si falta, el email del cajero + "Consumidor
//     Final" + identificación "0" (Mobbex avisa que sin customer el checkout
//     dejará de crearse).
//   * webhooksType "final": Mobbex no notifica los intentos fallidos mientras
//     el checkout está abierto (el cliente puede reintentar).
//   * SIN installments: el formato de la API son referencias de planes de la
//     cuenta Mobbex del comercio. Las cuotas e intereses que ve el cliente son
//     los configurados en Mobbex; el recargo del plan elegido en el POS ya
//     viene sumado en `amount` (ver ADR-024, addendum 2026-10-11).
// Mobbex responde HTTP 200 también en error ({ result:false, code, error }).
// Lógica pura en _shared/mobbex.ts.
//
// Latencia (PAY-12, ADR-287, patrón de ADR-048): auth y body en paralelo;
// plan, credencial y cliente de la venta en una sola ronda (después de la
// membresía); el id del intent se genera acá para crear el checkout en Mobbex
// en paralelo con el insert. Tiempos por etapa en el log y en Server-Timing.
// =============================================================================
import {
  MOBBEX_API,
  buildCheckoutBody,
  mobbexCustomer,
  parseCheckoutResponse,
} from "../_shared/mobbex.ts";
import { bodyStoreId, insertIntentWithScope, loadProviderSecret } from "../_shared/paymentSecrets.ts";
import { withHookToken } from "../_shared/hookToken.ts"; // SEC-30
import { authenticateTenantUser, requireTenantMember } from "../_shared/tenantAuth.ts";
import { edgeTimer } from "../_shared/timing.ts"; // PAY-12

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-ninja-scope",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const timer = edgeTimer("mobbex_create_qr");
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
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0) return json({ error: "invalid_amount" }, 400);
  const title = String(b.title ?? "Venta").slice(0, 120);

  // Miembro activo (y no suspendido) del tenant del JWT (SEC-27): 403 si no.
  // Va ANTES de leer la credencial (SEC-27b).
  const member = await requireTenantMember(session, { respond: json });
  timer.mark("member");
  if (member instanceof Response) return member;
  const { user, tenantId, admin } = member;

  // Una sola ronda: plan, credenciales Mobbex y cliente de la venta (opcional,
  // siempre del mismo tenant).
  // Gating de plan (enforcement real): el botón "Cobrar con QR · Mobbex" del POS
  // sólo se oculta en la UI; acá se bloquea de verdad. Esta Edge corre con
  // service_role (saltea RLS) y crea el intent ANTES del cobro. Sin el feature
  // 'mobbex' no se genera el checkout. (El trigger en `payments` es la red de
  // seguridad para el registro de la venta.)
  type CustomerRow = { name: string | null; email: string | null; document_number: string | null };
  const customerId = String(b.customer_id ?? "");
  const [mbxAllowed, secretRow, customerRow] = await Promise.all([
    admin
      .rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "mobbex" })
      .then((r: { data: unknown }) => r.data === true),
    loadProviderSecret(admin, tenantId, "mobbex", { storeId: bodyStoreId(b) }),
    /^[0-9a-f-]{36}$/i.test(customerId)
      ? admin
          .from("customers")
          .select("name, email, document_number")
          .eq("id", customerId)
          .eq("tenant_id", tenantId)
          .is("deleted_at", null)
          .maybeSingle()
          .then((r: { data: unknown }) => (r.data ?? null) as CustomerRow | null)
      : Promise.resolve(null as CustomerRow | null),
  ]);
  timer.mark("prechecks");
  if (!mbxAllowed) return json({ error: "payment_method_not_allowed" }, 403);

  const sec = (secretRow?.secrets ?? {}) as { api_key?: string; access_token?: string };
  if (!sec.api_key || !sec.access_token) return json({ error: "not_connected" }, 400);

  // Id generado acá: el insert del intent pendiente corre en paralelo con el
  // checkout en Mobbex (reference = intent).
  const intent = { id: crypto.randomUUID() };
  // .then() arranca la consulta ya (los builders de supabase-js son perezosos).
  const insP = insertIntentWithScope<{ id: string }>(
    admin,
    { id: intent.id, tenant_id: tenantId, amount, provider_key: "mobbex" },
    secretRow?.scopeStoreId ?? null,
  ).then((r) => r);

  const webhook = `${url}/functions/v1/mobbex_webhook?intent=${intent.id}`;
  // SEC-30 (ADR-202): el aviso lleva `&t=` (HMAC del intent); el retorno del
  // navegador usa la URL sin token para no exponerlo al cliente.
  const webhookWithToken = await withHookToken(webhook, intent.id);

  const checkoutBody = buildCheckoutBody({
    amount,
    reference: intent.id,
    description: title,
    webhookUrl: webhookWithToken,
    returnUrl: webhook,
    customer: mobbexCustomer(customerRow, { email: user.email ?? null }),
  });

  // Crea el checkout en Mobbex.
  let res: Response | null = null;
  try {
    res = await fetch(`${MOBBEX_API}/p/checkout`, {
      method: "POST",
      headers: {
        "x-api-key": sec.api_key,
        "x-access-token": sec.access_token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(checkoutBody),
    });
  } catch {
    res = null;
  }
  const { data: inserted, error: intErr } = await insP;
  timer.mark("provider");
  if (intErr || !inserted) {
    timer.log({ error: "intent_failed" });
    return json({ error: "intent_failed" }, 500);
  }
  if (!res) {
    await admin.from("mp_payment_intents").update({ status: "rejected" }).eq("id", intent.id);
    timer.log({ error: "mobbex_error" });
    return json({ error: "mobbex_error", detail: "unreachable" }, 502);
  }
  const out = parseCheckoutResponse(res.status, await res.json().catch(() => null));
  if (!out.ok) {
    await admin.from("mp_payment_intents").update({ status: "rejected" }).eq("id", intent.id);
    timer.log({ error: "mobbex_error" });
    return json(
      { error: "mobbex_error", code: out.code, detail: `${out.code}: ${out.error}`.slice(0, 300) },
      502,
    );
  }
  if (out.warnings.length) console.warn("[mobbex_create_qr] warnings", out.warnings);
  const initPoint = out.url;

  await admin
    .from("mp_payment_intents")
    .update({ preference_id: out.id, init_point: initPoint })
    .eq("id", intent.id);
  timer.mark("save");
  timer.log();

  return json({ intent_id: intent.id, init_point: initPoint });
});
