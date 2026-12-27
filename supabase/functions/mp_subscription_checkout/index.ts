// =============================================================================
// Edge Function: mp_subscription_checkout — crea una suscripción (preapproval)
// de Mercado Pago con la cuenta de NinjaSoft para cobrarle a un tenant su plan
// + addons activos. Guarda el preapproval_id en subscriptions y devuelve el
// init_point para enviarle al cliente. El estado lo confirma mp_billing_webhook.
//
// Quién puede invocarla:
//   • Staff interno (app_metadata.is_internal): puede pasar cualquier tenant_id
//     (path original, NO se rompe).
//   • El DUEÑO del tenant (self-service): NO pasa tenant_id; se usa SIEMPRE su
//     app_metadata.current_tenant_id y se verifica que sea owner activo en
//     tenant_users. Así el dueño paga su propia suscripción en el alta o desde
//     el panel (planes sin trial, reactivación, cambio a plan pago).
//
// Monto: plan + addons facturables, calculado por el RPC subscription_billing_total
// (fuente de verdad = subscriptions.plan + subscription_addons activos). Antes se
// cobraba SOLO el plan; ahora el preapproval refleja el total real.
//
// Diagnóstico: cada validación que devuelve 400/401/403/502 deja un console.error
// con el detalle real (incluido el error de PostgREST, que antes se tragaba
// silencioso al mirar sólo `data`) para que un fallo se vea en los logs de la
// función. El cuerpo de error sólo expone un `error` estable; los detalles
// técnicos van al log, no al cliente.
//
// ADR-156: el monto es el del PRÓXIMO débito (platform_mp_expected_amount, con
// fallback al total de hoy sin la migración) y, si el negocio está en prueba,
// el primer débito se difiere al fin de la prueba (auto_recurring.start_date):
// no se cobra nada hasta que termine. Lo enviado queda en
// subscriptions.mp_amount_synced y el preapproval como 'pending'.
// =============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { staffMfaRejection } from "../_shared/internalMfa.ts";
import { checkTenantMember } from "../_shared/tenantAuth.ts";
import { debitStartDate } from "../_shared/billing/mpAmount.ts";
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

// Error tipado de PostgREST (lo que devuelve supabase-js en `error`).
type PgError = {
  message?: string;
  details?: string;
  hint?: string;
  code?: string;
} | null;

