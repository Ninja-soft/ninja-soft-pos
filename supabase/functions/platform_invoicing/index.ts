// =============================================================================
// Edge Function: platform_invoicing (FIS-049 · ADR-252): worker de la cola
// fiscal de la plataforma (facturas, NC y ND de NinjaSoft a sus negocios).
//
// Cron (pg_cron + pg_net, job `platform-invoicing`, cada 5 min): header
// X-Cron-Secret == platform_secrets('internal_cron').token. El job sólo llama
// si platform_invoicing_due(): emisor activo configurado (CUIT, condición, PV
// y certificado) y algo para hacer.
//
// La lógica vive en ../_shared/platformInvoicing.ts (testeada con fixtures):
// verificaciones del checklist (§16.1) → platform_doc_claim → encolados
// (platform_fiscal_pending y platform_auto_documents de FIS-053) →
// processDocument de ../_shared/arca/worker.ts (WSAA con el certificado de la
// plataforma, FECompUltimoAutorizado, número guardado antes de mandar,
// FECAESolicitar, recuperación con FECompConsultar) → platform_doc_apply_result
// → PDF con pdf-lib en el bucket privado platform-documents/<tenant_id>/<id>.pdf
// → platform_doc_set_pdf.
//
// Ambiente: el del emisor activo (homologación hoy; producción sólo con el
// checklist completo, lo corta platform_doc_claim, y con el secret de Edge
// PLATFORM_INVOICING_PRODUCTION=1 en este proyecto). Sin CUIT o sin
// certificado: corrida "degradada", responde 200 sin llamar a ARCA ni
// escribir nada.
//
// Secretos: ARCA_KEY_ENC descifra la clave del certificado sólo en memoria
// (platformAuth). Token y Sign nunca se loguean ni se guardan (la RPC tacha
// el XML). Endpoints: los oficiales o ARCA_WSAA_URL_* / ARCA_WSFE_URL_*.
//
// Deploy: verify_jwt = true (el cron manda el anon key como Bearer para pasar
// el gateway; la autenticación real es el X-Cron-Secret).
// =============================================================================
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import * as PDFLib from "npm:pdf-lib@1.17.1";
import { verifyCronSecret } from "../_shared/cronAuth.ts";
import { edgeAuditRow, writeEdgeAudit } from "../_shared/edgeAudit.ts";
import { endpointsFor, type ArcaEnv } from "../_shared/arca/config.ts";
import { createWsfeClient, type FetchLike } from "../_shared/arca/client.ts";
import { platformAuth } from "../_shared/arca/platformAuth.ts";
import { renderDocumentPdf, type PdfLib } from "../_shared/pdf/documentPdf.ts";
import {
  PLATFORM_DOCS_BUCKET,
  runPlatformInvoicing,
  type IssuerContext,
  type PlatformDocSnapshot,
  type PlatformInvoicingDeps,
} from "../_shared/platformInvoicing.ts";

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

const BUDGET_MS = 40_000;
const fetcher: FetchLike = (url, init) => fetch(url, init);
const pdfLib = PDFLib as unknown as PdfLib;

function makeDeps(admin: SupabaseClient, deadline: number): PlatformInvoicingDeps {
  const rpc = async (fn: string, args: Record<string, unknown> = {}) => {
    const { data, error } = await admin.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return data;
  };
  return {
    now: () => new Date(),
    deadline,
    productionEnabled: Deno.env.get("PLATFORM_INVOICING_PRODUCTION") === "1",
    context: async () => (await rpc("platform_invoicing_context")) as IssuerContext,
    claim: async (limit) => (await rpc("platform_doc_claim", { p_limit: limit })) as Awaited<ReturnType<PlatformInvoicingDeps["claim"]>>,
    consumeFiscalPending: (limit) => rpc("platform_doc_consume_fiscal_pending", { p_limit: limit }),
    linkAutoDocuments: (limit) => rpc("platform_doc_link_auto_documents", { p_limit: limit }),
    snapshot: async (id) => (await rpc("platform_doc_snapshot", { p_doc: id })) as PlatformDocSnapshot | null,
    markSending: (id, p) => rpc("platform_doc_mark_sending", { p_doc: id, p }),
    applyResult: (id, p) => rpc("platform_doc_apply_result", { p_doc: id, p }),
    logEvent: async (doc, p) => {
      const { error } = await admin.from("platform_document_events").insert({
        document_id: doc.id,
        tenant_id: doc.tenant_id,
        environment: doc.environment,
        action: String(p.action ?? "info"),
        outcome: "info",
        error_code: (p.error_code as string | undefined) ?? null,
        error_msg: String(p.error_msg ?? "").slice(0, 1000) || null,
      });
      if (error) throw new Error(`platform_document_events: ${error.message}`);
    },
    auth: (env: ArcaEnv, service: string) => platformAuth(admin, env, service, fetcher),
    wsfe: (env, opts) =>
      createWsfeClient({ fetch: fetcher, endpoints: endpointsFor(env, Deno.env.toObject()), queryTimeoutMs: opts?.queryTimeoutMs }),
    recordCheck: (env, check, ptoVta) =>
      rpc("platform_issuer_record_check", { p_env: env, p_check: check, p_pto_vta: ptoVta ?? null }),
    pdfBacklog: async (limit) => {
      const { data, error } = await admin
        .from("platform_documents")
        .select("id")
        .eq("status", "approved")
        .is("pdf_path", null)
        .order("approved_at", { ascending: true })
        .limit(limit);
      if (error) throw new Error(`pdf_backlog: ${error.message}`);
      return ((data ?? []) as { id: string }[]).map((r) => r.id);
    },
    renderPdf: (model) => renderDocumentPdf(pdfLib, model),
    upload: async (path, bytes) => {
      // upsert: un reintento pisa el mismo objeto (mismo documento).
      const { error } = await admin.storage
        .from(PLATFORM_DOCS_BUCKET)
        .upload(path, bytes, { contentType: "application/pdf", upsert: true });
      if (error) throw new Error(`upload_failed: ${error.message}`);
    },
    setPdf: (id, path, sha256) => rpc("platform_doc_set_pdf", { p_doc: id, p_path: path, p_sha256: sha256 }),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const auth = await verifyCronSecret(admin, req.headers.get("x-cron-secret") ?? "", "platform_invoicing");
  if (!auth.ok) return json({ error: auth.error }, auth.status);

  try {
    const result = await runPlatformInvoicing(makeDeps(admin, Date.now() + BUDGET_MS));
    const summary = {
      degraded: result.degraded,
      reason: result.reason ?? null,
      environment: result.environment,
      checks: result.checks,
      processed: result.processed.length,
      outcomes: result.processed.reduce<Record<string, number>>((m, p) => ((m[p.outcome] = (m[p.outcome] ?? 0) + 1), m), {}),
      pdfs: result.pdfs,
      errors: result.errors.slice(0, 20),
    };
    console.log(JSON.stringify({ fn: "platform_invoicing", ...summary }));
    if (result.processed.length > 0 || result.pdfs > 0 || Object.keys(result.checks).length > 0) {
      await writeEdgeAudit(
        admin,
        edgeAuditRow({
          edge: "platform_invoicing",
          actorUserId: null,
          tenantId: null,
          entityType: "platform_document",
          entityId: null,
          action: "platform_invoicing_run",
          after: summary,
        }),
      );
    }
    return json(result);
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    console.error("platform_invoicing:", msg);
    return json({ ok: false, error: "run_failed", detail: msg }, 500);
  }
});
