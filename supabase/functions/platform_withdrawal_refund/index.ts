// =============================================================================
// Edge Function: platform_withdrawal_refund (FIS-055 · ADR-237)
//
// Reintegro por Mercado Pago de un pedido del botón de arrepentimiento ya
// APROBADO en la bandeja de Cobranzas. Devuelve el total de cada pago de MP del
// plan congelado al aprobar (POST /v1/payments/{id}/refunds con la credencial
// de PLATAFORMA y una clave de idempotencia fija por pedido y pago) y, si todos
// quedan approved / in_process y no hay pagos para registrar a mano, marca el
// pedido reintegrado con internal_withdrawal_mark_refunded (ledger, NC
// pendiente de H130, email y audit_logs en la base).
//
// Quién: operador de cobranza (cobranzas, admin o super_admin) con el header
// del panel interno; lo valida la base (internal_withdrawal_refund_plan →
// platform_assert_billing_operator, que exige internal_scope y el MFA de
// staff). Las RPC corren con el JWT de quien llama; service_role sólo lee la
// credencial de MP de platform_secrets y deja el intento en audit_logs.
// =============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { staffMfaRejection } from "../_shared/internalMfa.ts";
import { openRowSecrets } from "../_shared/secretBox.ts";
import { classifyMpRefund, type MpRefundResult } from "../_shared/mpRefund.ts";
import { edgeAuditRow, writeEdgeAudit } from "../_shared/edgeAudit.ts";
import {
  mpRefundTargets,
  summarizeRefunds,
  withdrawalRefundIdempotencyKey,
  type RefundAttempt,
} from "../_shared/withdrawalRefund.ts";

const MP_API = "https://api.mercadopago.com";
const TIMEOUT_MS = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-ninja-scope",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function fetchJson(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { ...init, signal: ctrl.signal });
    return { status: r.status, body: await r.json().catch(() => null) };
  } finally {
    clearTimeout(t);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const auth = req.headers.get("Authorization") ?? "";

  // El header del panel interno viaja a la base: internal_scope() lo exige.
  const userClient = createClient(url, anonKey, {
    global: { headers: { Authorization: auth, "x-ninja-scope": req.headers.get("x-ninja-scope") ?? "" } },
    auth: { persistSession: false },
  });
  const {
    data: { user },
    error: authError,
  } = await userClient.auth.getUser();
  if (authError || !user) return json({ error: "unauthorized" }, 401);
  if ((await staffMfaRejection(userClient, auth)) !== null) return json({ error: "mfa_required" }, 403);

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const requestId = String(body.request_id ?? "").trim();
  if (!UUID.test(requestId)) return json({ error: "invalid_request" }, 400);

  const { data: planData, error: planError } = await userClient.rpc("internal_withdrawal_refund_plan", {
    p_request: requestId,
  });
  if (planError) {
    const forbidden = /forbidden/i.test(planError.message);
    return json({ error: forbidden ? "forbidden" : "plan_error", detail: planError.message.slice(0, 200) }, forbidden ? 403 : 400);
  }
  const plan = planData as { status: string; code: string; tenant_id: string | null; plan: unknown };
  if (plan.status !== "approved") return json({ error: "request_not_approved", status: plan.status }, 409);

  const { targets, manual } = mpRefundTargets(plan.plan);
  if (targets.length === 0) return json({ error: "no_mp_payments", manual: manual.length }, 400);

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
  const { data: plat } = await admin.from("platform_secrets").select("secrets").eq("key", "mercadopago").maybeSingle();
  const token = ((await openRowSecrets(plat)) as { access_token?: string } | null)?.access_token;
  if (!token) return json({ error: "platform_not_configured" }, 400);

  const attempts: RefundAttempt[] = [];
  for (const t of targets) {
    let result: MpRefundResult;
    try {
      // Sin monto = devolución total del pago.
      const r = await fetchJson(`${MP_API}/v1/payments/${t.mpPaymentId}/refunds`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Idempotency-Key": withdrawalRefundIdempotencyKey(requestId, t.paymentId),
        },
        body: JSON.stringify({}),
      });
      result = classifyMpRefund(r.status, r.body);
    } catch (e) {
      result = { outcome: "error", refundId: null, mpStatus: null, code: "provider_unavailable", detail: String(e).slice(0, 200) };
    }
    attempts.push({ paymentId: t.paymentId, mpPaymentId: t.mpPaymentId, result });
  }

  const summary = summarizeRefunds(attempts, manual.length);
  const detail = {
    mp: attempts.map((a) => ({
      payment_id: a.paymentId,
      mp_payment_id: a.mpPaymentId,
      outcome: a.result.outcome,
      refund_id: a.result.refundId,
      code: a.result.code,
    })),
    manual_payments: manual.map((p) => p.id),
  };

  await writeEdgeAudit(
    admin,
    edgeAuditRow({
      edge: "platform_withdrawal_refund",
      actorUserId: user.id,
      tenantId: plan.tenant_id,
      entityType: "platform_withdrawal_request",
      entityId: requestId,
      action: summary.allOk ? "withdrawal_mp_refund_ok" : "withdrawal_mp_refund_failed",
      after: { code: plan.code, ...detail },
    }),
  );

  if (!summary.markRefunded) {
    return json({ ok: summary.allOk, marked: false, pending_manual: manual.length, ...detail });
  }

  const { error: markError } = await userClient.rpc("internal_withdrawal_mark_refunded", {
    p_request: requestId,
    p_method: "mp",
    p_reference: summary.refundIds.join(", ").slice(0, 500),
    p_detail: detail,
  });
  if (markError) {
    // MP ya devolvió: el staff puede reintentar (la clave de MP es la misma) o registrarlo a mano.
    return json({ ok: false, marked: false, error: "mark_failed", detail: markError.message.slice(0, 200), ...detail }, 200);
  }
  return json({ ok: true, marked: true, ...detail });
});
