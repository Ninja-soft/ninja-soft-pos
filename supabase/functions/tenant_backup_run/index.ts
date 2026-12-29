// =============================================================================
// Edge Function: tenant_backup_run (SEC-48 · ADR-249): backup diario de los
// datos de cada negocio con la feature `backup`.
//
// Cron (pg_cron + pg_net, job `tenant-backup`, cada 10 min de 04:09 a 05:59
// ART): header X-Cron-Secret == platform_secrets('internal_cron').token.
// Cada corrida:
//   1. Retención: los backups de más de 7 días se borran del bucket y la fila
//      queda dada de baja (deleted_at).
//   2. Pide a tenant_backup_due_tenants() hasta 10 negocios con la feature y
//      sin el backup de hoy (el gating real vive en esa función).
//   3. Por negocio: lee las tablas de _shared/tenantBackup.ts (siempre con
//      tenant_id = el negocio, paginado, con tope de filas), arma el ZIP
//      (CSV por tabla + manifest.json + LEEME.txt), lo sube al bucket privado
//      tenant-backups en <tenant_id>/<AAAA-MM-DD>.zip y deja la fila en
//      tenant_backups. Un negocio que falla no frena a los demás; la próxima
//      corrida lo reintenta.
// Deja audit_logs por negocio (actor system:tenant_backup_run) y uno por
// retención antes de responder.
//
// Deploy: verify_jwt = true (el cron manda el anon key como Bearer para pasar
// el gateway; la autenticación real es el X-Cron-Secret).
// =============================================================================
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { strToU8, zipSync } from "https://esm.sh/fflate@0.8.2";
import {
  BACKUP_BUCKET,
  BACKUP_MAX_ROWS,
  BACKUP_TABLES,
  BACKUP_VERSION,
  backupDate,
  backupObjectPath,
  isExpired,
  readmeText,
  salesSinceIso,
  toCsv,
  type BackupManifest,
  type BackupTableSpec,
} from "../_shared/tenantBackup.ts";
import { edgeAuditRow, writeEdgeAudit } from "../_shared/edgeAudit.ts";
import { verifyCronSecret } from "../_shared/cronAuth.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const PAGE = 1000;
const TENANTS_PER_RUN = 10;
const EDGE = "tenant_backup_run";

addEventListener("unhandledrejection", (e) => {
  console.error("unhandledrejection:", (e as PromiseRejectionEvent).reason);
  (e as PromiseRejectionEvent).preventDefault();
});

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

/** Lee una tabla del negocio, paginada, hasta BACKUP_MAX_ROWS (+1 para saber si se cortó). */
async function readTable(admin: SupabaseClient, spec: BackupTableSpec, tenantId: string, since: string) {
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; from <= BACKUP_MAX_ROWS; from += PAGE) {
    let q = admin
      .from(spec.table)
      .select(spec.columns.join(","))
      .eq("tenant_id", tenantId) // siempre el negocio: el cliente es service_role
      .order(spec.order, { ascending: true })
      .range(from, Math.min(from + PAGE, BACKUP_MAX_ROWS + 1) - 1);
    if (spec.filter === "not_deleted") q = q.is("deleted_at", null);
    if (spec.filter === "recent") q = q.gte("created_at", since);
    const { data, error } = await q;
    if (error) throw new Error(`${spec.table}: ${error.message}`);
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  const truncated = rows.length > BACKUP_MAX_ROWS;
  return { rows: truncated ? rows.slice(0, BACKUP_MAX_ROWS) : rows, truncated };
}

