// =============================================================================
// Edge Function: channel_worker · cola de los conectores de ecommerce
// (PLT-56 · H170 · ADR-255).
//
// Deploy: verify_jwt = true (el cron manda el anon key como Bearer para pasar
// el gateway; la autenticación real es X-Cron-Secret =
// platform_secrets('internal_cron').token).
//
// Toma `channel_jobs` con lease (channel_jobs_claim), despacha al conector del
// provider (../_shared/channels/registry.ts) y cierra cada trabajo
// (channel_job_finish). Lógica pura y testeada en ../_shared/channels/worker.ts.
// Sólo lectura por defecto: stock y precio no salen si la cuenta no tiene la
// escritura habilitada (../_shared/channels/writeGate.ts).
//
// Hoy no hay conectores registrados ni cron: PLT-57 (Tienda Nube) suma el
// conector, el ingreso de órdenes y el job de pg_cron (con la URL de
// internal_cron, OPS-61).
// =============================================================================
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { verifyCronSecret } from "../_shared/cronAuth.ts";
import { openSecret } from "../_shared/secretBox.ts";
import { connectorFor } from "../_shared/channels/registry.ts";
import { runChannelQueue, type ChannelJobRow, type Rpc } from "../_shared/channels/worker.ts";
import type { ConnectorContext } from "../_shared/channels/types.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const BUDGET_MS = 45_000;

function rpcOf(admin: SupabaseClient): Rpc {
  return async (fn, args) => {
    const { data, error } = await admin.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return data;
  };
}

function contextOf(rpc: Rpc, job: ChannelJobRow): ConnectorContext {
  let cached: string | null = null;
  return {
    account: { id: job.account_id, tenant_id: job.tenant_id, provider: job.provider },
    async token() {
      if (cached) return cached;
      const rows = (await rpc("channel_token_get", { p_account: job.account_id })) as Array<{ access_token: string }> | null;
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row?.access_token) throw new Error("token_missing");
      // SEC-35 (ADR-206): la Edge sella los tokens con secretBox; la base sólo los guarda.
      cached = await openSecret(row.access_token);
      return cached;
    },
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const cronSecret = req.headers.get("X-Cron-Secret") ?? "";
  if (!cronSecret) return json({ error: "forbidden" }, 403);
  const auth = await verifyCronSecret(admin, cronSecret, "channel_worker");
  if (!auth.ok) return json({ error: auth.error }, auth.status);

  const t0 = Date.now();
  const rpc = rpcOf(admin);
  try {
    const jobs = await runChannelQueue(
      { rpc, connector: connectorFor, context: (job) => contextOf(rpc, job) },
      { budgetMs: BUDGET_MS },
    );
    const out = { ok: true, jobs, ms: Date.now() - t0 };
    console.log(JSON.stringify({ fn: "channel_worker", ...out }));
    return json(out);
  } catch (e) {
    console.error(JSON.stringify({ fn: "channel_worker", error: String(e instanceof Error ? e.message : e) }));
    return json({ ok: false, error: "worker_failed", ms: Date.now() - t0 }, 500);
  }
});
