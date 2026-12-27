// =============================================================================
// Edge Function: mp_token_broker (ADR-166) — servidor a servidor, verify_jwt =
// false (se autentica con su propia clave, no con un JWT de Supabase).
//
// Devuelve el access token VIGENTE de Mercado Pago del negocio dueño de la
// clave, para que otro sistema del mismo negocio cobre o consulte con la misma
// cuenta sin tener nunca el refresh token: NinjaPos sigue siendo el único que
// renueva (si está por vencer, lo renueva antes de responder, igual que el
// POS), así que el otro sistema nunca rompe la conexión de acá.
//
//   GET|POST /functions/v1/mp_token_broker
//   Header:  x-api-key: nsmp_<clave>
//   200 → { access_token, public_key, mp_user_id, expires_at, env: "prod" }
//   401 invalid_key · 403 ip_not_allowed · 404 not_connected · 429 rate_limited
//
// * Una clave = un negocio (mp_token_broker_keys.tenant_id). Sólo se guarda el
//   SHA-256; revocable (revoked_at); allowed_ips opcional.
// * Siempre la credencial de producción a nivel negocio (no la de sucursal ni
//   la de prueba).
// * Cada entrega escribe audit_logs (mp_token_broker_read) con la IP.
// * SEC-32 (ADR-200): 30/min por IP en memoria (429). Una clave válida usada
//   desde una IP fuera de allowed_ips suma failed_attempts; a los 10 fallos la
//   clave queda bloqueada 15 min (locked_until) y responde 401 invalid_key,
//   igual que una clave inexistente. Un éxito reinicia el contador. Una clave
//   que no existe no tiene fila: ahí sólo frena el límite por IP.
// =============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { tenantMpCredential } from "../_shared/mpAuth.ts";
import { loadProviderSecret } from "../_shared/paymentSecrets.ts";
import { clientIp as limiterIp, createIpLimiter, IP_LIMIT_WINDOW_MS, IP_LIMITS } from "../_shared/requestGuard.ts";
import {
  BROKER_LOCK_SECONDS,
  BROKER_MAX_FAILED_ATTEMPTS,
  decideBrokerAccess,
  successReset,
} from "../_shared/brokerLockout.ts";

const KEY_RE = /^nsmp_[A-Za-z0-9_-]{40,64}$/;

// SEC-32 (ADR-200): límite por IP (en memoria por isolate) → 429.
const limiter = createIpLimiter(IP_LIMITS.tokenBroker, IP_LIMIT_WINDOW_MS);

type KeyRow = {
  id: string;
  tenant_id: string;
  allowed_ips: string[] | null;
  locked_until?: string | null;
};

const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), {
    status: s,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
    },
  });

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function clientIp(req: Request): string | null {
  const xff = req.headers.get("x-forwarded-for");
  const first = xff?.split(",")[0]?.trim();
  return first || req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "GET" && req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!limiter.hit(limiterIp(req))) return json({ error: "rate_limited" }, 429);

  const key = (req.headers.get("x-api-key") ?? "").trim();
  if (!KEY_RE.test(key)) return json({ error: "invalid_key" }, 401);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const keyHash = await sha256Hex(key);
  const findKey = (cols: string) =>
    admin
      .from("mp_token_broker_keys")
      .select(cols)
      .eq("key_hash", keyHash)
      .is("revoked_at", null)
      .is("deleted_at", null)
      .maybeSingle();
  // Sin la migración SEC-32 aplicada (columna inexistente, 42703) cae al
  // select legado: sigue andando, sólo sin el bloqueo por fila.
  let lockoutReady = true;
  let res = await findKey("id, tenant_id, allowed_ips, locked_until");
  if (res.error?.code === "42703") {
    lockoutReady = false;
    res = await findKey("id, tenant_id, allowed_ips");
  }
  const row = res.data as KeyRow | null;
  if (!row) return json({ error: "invalid_key" }, 401);

  const ip = clientIp(req);
  const decision = decideBrokerAccess({
    lockedUntil: row.locked_until,
    allowedIps: row.allowed_ips,
    ip,
    nowMs: Date.now(),
  });
  // Bloqueada: misma respuesta que una clave inexistente y sin sumar fallos.
  if (decision === "locked") return json({ error: "invalid_key" }, 401);
  if (decision === "ip_denied") {
    if (lockoutReady) {
      const { error: failErr } = await admin.rpc("_mp_token_broker_register_failure", {
        p_key: row.id,
        p_max_failures: BROKER_MAX_FAILED_ATTEMPTS,
        p_lock_seconds: BROKER_LOCK_SECONDS,
      });
      if (failErr) console.error("[mp_token_broker] register_failure_failed", failErr.code ?? failErr.message);
    }
    await admin.from("audit_logs").insert({
      tenant_id: row.tenant_id,
      entity_type: "mp_token_broker_keys",
      entity_id: row.id,
      action: "mp_token_broker_denied_ip",
      after_data: { ip },
    });
    return json({ error: "ip_not_allowed" }, 403);
  }

  // Producción, credencial del negocio (scopeStoreId null), con refresh si
  // está por vencer: la misma función que usan los cobros del POS.
  const cred = await tenantMpCredential(admin, row.tenant_id, "prod", { scopeStoreId: null });
  if (!cred) return json({ error: "not_connected" }, 404);

  const loaded = await loadProviderSecret(admin, row.tenant_id, "mercadopago", { scopeStoreId: null });
  const sec = (loaded?.secrets ?? {}) as { public_key?: string; mp_user_id?: string | number; expires_at?: string | null };

  await Promise.all([
    admin
      .from("mp_token_broker_keys")
      .update(
        lockoutReady
          ? {
              last_used_at: new Date().toISOString(),
              failed_attempts: successReset().failedAttempts,
              locked_until: successReset().lockedUntil,
            }
          : { last_used_at: new Date().toISOString() },
      )
      .eq("id", row.id),
    admin.from("audit_logs").insert({
      tenant_id: row.tenant_id,
      entity_type: "mp_token_broker_keys",
      entity_id: row.id,
      action: "mp_token_broker_read",
      after_data: { ip, expires_at: sec.expires_at ?? null },
    }),
  ]);

  return json({
    access_token: cred.token,
    public_key: sec.public_key ?? null,
    mp_user_id: sec.mp_user_id != null ? String(sec.mp_user_id) : null,
    expires_at: sec.expires_at ?? null,
    env: "prod",
  });
});
