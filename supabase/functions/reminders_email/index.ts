// =============================================================================
// Edge Function: reminders_email (PRD-26 · ADR-337): recordatorios automáticos
// por email a los clientes del negocio (turnos, cumpleaños, te extrañamos).
//
// Cron (pg_cron + pg_net cada 15 minutos, job `reminders-email`): header
// X-Cron-Secret == platform_secrets('internal_cron').token. Encola con
// reminders_tick (flag reminders_engine + feature recordatorios_auto +
// reminder_settings.enabled, tope diario por negocio, hora de Argentina),
// toma un lote con reminders_claim y lo manda con el email DEL NEGOCIO
// (tenant_email_smtp: SMTP, Resend o el complemento NinjaSoft con su cupo,
// vía sendTenantEmail). Nunca con el email de la plataforma. Cada resultado
// queda en reminder_log y system_emails (reminders_mark). La lógica vive en
// _shared/reminderDispatch.ts (testeada con un transporte falso).
//
// Deploy: verify_jwt=true (el cron manda el anon key como Bearer para pasar el
// gateway; la autenticación real es el X-Cron-Secret).
// =============================================================================
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { sendTenantEmail, tenantProviderReady, type TenantEmailCfg } from "../_shared/tenantMailer.ts";
import { openSecrets } from "../_shared/secretBox.ts";
import { verifyCronSecret } from "../_shared/cronAuth.ts";
import { withJobLog } from "../_shared/jobLog.ts";
import { runReminders, type ClaimedReminder, type ReminderPort } from "../_shared/reminderDispatch.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

addEventListener("unhandledrejection", (e) => {
  console.error("unhandledrejection:", (e as PromiseRejectionEvent).reason);
  (e as PromiseRejectionEvent).preventDefault();
});
addEventListener("error", (e) => {
  console.error("uncaught error:", (e as ErrorEvent).message);
  (e as ErrorEvent).preventDefault();
});

function dbPort(admin: SupabaseClient): ReminderPort<TenantEmailCfg> {
  return {
    async tick(limit) {
      const { data, error } = await admin.rpc("reminders_tick", { p_limit: limit });
      if (error) throw new Error(`reminders_tick: ${error.message}`);
      return { queued: Number((data as { queued?: number } | null)?.queued ?? 0) };
    },
    async claim(limit) {
      const { data, error } = await admin.rpc("reminders_claim", { p_limit: limit });
      if (error) throw new Error(`reminders_claim: ${error.message}`);
      return (data ?? []) as ClaimedReminder[];
    },
    async mark(id, status, err) {
      const { error } = await admin.rpc("reminders_mark", { p_id: id, p_status: status, p_error: err });
      if (error) console.error("reminders_mark:", error.message);
    },
    async tenantConfig(tenantId) {
      const { data } = await admin.from("tenant_email_smtp").select("*").eq("tenant_id", tenantId).maybeSingle();
      // SEC-35: password / resend_api_key en claro o sellados (ADR-206).
      return ((await openSecrets(data)) ?? null) as TenantEmailCfg | null;
    },
  };
}

Deno.serve(withJobLog("reminders-email", async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

    const cronSecret = req.headers.get("X-Cron-Secret") ?? "";
    if (!cronSecret) return json({ error: "forbidden" }, 403);
    const auth = await verifyCronSecret(admin, cronSecret, "reminders_email");
    if (!auth.ok) return json({ error: auth.error }, auth.status);

    const result = await runReminders({
      port: dbPort(admin),
      ready: (cfg) => tenantProviderReady(cfg),
      send: (tenantId, cfg, args) => sendTenantEmail(admin, tenantId, cfg, args),
    });
    if (result.sent + result.failed + result.skipped > 0) {
      await admin.from("audit_logs").insert({
        tenant_id: null,
        actor_user_id: null,
        entity_type: "reminders",
        entity_id: null,
        action: "reminders_dispatched",
        after_data: result,
      });
    }
    return json({ ok: true, ...result });
  } catch (e) {
    return json({ error: "internal", detail: String(e) }, 500);
  }
}));
