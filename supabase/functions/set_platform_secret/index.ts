// =============================================================================
// Edge Function: set_platform_secret — guarda/lee credenciales GLOBALES de
// NinjaSoft (ej. la app de Mercado Pago: client_id/secret para OAuth + el
// access_token propio para cobrar suscripciones). SOLO staff internal.
// platform_secrets tiene RLS deny a todos → service_role solo acá.
// Devuelve un estado enmascarado (qué llaves hay), nunca los valores.
//
// F20-0b (H126): Mercado Pago suma `webhook_secret` (clave de firma del
// webhook, secreta) y `environment` (production | test). Se valida el formato
// de cada credencial antes de guardar (_shared/mpCredentials.ts): un Client ID
// que no es numérico se rechaza. `hints` devuelve los últimos 4 caracteres de
// los secretos (nunca el valor). action "test" prueba el Access Token contra
// GET /users/me y devuelve la cuenta (nickname, id, país, si es de prueba).
//
// ADR-126: key `ml_app` (app de Mercado Libre: client_id, client_secret,
// redirect_uri). El status suma la config efectiva (platform_secrets o
// secrets de Edge), qué falta, las cuentas conectadas y las últimas
// notificaciones; "test" valida App ID + secreto contra /oauth/token sin tocar
// cuentas de clientes; "clear" borra la config guardada (vuelven a regir los
// secrets de Edge). Todo auditado en audit_logs, nunca con valores.
// =============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import {
  credentialEnvironment,
  secretHint,
  validateMpCredential,
  type MpCredentialField,
} from "../_shared/mpCredentials.ts";
import { staffMfaRejection } from "../_shared/internalMfa.ts";
import { validateMlAppField, type MlAppField, type MlPlatformSecrets } from "../_shared/mercadolibre/config.ts";
import { mlAppStats, mlAppStatusExtras, testMlApp } from "./mlApp.ts";
import { openRowSecrets, sealSecrets } from "../_shared/secretBox.ts";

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

