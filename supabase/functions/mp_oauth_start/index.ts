// =============================================================================
// Edge Function: mp_oauth_start — inicia el OAuth de Mercado Pago para un tenant.
// Valida owner/manager, crea un state anti-CSRF y devuelve la URL de
// autorización de MP. El client_id/redirect_uri salen de platform_secrets
// (cuenta de app de NinjaSoft), no de env, para poder editarlos desde internal.
// =============================================================================
import { requireTenantMember } from "../_shared/tenantAuth.ts";
import { isScopeUuid, oauthStateFor, scopeErrorStatus } from "../_shared/paymentSecrets.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-ninja-scope",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), {
    status: s,
    headers: { ...cors, "Content-Type": "application/json" },
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  // SEC-27b: owner/manager activo (no suspendido) del tenant de la sesión
  // (401 unauthorized / 400 no_tenant / 403 forbidden, como antes).
  const member = await requireTenantMember(req, { respond: json, roles: ["owner", "manager"] });
  if (member instanceof Response) return member;
  const { user, tenantId, admin } = member;

  // ADR-057: cuenta de Mercado Pago propia de una sucursal (opcional).
  const body = (await req.json().catch(() => null)) as { store_id?: unknown } | null;
  const storeId = isScopeUuid(body?.store_id) ? (body!.store_id as string) : null;
  if (body?.store_id != null && !storeId) return json({ error: "invalid_store" }, 400);
  if (storeId) {
    const { data: err, error: rpcErr } = await admin.rpc("payment_secret_scope_check", {
      p_tenant: tenantId,
      p_user: user.id,
      p_store: storeId,
    });
    if (rpcErr) return json({ error: "scope_check_failed" }, 500);
    if (err) return json({ error: err }, scopeErrorStatus(String(err)));
  }

  // Credenciales de la app de MP de NinjaSoft (plataforma).
  const { data: plat } = await admin
    .from("platform_secrets")
    .select("secrets")
    .eq("key", "mercadopago")
    .maybeSingle();
  const ps = (plat?.secrets ?? {}) as {
    client_id?: string;
    redirect_uri?: string;
  };
  if (!ps.client_id || !ps.redirect_uri) {
    return json({ error: "platform_not_configured" }, 400);
  }

  // state anti-CSRF.
  const state = oauthStateFor(crypto.randomUUID(), storeId);
  const ins = await admin
    .from("mp_oauth_states")
    .insert({ state, tenant_id: tenantId, user_id: user.id });
  if (ins.error) return json({ error: "state_failed" }, 500);

  const authUrl =
    "https://auth.mercadopago.com.ar/authorization" +
    `?client_id=${encodeURIComponent(ps.client_id)}` +
    "&response_type=code&platform_id=mp" +
    `&state=${encodeURIComponent(state)}` +
    `&redirect_uri=${encodeURIComponent(ps.redirect_uri)}`;

  return json({ url: authUrl });
});
