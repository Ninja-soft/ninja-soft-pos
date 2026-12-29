// =============================================================================
// Edge Function: tenant_backup_download (SEC-48 · ADR-247): URL firmada corta
// para bajar un backup del negocio.
//
// POST { backup_id } con el JWT del usuario.
//   1. requireTenantMember: miembro activo del negocio del JWT con rol owner
//      o manager (401 / 400 / 403).
//   2. tenant_backup_authorize_download(backup_id) con el JWT del usuario: la
//      base vuelve a validar rol y feature `backup`, que el backup sea del
//      negocio actual y vigente, y escribe audit_logs (antes de responder).
//   3. Con service_role firma la URL del objeto del bucket privado
//      tenant-backups por 60 segundos (descarga con nombre de archivo).
// El bucket no tiene policies: sin esta Edge nadie puede leer los objetos.
//
// Deploy: verify_jwt = true.
// =============================================================================
import { requireTenantMember } from "../_shared/tenantAuth.ts";
import { BACKUP_BUCKET } from "../_shared/tenantBackup.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

/** Validez de la URL firmada: alcanza para empezar la descarga. */
const SIGNED_URL_SECONDS = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    // 1. Sesión + membresía (sólo dueño o encargado).
    const auth = await requireTenantMember(req, { respond: json, roles: ["owner", "manager"] });
    if (auth instanceof Response) return auth;

    let body: { backup_id?: unknown };
    try {
      body = await req.json();
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    const backupId = typeof body.backup_id === "string" ? body.backup_id : "";
    if (!UUID_RE.test(backupId)) return json({ error: "invalid_backup_id" }, 400);

    // 2. La base decide (rol, feature, negocio) y audita.
    const { data, error } = await auth.userClient.rpc("tenant_backup_authorize_download", { p_backup_id: backupId });
    if (error) {
      const msg = error.message ?? "";
      if (/backup_not_found/.test(msg)) return json({ error: "backup_not_found" }, 404);
      if (/feature_not_enabled/.test(msg)) return json({ error: "feature_not_enabled" }, 403);
      if (/forbidden/.test(msg)) return json({ error: "forbidden" }, 403);
      return json({ error: "authorize_failed" }, 500);
    }
    const { object_path, file_name } = (data ?? {}) as { object_path?: string; file_name?: string };
    // Defensa extra: el objeto tiene que estar en la carpeta del negocio del JWT.
    if (!object_path || !object_path.startsWith(`${auth.tenantId}/`)) return json({ error: "forbidden" }, 403);

    // 3. URL firmada corta.
    const { data: signed, error: signErr } = await auth.admin.storage
      .from(BACKUP_BUCKET)
      .createSignedUrl(object_path, SIGNED_URL_SECONDS, { download: file_name ?? true });
    if (signErr || !signed?.signedUrl) return json({ error: "sign_failed" }, 500);

    return json({ url: signed.signedUrl, expires_in: SIGNED_URL_SECONDS, file_name: file_name ?? null });
  } catch (e) {
    console.error(JSON.stringify({ fn: "tenant_backup_download", error: e instanceof Error ? e.message : String(e) }));
    return json({ error: "internal" }, 500);
  }
});
