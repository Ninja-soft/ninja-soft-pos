// =============================================================================
// Edge Function: mp_payment_link — backend PÚBLICO de los links de pago
// reutilizables de Mercado Pago (PAY-25, ADR-300). verify_jwt = false: la
// consume la página /pagar/l/<id> que abre quien paga (sin sesión). El uuid del
// link es la credencial (link_token), como en /pagar/[intent].
//
// Actions (body.action):
//   * info {link_id} → título, monto (o abierto), negocio (nombre, logo,
//     acento), vencimiento y estado efectivo. No expone ids internos.
//   * checkout {link_id, amount?} → si el link está vivo (no anulado, no
//     vencido a la hora del SERVIDOR, con usos disponibles) y el negocio tiene
//     links_pago + mercado_pago (tenant_has_feature_for), arma la preferencia
//     de Checkout Pro con el token del negocio (o de la sucursal, ADR-057):
//     external_reference = link, notification_url = mp_webhook?link=<id>&env=,
//     vencimiento = expires_at del link. Monto fijo: la preferencia se guarda
//     y se reusa. Monto abierto: el monto del cuerpo (validado) y una
//     preferencia por pedido. Devuelve el init_point para redirigir.
//
// El pago lo verifica mp_webhook (re-consulta /v1/payments/{id}) y lo registra
// _payment_link_record (un intent hijo por pago, idempotente). Nada de lo que
// llega acá acredita nada.
// =============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { clientIp, createIpLimiter, readJsonLimited } from "../_shared/requestGuard.ts";
import { MP_API, tenantMpCredential } from "../_shared/mpAuth.ts";
import { businessDisplayName, fetchTradeName } from "../_shared/businessName.ts";
import {
  checkoutAmount,
  isLinkId,
  linkNotificationUrl,
  linkPreferenceBody,
  PAYMENT_LINK_FEATURES,
  paymentLinkState,
  pickInitPoint,
  type PaymentLinkRow,
} from "../_shared/paymentLink.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// La página pide `info` una vez y `checkout` al tocar "Pagar": 60/min sobra.
const ipLimiter = createIpLimiter(60, 60_000);

const LINK_COLUMNS =
  "id, tenant_id, store_id, title, amount, max_uses, uses_count, status, expires_at, deleted_at, preference_id, init_point, mp_env, secret_store_id";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!ipLimiter.hit(clientIp(req))) return json({ error: "rate_limited" }, 429);

  let b: Record<string, unknown> | null = null;
  try {
    b = (await readJsonLimited(req, 4_096)) as Record<string, unknown>;
  } catch {
    b = null;
  }
  if (!b || typeof b !== "object") return json({ error: "invalid_json" }, 400);
  const action = b.action;
  if (action !== "info" && action !== "checkout") return json({ error: "invalid_action" }, 400);
  if (!isLinkId(b.link_id)) return json({ error: "not_found" }, 404);

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  const { data: raw, error: linkErr } = await admin.from("payment_links").select(LINK_COLUMNS).eq("id", b.link_id).maybeSingle();
  if (linkErr) return json({ error: "unavailable" }, 503);
  const link = raw as PaymentLinkRow | null;
  if (!link) return json({ error: "not_found" }, 404);

  // Gating real (enforcement server-side): sin el plan el link no cobra.
  const flags = await Promise.all(
    PAYMENT_LINK_FEATURES.map((key) =>
      admin.rpc("tenant_has_feature_for", { p_tenant: link.tenant_id, p_key: key }).then((r: { data: unknown }) => r.data === true),
    ),
  );
  const allowed = flags.every(Boolean);
  const state = allowed ? paymentLinkState(link, new Date()) : "unavailable";

  if (action === "info") {
    const [{ data: tenant }, { data: branding }, tradeName] = await Promise.all([
      admin.from("tenants").select("name").eq("id", link.tenant_id).maybeSingle(),
      admin.from("tenant_branding").select("logo_url, accent, legal_name").eq("tenant_id", link.tenant_id).maybeSingle(),
      fetchTradeName(admin, link.tenant_id),
    ]);
    const br = branding as { logo_url?: string | null; accent?: string | null; legal_name?: string | null } | null;
    return json({
      status: state,
      title: link.title,
      amount: link.amount == null ? null : Number(link.amount),
      open_amount: link.amount == null,
      expires_at: link.expires_at,
      tenant_name: businessDisplayName({
        tradeName,
        tenantName: (tenant as { name?: string } | null)?.name,
        legalName: br?.legal_name,
      }),
      logo_url: br?.logo_url ?? null,
      accent: br?.accent ?? null,
    });
  }

  // ── checkout ────────────────────────────────────────────────────────────────
  if (state !== "active") return json({ error: `link_${state}`, status: state }, 409);
  const amt = checkoutAmount(link.amount, b.amount);
  if (!amt.ok) return json({ error: amt.error }, 400);

  const cred = await tenantMpCredential(admin, link.tenant_id, null, { storeId: link.store_id ?? null }).catch(() => null);
  if (!cred) return json({ error: "not_connected" }, 503);

  // Monto fijo: la preferencia ya armada con la misma credencial se reusa.
  if (link.amount != null && link.init_point && link.mp_env === cred.env) {
    return json({ init_point: link.init_point });
  }

  const prefRes = await fetch(`${MP_API}/checkout/preferences`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cred.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(
      linkPreferenceBody({
        linkId: link.id,
        title: link.title,
        amount: amt.amount,
        expiresAt: link.expires_at,
        notificationUrl: linkNotificationUrl(url, link.id, cred.env),
        now: new Date(),
      }),
    ),
  }).catch(() => null);
  if (!prefRes || !prefRes.ok) return json({ error: "mp_error" }, 502);
  const pref = (await prefRes.json().catch(() => ({}))) as { id?: string; init_point?: string; sandbox_init_point?: string };
  const initPoint = pickInitPoint(cred.env, pref);
  if (!initPoint) return json({ error: "mp_error" }, 502);

  // El webhook verifica con la credencial (ambiente y sucursal) del cobro.
  await admin
    .from("payment_links")
    .update(
      link.amount != null
        ? { preference_id: pref.id ?? null, init_point: initPoint, mp_env: cred.env, secret_store_id: cred.scopeStoreId }
        : { mp_env: cred.env, secret_store_id: cred.scopeStoreId },
    )
    .eq("id", link.id);

  return json({ init_point: initPoint });
});