// Llaves permitidas por proveedor de plataforma.
const ALLOWED_KEYS: Record<string, Set<string>> = {
  mercadopago: new Set([
    "client_id",
    "client_secret",
    "access_token",
    "public_key",
    "redirect_uri",
    "webhook_secret",
    "environment",
  ]),
  // Config del Asistente IA (Fase F): proveedor/modelo/api_key (secreta) +
  // beta_owner_email (pública). La api_key nunca se devuelve en claro.
  // Campos públicos del addon (avatar, texto comercial, precio y trial) para
  // el explicador de la burbuja: NO son secretos, se devuelven en claro.
  ai_config: new Set([
    "provider",
    "model",
    "api_key", // legacy (fallback de Gemini)
    "gemini_api_key",
    "claude_api_key",
    "beta_owner_email",
    "image_url", // legacy (avatar único; fallback de Gemini)
    // Avatar del asistente POR proveedor (el del activo es el ícono del cliente
    // con el addon). NO son secretos: se devuelven en claro en el status.
    "gemini_image_url",
    "claude_image_url",
    "commercial_text",
    "addon_price_ars",
    "addon_trial_days",
    // Estado activo/inactivo del addon IA ("true"/"false"). NO es secreto: se
    // devuelve en claro en el status para que la card pueda prefijar el toggle.
    "active",
    // Tope mensual de tokens por negocio (número como string). NO es secreto:
    // se devuelve en claro para prefijar el campo de la card. La Edge Function
    // ai_assistant lo lee con fallback al default (500k).
    "monthly_quota",
    // Imágenes con IA por día por negocio (número como string, público). Lo
    // lee ai_image_daily_limit() en la base (default 20).
    "image_daily_limit",
  ]),
  // App de Mercado Libre (ADR-126). client_secret nunca vuelve en claro.
  ml_app: new Set(["client_id", "client_secret", "redirect_uri"]),
};
// Llaves que nunca se devuelven en claro (solo se reporta si están seteadas).
const SECRET_KEYS = new Set([
  "client_secret",
  "webhook_secret",
  "access_token",
  "api_key",
  "gemini_api_key",
  "claude_api_key",
]);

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
    error,
  } = await userClient.auth.getUser();
  if (error || !user) return json({ error: "unauthorized" }, 401);

  const isInternal = Boolean(
    (user.app_metadata as { is_internal?: boolean } | null)?.is_internal,
  );
  if (!isInternal) return json({ error: "forbidden" }, 403);
  // MFA del staff (SEC-23): con el flag prendido, aal1 no pasa.
  const mfa = await staffMfaRejection(userClient, req.headers.get("Authorization"));
  if (mfa) return json({ error: mfa }, 403);

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const key = String(b.key ?? "").trim();
  const allowed = ALLOWED_KEYS[key];
  if (!allowed) return json({ error: "invalid_key" }, 400);

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  // Estado enmascarado: qué llaves están configuradas (sin valores secretos).
  const maskedStatus = async () => {
    const { data } = await admin
      .from("platform_secrets")
      .select("secrets, updated_at")
      .eq("key", key)
      .maybeSingle();
    // SEC-35: se abre antes de armar las pistas (secretHint) y el ambiente.
    const secrets = ((await openRowSecrets(data)) ?? {}) as Record<string, unknown>;
    const status: Record<string, unknown> = { updated_at: data?.updated_at ?? null };
    const hints: Record<string, string | null> = {};
    for (const k of allowed) {
      const v = secrets[k];
      status[k] = SECRET_KEYS.has(k)
        ? Boolean(v) // solo si está seteada
        : (v ?? null); // públicas (client_id, public_key, redirect_uri) en claro
      if (SECRET_KEYS.has(k)) hints[k] = typeof v === "string" ? secretHint(v) : null;
    }
    if (key === "ml_app") {
      status.hints = hints;
      Object.assign(status, mlAppStatusExtras(secrets as MlPlatformSecrets, Deno.env.toObject()));
    }
    if (key === "mercadopago") {
      status.hints = hints;
      // Ambiente que sugiere el prefijo del token (sin exponerlo).
      status.token_environment =
        typeof secrets.access_token === "string" ? credentialEnvironment(secrets.access_token) : null;
    }
    return status;
  };

  // GET de estado.
  if (b.action === "status") {
    const status = await maskedStatus();
    if (key === "ml_app") status.stats = await mlAppStats(admin).catch(() => null);
    return json({ ok: true, status });
  }

  // App de Mercado Libre: probar la config efectiva (la guardada o la de Edge).
  if (key === "ml_app" && b.action === "test") {
    const { data } = await admin.from("platform_secrets").select("secrets").eq("key", key).maybeSingle();
    const result = await testMlApp((await openRowSecrets(data)) as MlPlatformSecrets, Deno.env.toObject());
    await admin.from("audit_logs").insert({
      tenant_id: null,
      actor_user_id: user.id,
      entity_type: "platform_secrets",
      entity_id: null,
      action: "platform_secret_tested",
      after_data: { key, ok: result.ok === true, error: result.error ?? null, origin: result.origin ?? null },
    });
    return json(result);
  }

  // App de Mercado Libre: borrar lo guardado (vuelven a regir los secrets de Edge).
  if (key === "ml_app" && b.action === "clear") {
    const del = await admin.from("platform_secrets").delete().eq("key", key);
    if (del.error) return json({ error: "save_failed" }, 500);
    await admin.from("audit_logs").insert({
      tenant_id: null,
      actor_user_id: user.id,
      entity_type: "platform_secrets",
      entity_id: null,
      action: "platform_secret_cleared",
      after_data: { key },
    });
    return json({ ok: true, status: await maskedStatus() });
  }

  // Probar conexión: GET /users/me con el Access Token guardado.
  if (b.action === "test") {
    if (key !== "mercadopago") return json({ error: "invalid_action" }, 400);
    const { data } = await admin
      .from("platform_secrets")
      .select("secrets")
      .eq("key", key)
      .maybeSingle();
    const token = ((await openRowSecrets(data)) as { access_token?: string } | null)?.access_token;
    if (!token) return json({ ok: false, error: "no_access_token" });
    let result: Record<string, unknown>;
    try {
      const r = await fetch("https://api.mercadopago.com/users/me", {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) {
        result = { ok: false, error: r.status === 401 || r.status === 403 ? "invalid_token" : `mp_http_${r.status}` };
      } else {
        const me = (await r.json()) as {
          id?: number;
          nickname?: string;
          site_id?: string;
          country_id?: string;
          tags?: string[];
        };
        result = {
          ok: true,
          account: {
            id: me.id ?? null,
            nickname: me.nickname ?? null,
            site_id: me.site_id ?? null,
            country_id: me.country_id ?? null,
            is_test: Array.isArray(me.tags) && me.tags.includes("test_user"),
          },
          token_environment: credentialEnvironment(token),
        };
      }
    } catch {
      result = { ok: false, error: "mp_unreachable" };
    }
    await admin.from("audit_logs").insert({
      tenant_id: null,
      actor_user_id: user.id,
      entity_type: "platform_secrets",
      entity_id: null,
      action: "platform_secret_tested",
      after_data: { key, ok: result.ok === true, error: result.error ?? null },
    });
    return json(result);
  }

  // Merge parcial: solo pisa las llaves enviadas con valor no vacío.
  const incoming = (b.secrets ?? {}) as Record<string, unknown>;
  const patch: Record<string, string> = {};
  for (const k of allowed) {
    const v = incoming[k];
    if (typeof v === "string" && v.trim()) patch[k] = v.trim();
  }
  if (Object.keys(patch).length === 0) return json({ error: "empty_secrets" }, 400);

  // Formato de las credenciales de Mercado Pago (barrera real; la UI avisa).
  if (key === "mercadopago") {
    const invalid: Record<string, string> = {};
    for (const [k, v] of Object.entries(patch)) {
      const msg = validateMpCredential(k as MpCredentialField, v);
      if (msg) invalid[k] = msg;
    }
    if (Object.keys(invalid).length > 0) {
      return json({ error: "invalid_format", fields: invalid }, 400);
    }
  }
  if (key === "ml_app") {
    const invalid: Record<string, string> = {};
    for (const [k, v] of Object.entries(patch)) {
      const msg = validateMlAppField(k as MlAppField, v);
      if (msg) invalid[k] = msg;
    }
    if (Object.keys(invalid).length > 0) {
      return json({ error: "invalid_format", fields: invalid }, 400);
    }
  }

  // Asistente IA: la clave se prueba contra el proveedor ANTES de guardarla.
  // (15/10: se guardó una clave inválida y dejaron de andar las imágenes.)
  if (key === "ai_config") {
    const invalid: Record<string, string> = {};
    for (const k of ["gemini_api_key", "api_key", "claude_api_key"] as const) {
      const v = patch[k];
      if (!v) continue;
      if (v.length < 20) {
        invalid[k] = "La clave es demasiado corta: copiala completa desde el proveedor.";
        continue;
      }
      try {
        const res =
          k === "claude_api_key"
            ? await fetch("https://api.anthropic.com/v1/models?limit=1", {
                headers: { "x-api-key": v, "anthropic-version": "2023-06-01" },
              })
            : await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
                headers: { "x-goog-api-key": v },
              });
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          invalid[k] = "El proveedor rechazó la clave. Revisala y volvé a pegarla.";
        }
      } catch {
        // Sin red hacia el proveedor: no se bloquea el guardado.
      }
    }
    if (Object.keys(invalid).length > 0) {
      return json({ error: "invalid_format", fields: invalid }, 400);
    }
  }

  const { data: cur } = await admin
    .from("platform_secrets")
    .select("secrets")
    .eq("key", key)
    .maybeSingle();
  const merged = { ...((await openRowSecrets(cur)) ?? {}), ...patch };
  // SEC-35 (ADR-206): con SECRETS_ENC_KEY se sellan las claves sensibles
  // (client_secret, access_token, webhook_secret, *api_key); sin la clave, en
  // claro como siempre. Lo que lee la base de ai_config (avatar, precio,
  // trial, tope de imágenes, beta_owner_email) no es sensible y queda en claro.
  const stored = await sealSecrets(merged);

  const up = await admin
    .from("platform_secrets")
    .upsert({ key, secrets: stored }, { onConflict: "key" });
  if (up.error) return json({ error: "save_failed", detail: up.error.message }, 500);

  await admin.from("audit_logs").insert({
    tenant_id: null,
    actor_user_id: user.id,
    entity_type: "platform_secrets",
    entity_id: null,
    action: "platform_secret_set",
    after_data: { key, keys: Object.keys(patch) },
  });

  return json({ ok: true, status: await maskedStatus() });
});