// Loguea el detalle real (incluido el error de PostgREST) y devuelve la respuesta
// con un `error` estable para el cliente. Antes estos errores se tragaban (solo
// se miraba `data`), así que un fallo de query parecía "sin datos" → 400 opaco.
const fail = (error: string, status: number, detail?: unknown) => {
  console.error(`[mp_subscription_checkout] ${error}`, detail ?? "");
  return json({ error }, status);
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

  const userClient = createClient(url, anonKey, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    auth: { persistSession: false },
  });
  const {
    data: { user },
    error: authError,
  } = await userClient.auth.getUser();
  if (authError || !user) return fail("unauthorized", 401, authError?.message);

  const meta = (user.app_metadata ?? {}) as {
    is_internal?: boolean;
    internal_level?: string;
    current_tenant_id?: string;
  };
  // MFA del staff (SEC-23): con el flag prendido, el staff aal1 se trata como
  // un usuario común (camino del dueño), igual que is_internal() en la base.
  const isInternal =
    meta.is_internal === true &&
    (await staffMfaRejection(userClient, req.headers.get("Authorization"))) === null;

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return fail("invalid_json", 400);
  }
  const backUrl = String(b.back_url ?? "").trim();

  // Resolución del tenant según el invocador:
  //   • staff: usa el tenant_id del body (path original: cobra a cualquier
  //     tenant desde el panel interno). Si NO manda tenant_id (p. ej. un
  //     operador interno que ADEMÁS es dueño y paga SU propia suscripción desde
  //     la card de Suscripción, que nunca envía tenant_id), cae a su propio
  //     current_tenant_id. Antes esto devolvía missing_tenant y rompía el pago.
  //   • dueño (is_internal=false): SIEMPRE su current_tenant_id (ignora el body
  //     para no permitir crear preapprovals de otros tenants).
  const ownTenant = String(meta.current_tenant_id ?? "").trim();
  const bodyTenant = String(b.tenant_id ?? "").trim();
  const tenantId = isInternal ? bodyTenant || ownTenant : ownTenant;
  if (!tenantId) {
    return fail("missing_tenant", 400, {
      isInternal,
      hasBodyTenant: Boolean(b.tenant_id),
      hasCurrentTenant: Boolean(meta.current_tenant_id),
    });
  }

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  // BUG 2 (escalada multi-tenant): el path interno puede crear un preapproval que
  // COBRA a CUALQUIER tenant. Sólo niveles con privilegio real (admin/super_admin)
  // pueden apuntar a OTRO tenant; 'support' NO. Espejamos el guard de
  // internal_set_subscription_status: coalesce(level,'admin')==='support' →
  // forbidden (interno legacy sin nivel = admin). El dueño que paga SU propio
  // tenant (bodyTenant vacío → ownTenant) no toca esta barrera.
  const internalLevel = (meta.internal_level ?? "").trim();
  const internalPrivileged =
    internalLevel === "" ||
    internalLevel === "admin" ||
    internalLevel === "super_admin" ||
    internalLevel === "superadmin";
  const targetsOtherTenant = bodyTenant !== "" && bodyTenant !== ownTenant;
  if (isInternal && targetsOtherTenant && !internalPrivileged) {
    await admin.from("audit_logs").insert({
      tenant_id: tenantId,
      actor_user_id: user.id,
      entity_type: "subscriptions",
      entity_id: null,
      action: "subscription_checkout_forbidden",
      after_data: { internal_level: internalLevel || null, reason: "insufficient_level" },
    });
    return fail("forbidden", 403, { internal_level: internalLevel || null });
  }

  // Autorización del path dueño: owner activo (no suspendido) del tenant de su
  // sesión (SEC-27b: checkTenantMember; un error de lectura ahora es 403,
  // falla cerrado).
  if (!isInternal) {
    const owner = await checkTenantMember(admin, user, tenantId, {
      respond: (body, status) => fail(String(body.error), status, { path: "owner" }),
      roles: ["owner"],
    });
    if (owner instanceof Response) return owner;
  }

  // F20-8 (ADR-120): un negocio en cuenta corriente, manual o exento no genera
  // un débito automático salvo que el staff haya pedido el pase a Mercado Pago
  // (pending_mode). Así nunca hay dos medios cobrando a la vez. Sin la
  // migración (columna inexistente) la consulta falla y se sigue como antes.
  const { data: terms, error: termsErr } = await admin
    .from("tenant_billing_terms")
    .select("billing_mode, pending_mode")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (!termsErr && terms) {
    const mode = (terms as { billing_mode?: string | null }).billing_mode ?? null;
    const pending = (terms as { pending_mode?: string | null }).pending_mode ?? null;
    if (mode && mode !== "mp_subscription" && pending !== "mp_subscription") {
      return fail("billing_mode_not_mp", 409, { mode });
    }
  }

  // Access Token de la cuenta de NinjaSoft.
  const { data: plat, error: platErr } = await admin
    .from("platform_secrets")
    .select("secrets")
    .eq("key", "mercadopago")
    .maybeSingle();
  if (platErr) return fail("platform_lookup_failed", 400, platErr as PgError);
  const accessToken = ((await openRowSecrets(plat)) as { access_token?: string } | null)
    ?.access_token;
  if (!accessToken) return fail("platform_not_configured", 400);

  // Suscripción del tenant + plan (para reason/frecuencia) + preapproval previo
  // (BUG 6: hay que cancelarlo antes de crear uno nuevo, si no MP sigue cobrando
  // por el viejo → doble cobro).
  const { data: sub, error: subErr } = await admin
    .from("subscriptions")
    .select("id, status, billing_cycle, mp_preapproval_id, plans(name), tenants(trial_ends_at)")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (subErr) return fail("subscription_lookup_failed", 400, subErr as PgError);
  if (!sub) return fail("no_subscription", 400, { tenantId });
  // `plans` puede venir como objeto (to-one) o array según el cache de PostgREST;
  // se normaliza para leer el nombre sin romper.
  const planRel = sub.plans as { name?: string } | { name?: string }[] | null;
  const plan = (Array.isArray(planRel) ? planRel[0] : planRel) ?? {};
  const yearly = sub.billing_cycle === "yearly";

  // Monto canónico del próximo débito (plan + addons facturables − descuentos
  // + ajustes abiertos). Sin la migración de ADR-156, el total de hoy.
  let amount = NaN;
  const { data: expected, error: expErr } = await admin.rpc("platform_mp_expected_amount", { p_tenant: tenantId });
  if (!expErr && expected) {
    amount = Number((expected as { amount?: number }).amount);
  }
  let billing: unknown = expected;
  if (expErr || !Number.isFinite(amount)) {
    const { data: b2, error: billErr } = await admin.rpc(
      "subscription_billing_total",
      { p_tenant: tenantId },
    );
    if (billErr) return fail("billing_total_failed", 400, billErr as PgError);
    billing = b2;
    amount = Number((b2 as { total?: number } | null)?.total);
  }
  amount = Math.round(amount * 100) / 100;
  // Prueba vigente: el primer débito sale al terminarla (no se cobra antes).
  const tenRel = (sub as { tenants?: { trial_ends_at?: string | null } | { trial_ends_at?: string | null }[] | null }).tenants;
  const trialEndsAt = (Array.isArray(tenRel) ? tenRel[0] : tenRel)?.trial_ends_at ?? null;
  const startDate = debitStartDate({ status: (sub as { status?: string }).status, trialEndsAt });
  if (!Number.isFinite(amount) || amount <= 0) {
    return fail("invalid_plan_price", 400, { billing });
  }

  // Email del pagador (owner). Primero el embed tenant_users → users(email);
  // si por algún motivo no hay fila/clave (p. ej. una cuenta recién creada por
  // OAuth cuyo espejo public.users todavía no sincronizó el email), se cae al
  // email real del invocador vía Auth Admin, que SIEMPRE existe. Así un dueño
  // legítimo nunca queda bloqueado por un desfase de datos.
  let payerEmail = "";
  const { data: ownerRow, error: ownerErr } = await admin
    .from("tenant_users")
    .select("users(email)")
    .eq("tenant_id", tenantId)
    .eq("role", "owner")
    .eq("status", "active")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (ownerErr) {
    // No es fatal: hay fallback. Se loguea para visibilidad.
    console.error(
      "[mp_subscription_checkout] owner_email_embed_failed",
      ownerErr as PgError,
    );
  } else {
    const usersRel = ownerRow?.users as
      | { email?: string }
      | { email?: string }[]
      | null;
    const ownerUser = Array.isArray(usersRel) ? usersRel[0] : usersRel;
    payerEmail = (ownerUser?.email ?? "").trim();
  }
  // ¿El invocador está pagando SU PROPIO tenant? (dueño self-service, o un
  // operador interno que también es dueño y paga su suscripción). En ese caso su
  // email de auth.users es un payer_email válido y se usa como fallback. Para el
  // staff que cobra a OTRO tenant NO se sustituye por el email del operador: se
  // exige el email del owner real de ese tenant.
  const isSelfPay =
    String(meta.current_tenant_id ?? "").trim() === tenantId;
  // Fallback 1: el email del propio invocador desde el JWT/Auth.
  if (!payerEmail && isSelfPay) {
    payerEmail = (user.email ?? "").trim();
  }
  // Fallback 2: Auth Admin por id (cubre cualquier desfase del espejo
  // public.users; el invocador siempre tiene email en auth.users).
  if (!payerEmail && isSelfPay) {
    const { data: au } = await admin.auth.admin.getUserById(user.id);
    payerEmail = (au?.user?.email ?? "").trim();
  }
  if (!payerEmail) return fail("no_owner_email", 400, { tenantId, isInternal });

  // BUG 6 (re-checkout huérfana = riesgo de doble cobro): si ya existe un
  // preapproval, NO lo dejamos vivo al crear otro. Lo consultamos; si sigue
  // 'authorized' o 'paused' (puede seguir cobrando), lo CANCELAMOS (PUT
  // status=cancelled) antes de crear el nuevo. Si está cancelled/expired o el GET
  // falla (preapproval viejo/inexistente), no hay nada que cancelar y seguimos.
  // No abortamos el checkout por un fallo al cancelar el viejo (best-effort), pero
  // lo auditamos para visibilidad.
  const prevPreId = String(sub.mp_preapproval_id ?? "").trim();
  if (prevPreId) {
    try {
      const gp = await fetch(
        `https://api.mercadopago.com/preapproval/${prevPreId}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (gp.ok) {
        const prev = (await gp.json()) as { status?: string };
        if (prev.status === "authorized" || prev.status === "paused") {
          const cp = await fetch(
            `https://api.mercadopago.com/preapproval/${prevPreId}`,
            {
              method: "PUT",
              headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ status: "cancelled" }),
            },
          );
          await admin.from("audit_logs").insert({
            tenant_id: tenantId,
            actor_user_id: user.id,
            entity_type: "subscriptions",
            entity_id: sub.id,
            action: cp.ok
              ? "subscription_prev_preapproval_cancelled"
              : "subscription_prev_preapproval_cancel_failed",
            after_data: {
              preapproval_id: prevPreId,
              prev_status: prev.status,
              ok: cp.ok,
              detail: cp.ok ? null : (await cp.text()).slice(0, 300),
            },
          });
        }
      }
    } catch (e) {
      console.error(
        "[mp_subscription_checkout] prev_preapproval_cancel_error",
        String(e).slice(0, 200),
      );
    }
  }

  // Aviso por el dominio propio (hooks.soft.ninja reescribe a la Edge
  // mp_billing_webhook); configurable para entornos sin ese host.
  const hooksBase = (Deno.env.get("PUBLIC_HOOKS_BASE") ?? "https://hooks.soft.ninja").replace(/\/$/, "");
  const notificationUrl = `${hooksBase}/mercadopago-billing`;

  const res = await fetch("https://api.mercadopago.com/preapproval", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      reason: `NinjaSoft POS • Plan ${plan.name ?? ""}`.trim(),
      external_reference: sub.id,
      payer_email: payerEmail,
      auto_recurring: {
        frequency: yearly ? 12 : 1,
        frequency_type: "months",
        transaction_amount: amount,
        currency_id: "ARS",
        ...(startDate ? { start_date: startDate } : {}),
      },
      back_url: backUrl || undefined,
      notification_url: notificationUrl,
      status: "pending",
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    console.error("[mp_subscription_checkout] mp_error", detail.slice(0, 400));
    return json({ error: "mp_error", detail: detail.slice(0, 400) }, 502);
  }
  const pre = (await res.json()) as {
    id?: string;
    init_point?: string;
    sandbox_init_point?: string;
  };
  if (!pre.id) return json({ error: "no_preapproval" }, 502);
  const initPoint = pre.init_point || pre.sandbox_init_point || "";

  {
    const { error: upErr } = await admin
      .from("subscriptions")
      .update({
        mp_preapproval_id: pre.id,
        mp_preapproval_status: "pending",
        mp_amount_synced: amount,
        mp_amount_synced_at: new Date().toISOString(),
      })
      .eq("id", sub.id);
    // Sin la migración de ADR-156 las columnas nuevas no existen: se guarda
    // sólo el preapproval, como antes.
    if (upErr) {
      await admin.from("subscriptions").update({ mp_preapproval_id: pre.id }).eq("id", sub.id);
    }
  }

  await admin.from("audit_logs").insert({
    tenant_id: tenantId,
    actor_user_id: user.id,
    entity_type: "subscriptions",
    entity_id: sub.id,
    action: "subscription_checkout_created",
    after_data: {
      preapproval_id: pre.id,
      amount,
      start_date: startDate,
      via: isInternal ? "staff" : "owner",
    },
  });

  return json({ init_point: initPoint, preapproval_id: pre.id, amount, start_date: startDate });
});
