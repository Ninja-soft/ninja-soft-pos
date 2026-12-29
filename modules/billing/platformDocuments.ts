"use client";

// =============================================================================
// Comprobantes de plataforma (FIS-050 · ADR-251): hooks sobre las RPC de
// 20270207180000_fis050_platform_documents_screens y el bucket privado
// platform-documents. El front nunca escribe platform_documents: el reintento
// es internal_platform_doc_retry (staff de Cobranzas, con motivo) y el PDF se
// baja con una URL firmada de 10 minutos.
// =============================================================================

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import type { PlatformDocKind, PlatformDocLetter, PlatformDocStatus, PlatformEnvironment } from "@/lib/billing/platformDocuments";
import { PDF_URL_TTL_SECONDS, type ChecklistEntry, type IssuingState } from "@/lib/billing/platformDocumentsUi";

type RpcClient = {
  rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
};

async function call<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  const client = createClient() as unknown as RpcClient;
  const { data, error } = await client.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export const PLATFORM_DOCS_BUCKET = "platform-documents";

export interface StaffPlatformDocument {
  id: string;
  tenant_id: string;
  tenant_name: string | null;
  kind: PlatformDocKind;
  letter: PlatformDocLetter | null;
  cbte_tipo: number | null;
  pto_vta: number | null;
  cbte_nro: number | null;
  environment: PlatformEnvironment | null;
  issue_date: string | null;
  service_from: string | null;
  service_to: string | null;
  total_cents: number;
  status: PlatformDocStatus;
  attempts: number;
  last_error_code: string | null;
  last_error: string | null;
  dead_letter_at: string | null;
  cae: string | null;
  cae_vto: string | null;
  approved_at: string | null;
  pdf_path: string | null;
  email_status: "not_sent" | "queued" | "sent" | "failed";
  assoc_document_id: string | null;
  reason: string | null;
  created_at: string;
}

export interface NonFiscalDocument {
  id: string;
  tenant_id: string;
  tenant_name: string | null;
  source: "payment" | "charge";
  status: string;
  amount_cents: number;
  scheduled_at: string;
  sent_at: string | null;
  emails: number;
  last_error: string | null;
}

export interface StaffPlatformDocumentsView {
  issuing: IssuingState;
  counts: Partial<Record<PlatformDocStatus, number>>;
  documents: StaffPlatformDocument[];
  non_fiscal: NonFiscalDocument[];
}

export interface IssuerChecklistView {
  issuing: IssuingState;
  environments: { environment: PlatformEnvironment; ok: boolean; items: ChecklistEntry[] }[];
}

export interface MyPlatformDocument {
  id: string;
  kind: PlatformDocKind;
  letter: PlatformDocLetter | null;
  pto_vta: number | null;
  cbte_nro: number | null;
  issue_date: string | null;
  service_from: string | null;
  service_to: string | null;
  total_cents: number;
  cae: string | null;
  cae_vto: string | null;
  pdf_path: string | null;
}

export interface MyPlatformDocumentsView {
  issuing: boolean;
  documents: MyPlatformDocument[];
}

const KEY = ["platform-documents"] as const;

/** Staff de Cobranzas: comprobantes de un negocio (tenantId) o de toda la plataforma (null). */
export function useInternalPlatformDocuments(tenantId: string | null, status: PlatformDocStatus | null = null) {
  return useQuery({
    queryKey: [...KEY, "internal", tenantId, status],
    queryFn: () =>
      call<StaffPlatformDocumentsView>("internal_platform_documents", { p_tenant: tenantId, p_status: status, p_limit: 200 }),
    retry: false,
  });
}

export function useIssuerChecklist() {
  return useQuery({
    queryKey: [...KEY, "checklist"],
    queryFn: () => call<IssuerChecklistView>("internal_platform_issuer_checklist"),
    retry: false,
  });
}

export function useRetryPlatformDocument() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; reason: string }) =>
      call<{ id: string; status: PlatformDocStatus }>("internal_platform_doc_retry", { p_doc: v.id, p_reason: v.reason }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** Dueño o encargada: sus facturas aprobadas y si NinjaSoft ya emite. */
export function useMyPlatformDocuments() {
  return useQuery({
    queryKey: [...KEY, "mine"],
    queryFn: () => call<MyPlatformDocumentsView>("my_platform_documents"),
    retry: false,
  });
}

/** URL firmada de 10 minutos del PDF (staff o dueño; la policy del bucket decide). */
export async function platformDocumentPdfUrl(path: string, filename?: string): Promise<string> {
  const supabase = createClient();
  const { data, error } = await supabase.storage
    .from(PLATFORM_DOCS_BUCKET)
    .createSignedUrl(path, PDF_URL_TTL_SECONDS, filename ? { download: filename } : undefined);
  if (error || !data?.signedUrl) throw new Error(error?.message ?? "pdf_url_failed");
  return data.signedUrl;
}
