// =============================================================================
// Edge Function: platform_auto_invoice (FIS-053 · ADR-245): facturación
// automática de la plataforma.
//
// Cron (pg_cron + pg_net, job `platform-auto-invoice`, cada 10 min): header
// X-Cron-Secret == platform_secrets('internal_cron').token. El job no llama si
// platform_billing_settings.auto_invoice_enabled está apagado o no hay nada
// vencido.
// Reclama los documentos programados vencidos (platform_auto_invoice_claim),
// arma el PDF en el servidor (_shared/pdf/documentPdf.ts con pdf-lib), lo sube
// al bucket privado system-email-attachments (<tenant>/platform-billing/<id>.pdf,
// upsert: un reintento pisa el mismo archivo) y llama a
// platform_auto_invoice_complete, que encola el email platform_document_issued
// con el PDF en system_emails.attachments (lo despacha process_pending_emails,
// FIS-052). Un error en un documento → platform_auto_invoice_fail (reintento).
// Deja audit_logs (actor system:platform_auto_invoice) antes de responder.
//
// Deploy: verify_jwt = true (el cron manda el anon key como Bearer para pasar
// el gateway; la autenticación real es el X-Cron-Secret).
// =============================================================================
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import * as PDFLib from "npm:pdf-lib@1.17.1";
import { verifyCronSecret } from "../_shared/cronAuth.ts";
import { edgeAuditRow, writeEdgeAudit } from "../_shared/edgeAudit.ts";
import { renderDocumentPdf, type PdfLib } from "../_shared/pdf/documentPdf.ts";
import { runAutoInvoiceBatch, type AutoDocItem } from "../_shared/platformAutoInvoice.ts";
import type { AttachmentRef } from "../_shared/emailAttachments.ts";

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

const BATCH = 20;
const pdfLib = PDFLib as unknown as PdfLib;

function deps(admin: SupabaseClient) {
  return {
    async claim(limit: number) {
      const { data, error } = await admin.rpc("platform_auto_invoice_claim", { p_limit: limit });
      if (error) throw new Error(`claim_failed: ${error.message}`);
      const d = (data ?? {}) as { items?: AutoDocItem[]; skipped?: string };
      return { items: d.items ?? [], skipped: d.skipped };
    },
    renderPdf: (model: Parameters<typeof renderDocumentPdf>[1]) => renderDocumentPdf(pdfLib, model),
    async upload(ref: AttachmentRef, bytes: Uint8Array) {
      const { error } = await admin.storage
        .from(ref.bucket)
        .upload(ref.path, bytes, { contentType: ref.content_type, upsert: true });
      if (error) throw new Error(`upload_failed: ${error.message}`);
    },
    async complete(id: string, ref: AttachmentRef) {
      const { data, error } = await admin.rpc("platform_auto_invoice_complete", { p_id: id, p_attachment: ref });
      if (error) throw new Error(`complete_failed: ${error.message}`);
      return data as { status: string; emails: number };
    },
    async fail(id: string, err: string) {
      const { data, error } = await admin.rpc("platform_auto_invoice_fail", { p_id: id, p_error: err });
      if (error) throw new Error(error.message);
      return String(data ?? "");
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const auth = await verifyCronSecret(admin, req.headers.get("x-cron-secret") ?? "", "platform_auto_invoice");
  if (!auth.ok) return json({ error: auth.error }, auth.status);

  try {
    const result = await runAutoInvoiceBatch(deps(admin), BATCH);
    if (result.claimed > 0) {
      await writeEdgeAudit(
        admin,
        edgeAuditRow({
          edge: "platform_auto_invoice",
          actorUserId: null,
          tenantId: null,
          entityType: "platform_auto_document",
          entityId: null,
          action: "platform_auto_invoice_run",
          after: { ...result, errors: result.errors.slice(0, 20) },
        }),
      );
    }
    return json({ ok: true, ...result });
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    console.error("platform_auto_invoice:", msg);
    return json({ ok: false, error: "run_failed", detail: msg }, 500);
  }
});