/** Arma y sube el backup de un negocio. Devuelve la fila creada. */
async function backupTenant(admin: SupabaseClient, tenant: { tenant_id: string; tenant_name: string }, date: string) {
  const since = salesSinceIso(date);
  const files: Record<string, Uint8Array> = {};
  const manifest: BackupManifest = {
    v: BACKUP_VERSION,
    tenant_id: tenant.tenant_id,
    tenant_name: tenant.tenant_name,
    backup_date: date,
    generated_at: new Date().toISOString(),
    sales_since: since,
    max_rows: BACKUP_MAX_ROWS,
    files: [],
  };

  // Una tabla por vez: acota la memoria de la Edge.
  for (const spec of BACKUP_TABLES) {
    const { rows, truncated } = await readTable(admin, spec, tenant.tenant_id, since);
    files[`${spec.file}.csv`] = strToU8(toCsv(spec.columns, rows));
    manifest.files.push({ file: spec.file, rows: rows.length, truncated });
  }
  files["manifest.json"] = strToU8(JSON.stringify(manifest, null, 2));
  files["LEEME.txt"] = strToU8(readmeText(manifest));

  const zip = zipSync(files, { level: 6 });
  const path = backupObjectPath(tenant.tenant_id, date);
  // upsert: si una corrida anterior subió el objeto pero no llegó a dejar la fila.
  const { error: upErr } = await admin.storage
    .from(BACKUP_BUCKET)
    .upload(path, new Blob([zip], { type: "application/zip" }), { contentType: "application/zip", upsert: true });
  if (upErr) throw new Error(`storage: ${upErr.message}`);

  const rowCounts = Object.fromEntries(manifest.files.map((f) => [f.file, f.rows]));
  const truncated = manifest.files.filter((f) => f.truncated).map((f) => f.file);
  const { data: row, error: insErr } = await admin
    .from("tenant_backups")
    .insert({
      tenant_id: tenant.tenant_id,
      backup_date: date,
      object_path: path,
      size_bytes: zip.byteLength,
      row_counts: rowCounts,
      truncated,
    })
    .select("id")
    .single();
  // 23505: otra corrida del mismo día ya lo registró (el objeto es el mismo path).
  if (insErr && insErr.code !== "23505") throw new Error(`insert: ${insErr.message}`);

  await writeEdgeAudit(
    admin,
    edgeAuditRow({
      edge: EDGE,
      actorUserId: null,
      tenantId: tenant.tenant_id,
      entityType: "tenant_backups",
      entityId: (row as { id: string } | null)?.id ?? null,
      action: "tenant_backup_created",
      after: { backup_date: date, size_bytes: zip.byteLength, row_counts: rowCounts, truncated },
    }),
  );
  return { tenant_id: tenant.tenant_id, size_bytes: zip.byteLength, truncated };
}

/** Retención: borra del bucket los backups vencidos y da de baja la fila. */
async function purgeExpired(admin: SupabaseClient, today: string) {
  const { data, error } = await admin
    .from("tenant_backups")
    .select("id, tenant_id, backup_date, object_path")
    .is("deleted_at", null)
    .order("backup_date", { ascending: true })
    .limit(500);
  if (error) throw new Error(`purge_read: ${error.message}`);
  const expired = ((data ?? []) as Array<{ id: string; tenant_id: string; backup_date: string; object_path: string }>).filter(
    (b) => isExpired(b.backup_date, today),
  );
  if (expired.length === 0) return 0;

  const { error: rmErr } = await admin.storage.from(BACKUP_BUCKET).remove(expired.map((b) => b.object_path));
  if (rmErr) throw new Error(`purge_storage: ${rmErr.message}`);
  const { error: upErr } = await admin
    .from("tenant_backups")
    .update({ deleted_at: new Date().toISOString() })
    .in("id", expired.map((b) => b.id));
  if (upErr) throw new Error(`purge_update: ${upErr.message}`);

  await writeEdgeAudit(
    admin,
    edgeAuditRow({
      edge: EDGE,
      actorUserId: null,
      entityType: "tenant_backups",
      action: "tenant_backup_purged",
      after: { count: expired.length, before: today, ids: expired.map((b) => b.id).slice(0, 100) },
    }),
  );
  return expired.length;
}

async function run(admin: SupabaseClient) {
  const today = backupDate(new Date());

  // La retención falla sola: no frena los backups del día.
  let purged = 0;
  let purgeError: string | null = null;
  try {
    purged = await purgeExpired(admin, today);
  } catch (e) {
    purgeError = errText(e);
    console.error(JSON.stringify({ fn: EDGE, step: "purge", error: purgeError }));
  }

  const { data: due, error: dueErr } = await admin.rpc("tenant_backup_due_tenants", { p_limit: TENANTS_PER_RUN });
  if (dueErr) return json({ error: "due_failed", detail: dueErr.message }, 500);

  const done: unknown[] = [];
  const failed: Array<{ tenant_id: string; error: string }> = [];
  for (const t of (due ?? []) as Array<{ tenant_id: string; tenant_name: string }>) {
    try {
      done.push(await backupTenant(admin, t, today));
    } catch (e) {
      failed.push({ tenant_id: t.tenant_id, error: errText(e) });
      console.error(JSON.stringify({ fn: EDGE, step: "backup", tenant: t.tenant_id, error: errText(e) }));
    }
  }

  return json({ ok: failed.length === 0 && !purgeError, date: today, done, failed, purged, purge_error: purgeError });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

    const cronSecret = req.headers.get("X-Cron-Secret") ?? "";
    if (!cronSecret) return json({ error: "forbidden" }, 403);
    const auth = await verifyCronSecret(admin, cronSecret, EDGE);
    if (!auth.ok) return json({ error: auth.error }, auth.status);
    return await run(admin);
  } catch (e) {
    return json({ error: "internal", detail: errText(e) }, 500);
  }
});
