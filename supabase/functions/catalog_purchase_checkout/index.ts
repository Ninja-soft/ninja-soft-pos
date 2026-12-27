// =============================================================================
// Edge Function: catalog_purchase_checkout — crea una preferencia de Checkout
// Pro (pago ÚNICO) de Mercado Pago con la cuenta de NinjaSoft para que un tenant
// COMPRE un catálogo de Tiendita. A diferencia de la suscripción (preapproval
// recurrente), esto es un cobro único por el price_ars del catálogo.
//
// Quién puede invocarla: sólo el DUEÑO del tenant (self-service), con SIEMPRE
// su current_tenant_id y owner activo (requireTenantMember, SEC-27). Paga la
// compra desde la sección Tiendita.
// SEC-27b: el tenant ya no se toma del body. Antes el staff interno podía pasar
// tenant_id (nadie lo usaba: el front nunca lo manda); ahora un tenant_id en el
// body distinto del de la sesión → 403 forbidden. Sin bypass de staff: el staff
// que no es owner del negocio de su sesión recibe 403, como en el resto de las
// Edges con requireTenantMember.
//
// El cobro lo recibe NinjaSoft (platform_secrets.mercadopago.access_token). Se
// registra un catalog_payment_intents (pending) cuyo id viaja como
// external_reference y en el notification_url, para que el webhook acredite el
// pago de forma idempotente.
//
// verify_jwt = true (se setea al desplegar).
// =============================================================================
import { authenticateTenantUser, requireTenantMember } from "../_shared/tenantAuth.ts";
import { bodyTenantMismatch } from "../_shared/tenantMember.ts";
import { withHookToken } from "../_shared/hookToken.ts"; // SEC-30
import { openRowSecrets } from "../_shared/secretBox.ts";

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

type PgError = {
  message?: string;
  details?: string;
  hint?: string;
  code?: string;
} | null;

