// =============================================================================
// Edge Function: secrets_backfill  (SEC-37 · ADR-248) — DE UN SOLO USO
//
// Sella con enc:v1 (ADR-206, _shared/secretBox.ts) los secretos que quedaron
// en claro de antes de SEC-35. La lógica vive en _shared/secretsBackfill.ts
// (testeada con Vitest); acá sólo van la autenticación y la base.
//
//   POST {}  o  {"action":"status"}           → sólo lectura: estado de la
//       clave, ida y vuelta en memoria y conteos pendientes / sellados.
//   POST {"action":"seal","confirm":"SELLAR"} → backup_secrets_<yyyymmdd>,
//       sellado idempotente valor por valor y audit_logs `secrets_sealed`.
//
// Sólo staff interno (app_metadata.is_internal) con su JWT (verify_jwt = true
// en config.toml); con el flag internal_mfa_required prendido exige aal2
// (SEC-23). `seal` además no lo puede correr el nivel `support`.
// Nunca devuelve ni loguea un valor ni la clave: sólo conteos y códigos.
// Después del backfill se borra (o se deja sin desplegar): ver el runbook
// docs/security-reviews/2026-12-sec37-backfill-secretos.md.
// =============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { staffMfaRejection } from "../_shared/internalMfa.ts";
import { edgeAuditRow, writeEdgeAudit } from "../_shared/edgeAudit.ts";
import { SECRETS_ENC_KEY_ENV } from "../_shared/secretBox.ts";
import {
  type BackfillDeps,
  type BackfillTarget,
  type Row,
  errorCode,
  parseAction,
  runSeal,
  runStatus,
  selectColumns,
} from "../_shared/secretsBackfill.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(b: unknown, s = 200) {
  return new Response(JSON.stringify(b), {
    status: s,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const PAGE = 500;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const authHeader = req.headers.get("Authorization") ?? "";

  // ── 1) Sólo staff interno, con MFA si el flag está prendido ───────────────
  const userClient = createClient(url, anonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const {
    data: { user },
    error: uErr,
  } = await userClient.auth.getUser();
  if (uErr || !user) return json({ error: "unauthorized" }, 401);

  const meta = (user.app_metadata ?? {}) as { is_internal?: boolean; internal_level?: string };
  if (!meta.is_internal) return json({ error: "forbidden" }, 403);
  const mfa = await staffMfaRejection(userClient, authHeader);
  if (mfa) return json({ error: mfa }, 403);

  // ── 2) Acción (sin body = status) ─────────────────────────────────────────
  let body: unknown = {};
  const text = await req.text();
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
  }
  const parsed = parseAction(body);
  if ("error" in parsed) return json({ error: parsed.error }, 400);

  // ── 3) Base con service_role (sólo desde la Edge) ─────────────────────────
  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  const deps: BackfillDeps = {
    keyRaw: Deno.env.get(SECRETS_ENC_KEY_ENV) ?? null,
    // Todas las filas de la tabla, paginadas; sólo PK + columna objetivo.
    async fetchRows(t: BackfillTarget): Promise<Row[]> {
      const out: Row[] = [];
      for (let from = 0; ; from += PAGE) {
        let q = admin.from(t.table).select(selectColumns(t));
        if (t.only) q = q.in(t.only.column, [...t.only.values]);
        const { data, error } = await q.order(t.pk[0], { ascending: true }).range(from, from + PAGE - 1);
        if (error) throw { code: error.code ?? "select_failed" };
        out.push(...((data ?? []) as unknown as Row[]));
        if (!data || data.length < PAGE) break;
      }
      return out;
    },
    async backup(suffix) {
      const { data, error } = await admin.rpc("secrets_backfill_backup", { p_suffix: suffix });
      if (error) throw { code: error.code ?? "backup_failed" };
      return data as Awaited<ReturnType<BackfillDeps["backup"]>>;
    },
    // CAS en SQL: viaja el hash del valor leído y el valor ya sellado; nunca
    // el valor en claro (no va en un filtro de URL que quede en los logs).
    async setValue(args) {
      const { data, error } = await admin.rpc("secrets_backfill_set", args);
      if (error) throw { code: error.code ?? "set_failed" };
      return data === true;
    },
    async audit(after) {
      return await writeEdgeAudit(
        admin,
        edgeAuditRow({
          edge: "secrets_backfill",
          actorUserId: user.id,
          entityType: "secrets",
          action: "secrets_sealed",
          after,
          reason: "SEC-37 backfill de secretos sellados (enc:v1)",
        }),
      );
    },
    now: () => new Date(),
    log: (evt) => console.error(JSON.stringify({ fn: "secrets_backfill", ...evt })),
  };

  try {
    if (parsed.action === "status") return json(await runStatus(deps));

    if (meta.internal_level === "support") return json({ error: "forbidden_support_level" }, 403);
    if (!parsed.confirmed) return json({ error: "confirm_required", hint: 'confirm: "SELLAR"' }, 400);
    const res = await runSeal(deps);
    if (!res.ok) return json(res, res.error === "key_not_ready" ? 409 : 500);
    return json(res);
  } catch (e) {
    // Sólo el código: nunca el mensaje ni el detalle de la base.
    console.error(JSON.stringify({ fn: "secrets_backfill", action: parsed.action, code: errorCode(e) }));
    return json({ error: "backfill_failed", code: errorCode(e) }, 500);
  }
});