// Loguea el detalle real (incl. error de PostgREST) y devuelve un `error` estable.
const fail = (error: string, status: number, detail?: unknown) => {
  console.error(`[catalog_purchase_checkout] ${error}`, detail ?? "");
  return json({ error }, status);
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  // SEC-27: getUser + claim current_tenant_id. Sin claim conserva el código
  // de antes (missing_tenant).
  const respond = (body: Record<string, unknown>, status: number, failure: string) =>
    fail(failure === "no_tenant" ? "missing_tenant" : String(body.error), status);
  const session = await authenticateTenantUser(req, { respond });
  if (session instanceof Response) return session;

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return fail("invalid_json", 400);
  }
  const catalogId = String(b.catalog_id ?? "").trim();
  if (!catalogId) return fail("missing_catalog", 400);
  const backUrl = String(b.back_url ?? "").trim();

  // SEC-27b: el tenant sale SIEMPRE de la sesión; un tenant_id distinto en el
  // body no se usa: se rechaza.
  if (bodyTenantMismatch(b, session.tenantId)) return fail("forbidden", 403, { body_tenant: true });

  // Autorización: owner activo (no suspendido) del tenant de la sesión.
  const member = await requireTenantMember(session, { respond, roles: ["owner"] });
  if (member instanceof Response) return member;
  const { tenantId, admin, user } = member;
  const url = Deno.env.get("SUPABASE_URL")!;

  // Catálogo: tiene que existir, estar activo y tener precio > 0 (los gratis se
  // bonifican desde internal, no se compran).
  const { data: cat, error: catErr } = await admin
    .from("catalogs")
    .select("id, name, price_ars, is_active")
    .eq("id", catalogId)
    .maybeSingle();
  if (catErr) return fail("catalog_lookup_failed", 400, catErr as PgError);
  if (!cat || cat.is_active !== true) return fail("catalog_unavailable", 400);
  const amount = Number(cat.price_ars);
  if (!Number.isFinite(amount) || amount <= 0) {
    return fail("invalid_catalog_price", 400, { amount });
  }

  // ¿Ya lo tiene? (compra previa o grant) → no recrear cobro.
  const { data: owned } = await admin
    .from("tenant_catalog_purchases")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("catalog_id", catalogId)
    .maybeSingle();
  if (owned) return json({ error: "already_owned" }, 409);

  // BUG 12 (anti doble cobro): si ya hay un intent PENDING reciente para este
  // (tenant, catalog) con un checkout válido, lo REUTILIZAMOS en vez de crear
  // otro. Así, refrescar/reintentar la compra no genera N preferencias pagables
  // en paralelo (MP cobraría cada una y sólo una da acceso → plata sin
  // contrapartida). Ventana corta: las preferencias de MP caducan, así que un
  // pending viejo no se reaprovecha. El índice parcial único
  // catalog_payment_intents_one_pending_idx es la red de seguridad ante carreras.
  const reuseSince = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data: pendingIntent } = await admin
    .from("catalog_payment_intents")
    .select("id, init_point")
    .eq("tenant_id", tenantId)
    .eq("catalog_id", catalogId)
    .eq("status", "pending")
    .gte("created_at", reuseSince)
    .not("init_point", "is", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (pendingIntent?.init_point) {
    return json({ intent_id: pendingIntent.id, init_point: pendingIntent.init_point, reused: true });
  }

  // Access Token de la cuenta de NinjaSoft (cobra la plataforma).
  const { data: plat, error: platErr } = await admin
    .from("platform_secrets")
    .select("secrets")
    .eq("key", "mercadopago")
    .maybeSingle();
  if (platErr) return fail("platform_lookup_failed", 400, platErr as PgError);
  const accessToken = ((await openRowSecrets(plat)) as { access_token?: string } | null)
    ?.access_token;
  // Honestidad: sin el access_token de MP de NinjaSoft no se puede cobrar.
  if (!accessToken) return fail("platform_not_configured", 400);

  // Intent (pending) → external_reference + notification_url.
  const { data: intent, error: intErr } = await admin
    .from("catalog_payment_intents")
    .insert({ tenant_id: tenantId, catalog_id: catalogId, amount })
    .select("id")
    .single();
  if (intErr || !intent) {
    // BUG 12: carrera contra el índice parcial único (un solo pending por
    // (tenant, catalog)). Si otro request creó el intent entre nuestro SELECT de
    // reutilización y este INSERT, devolvemos ese pending en vez de fallar.
    if ((intErr as PgError)?.code === "23505") {
      const { data: existing } = await admin
        .from("catalog_payment_intents")
        .select("id, init_point")
        .eq("tenant_id", tenantId)
        .eq("catalog_id", catalogId)
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (existing?.init_point) {
        return json({ intent_id: existing.id, init_point: existing.init_point, reused: true });
      }
    }
    return fail("intent_failed", 500, intErr as PgError);
  }

  // SEC-30 (ADR-202): `&t=` = HMAC del intent; MP agrega sus parámetros al final.
  const notificationUrl = await withHookToken(
    `${url}/functions/v1/catalog_purchase_webhook?intent=${intent.id}`,
    intent.id,
  );

  const prefRes = await fetch("https://api.mercadopago.com/checkout/preferences", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      items: [
        {
          title: `Catálogo ${cat.name}`.slice(0, 120),
          quantity: 1,
          unit_price: Math.round(amount * 100) / 100,
          currency_id: "ARS",
        },
      ],
      external_reference: intent.id,
      notification_url: notificationUrl,
      back_urls: backUrl ? { success: backUrl, pending: backUrl, failure: backUrl } : undefined,
      auto_return: backUrl ? "approved" : undefined,
      binary_mode: true,
      metadata: { kind: "catalog_purchase", catalog_id: catalogId, tenant_id: tenantId },
    }),
  });

  if (!prefRes.ok) {
    const detail = await prefRes.text();
    console.error("[catalog_purchase_checkout] mp_error", detail.slice(0, 400));
    await admin
      .from("catalog_payment_intents")
      .update({ status: "rejected" })
      .eq("id", intent.id);
    return json({ error: "mp_error", detail: detail.slice(0, 300) }, 502);
  }
  const pref = (await prefRes.json()) as {
    id: string;
    init_point?: string;
    sandbox_init_point?: string;
  };
  const initPoint = pref.init_point || pref.sandbox_init_point || "";

  await admin
    .from("catalog_payment_intents")
    .update({ mp_preference_id: pref.id, init_point: initPoint })
    .eq("id", intent.id);

  await admin.from("audit_logs").insert({
    tenant_id: tenantId,
    actor_user_id: user.id,
    entity_type: "catalog_payment_intents",
    entity_id: intent.id,
    action: "catalog_checkout_created",
    after_data: {
      catalog_id: catalogId,
      preference_id: pref.id,
      amount,
      via: "owner",
    },
  });

  return json({ intent_id: intent.id, init_point: initPoint });
});
