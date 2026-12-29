"use client";

// =============================================================================
// Comprobantes de plataforma en el panel interno (FIS-050 · ADR-251): la
// pestaña Comprobantes de la ficha del negocio (tenantId) y la vista
// Comprobantes de Cobranzas (tenantId = null, con el nombre del negocio).
//   · Estado de cada factura, NC y ND (FIS-048), con el último error.
//   · Reintentar un rechazado o un "requiere acción", con motivo (lo valida
//     internal_platform_doc_retry; operan Cobranzas, admin y super_admin).
//   · Descargar el PDF con una URL firmada de 10 minutos.
//   · Mientras NinjaSoft no tenga CUIT: "Facturación pendiente" y los
//     comprobantes no fiscales de FIS-053.
// =============================================================================

import { useState } from "react";
import Link from "next/link";
import type { Route } from "next";
import { CircleAlert, Download, FileText, ReceiptText, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { EmptyState } from "@/components/ui/EmptyState";
import { SectionHeader } from "@/components/ui/PageHeader";
import { Segmented } from "@/components/ui/Segmented";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toast";
import { ReasonDialog } from "@/components/internal/ReasonDialog";
import { billingErrorMessage, formatCents, formatDay } from "@/lib/billing/ledger";
import { useBillingAccess } from "@/modules/billing/ledger";
import {
  NON_FISCAL_STATUS_LABEL,
  NON_FISCAL_STATUS_TONE,
  canDownloadPlatformDoc,
  canRetryPlatformDoc,
  issuingNotice,
  platformDocStatusLabel,
  platformDocStatusTone,
  platformDocTitle,
} from "@/lib/billing/platformDocumentsUi";
import {
  platformDocumentPdfUrl,
  useInternalPlatformDocuments,
  useRetryPlatformDocument,
  type StaffPlatformDocument,
} from "@/modules/billing/platformDocuments";

type Filter = "all" | "review" | "approved";

const REVIEW = new Set(["rejected", "requires_action"]);

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" }) : "";
}

export function PlatformDocumentsPanel({ tenantId, canOperate }: { tenantId: string | null; canOperate: boolean }) {
  const { toast } = useToast();
  const [filter, setFilter] = useState<Filter>("all");
  const [retrying, setRetrying] = useState<StaffPlatformDocument | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const { data, isLoading, error } = useInternalPlatformDocuments(tenantId);
  const retry = useRetryPlatformDocument();
  const showTenant = tenantId === null;

  if (error) {
    return (
      <Callout tone="warning" icon={CircleAlert} title="No se pudieron cargar los comprobantes">
        {billingErrorMessage(error)}
      </Callout>
    );
  }
  if (isLoading || !data) return <Skeleton className="h-40 rounded-xl" />;

  const notice = issuingNotice(data.issuing);
  const reviewCount = (data.counts.rejected ?? 0) + (data.counts.requires_action ?? 0);
  const rows = data.documents.filter((d) =>
    filter === "review" ? REVIEW.has(d.status) : filter === "approved" ? d.status === "approved" : true,
  );

  async function download(d: StaffPlatformDocument) {
    if (!d.pdf_path) return;
    setDownloading(d.id);
    try {
      const url = await platformDocumentPdfUrl(d.pdf_path);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (e) {
      toast({ title: "No se pudo bajar el PDF", description: billingErrorMessage(e), variant: "error" });
    } finally {
      setDownloading(null);
    }
  }

  return (
    <div className="space-y-6">
      {notice.tone && (
        <Callout tone={notice.tone} icon={ReceiptText} title={notice.title}>
          {notice.body}
        </Callout>
      )}

      <section aria-labelledby={`pd-fiscal-${tenantId ?? "all"}`}>
        <SectionHeader
          title={<span id={`pd-fiscal-${tenantId ?? "all"}`}>Comprobantes fiscales</span>}
          icon={ReceiptText}
          description="Facturas, notas de crédito y notas de débito de NinjaSoft al negocio, con su estado en ARCA."
        />
        {data.documents.length > 0 && (
          <div className="mt-3">
            <Segmented<Filter>
              aria-label="Filtro de comprobantes"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: "Todos" },
                { value: "review", label: reviewCount > 0 ? `Para revisar (${reviewCount})` : "Para revisar" },
                { value: "approved", label: "Aprobados" },
              ]}
            />
          </div>
        )}

        {rows.length === 0 ? (
          <div className="mt-3 rounded-xl border border-border bg-card">
            <EmptyState
              compact
              icon={ReceiptText}
              title={data.documents.length === 0 ? "Todavía no hay comprobantes fiscales" : "Nada en este filtro"}
              description={
                data.documents.length === 0
                  ? data.issuing.has_cuit
                    ? "Cuando se encole la factura de un cargo aparece acá, con su estado."
                    : "Sin CUIT de NinjaSoft no se emite ninguno. Los cobros y los avisos siguen igual."
                  : "Probá con otro filtro."
              }
            />
          </div>
        ) : (
          <ul className="mt-3 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {rows.map((d) => (
              <li key={d.id} className="flex flex-col gap-3 px-4 py-4 lg:flex-row lg:items-center" data-testid="platform-doc-row">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-medium">{platformDocTitle(d)}</span>
                    <Badge tone={platformDocStatusTone(d.status)}>{platformDocStatusLabel(d.status)}</Badge>
                    {d.environment === "homologacion" && <Badge tone="neutral">Homologación</Badge>}
                    {d.dead_letter_at && <Badge tone="danger">Reintentos agotados</Badge>}
                    {showTenant && (
                      <Link href={`/internal/tenants/${d.tenant_id}?tab=comprobantes` as Route} className="truncate text-sm hover:underline">
                        {d.tenant_name ?? "Negocio"}
                      </Link>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    <span className="font-medium tabular-nums text-foreground">{formatCents(d.total_cents)}</span>
                    {d.issue_date ? ` · emitido el ${formatDay(d.issue_date)}` : ` · creado ${when(d.created_at)}`}
                    {d.service_from && d.service_to ? ` · servicio del ${formatDay(d.service_from)} al ${formatDay(d.service_to)}` : ""}
                    {d.cae ? ` · CAE ${d.cae}` : ""}
                    {d.attempts > 0 && d.status !== "approved" ? ` · ${d.attempts} ${d.attempts === 1 ? "intento" : "intentos"}` : ""}
                  </p>
                  {d.last_error && d.status !== "approved" && (
                    <p className="mt-1 break-words text-xs text-danger">
                      {d.last_error_code ? `${d.last_error_code}: ` : ""}
                      {d.last_error}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canDownloadPlatformDoc(d, true) && (
                    <Button variant="secondary" size="sm" loading={downloading === d.id} onClick={() => download(d)}>
                      <Download size={15} aria-hidden /> PDF
                    </Button>
                  )}
                  {canOperate && canRetryPlatformDoc(d.status) && (
                    <Button size="sm" onClick={() => setRetrying(d)}>
                      <RotateCcw size={15} aria-hidden /> Reintentar
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby={`pd-nonfiscal-${tenantId ?? "all"}`}>
        <SectionHeader
          title={<span id={`pd-nonfiscal-${tenantId ?? "all"}`}>Comprobantes no fiscales</span>}
          icon={FileText}
          description="Lo que la facturación automática manda por email mientras no hay factura con CAE: no es válido como factura."
        />
        {data.non_fiscal.length === 0 ? (
          <div className="mt-3 rounded-xl border border-border bg-card">
            <EmptyState
              compact
              icon={FileText}
              title="Sin comprobantes no fiscales"
              description="Aparecen cuando la facturación automática está prendida y entra un pago o un cargo."
            />
          </div>
        ) : (
          <ul className="mt-3 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {data.non_fiscal.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm">
                <span className="font-medium">{a.source === "payment" ? "Pago" : "Cargo"}</span>
                <Badge tone={NON_FISCAL_STATUS_TONE[a.status] ?? "neutral"}>{NON_FISCAL_STATUS_LABEL[a.status] ?? a.status}</Badge>
                {showTenant && (
                  <Link href={`/internal/tenants/${a.tenant_id}?tab=comprobantes` as Route} className="truncate hover:underline">
                    {a.tenant_name ?? "Negocio"}
                  </Link>
                )}
                <span className="tabular-nums">{formatCents(a.amount_cents)}</span>
                <span className="text-xs text-muted-foreground">
                  {a.sent_at ? `enviado ${when(a.sent_at)}` : `programado ${when(a.scheduled_at)}`}
                  {a.last_error ? ` · ${a.last_error}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <ReasonDialog
        open={retrying !== null}
        onOpenChange={(o) => !o && setRetrying(null)}
        title={`Reintentar ${retrying ? platformDocTitle(retrying) : ""}`}
        description="Vuelve a la cola de emisión con los intentos en cero. Corregí antes lo que causó el error (datos del negocio, certificado o punto de venta)."
        confirmLabel="Reintentar"
        loading={retry.isPending}
        onConfirm={async (reason) => {
          if (!retrying) return;
          try {
            await retry.mutateAsync({ id: retrying.id, reason });
            toast({ title: "Comprobante en la cola de emisión", variant: "success" });
            setRetrying(null);
          } catch (e) {
            toast({ title: "No se pudo reintentar", description: billingErrorMessage(e), variant: "error" });
          }
        }}
      />
    </div>
  );
}
PlatformDocumentsPanel.displayName = "PlatformDocumentsPanel";

/** Pestaña Comprobantes de la ficha del negocio: opera quien puede operar cobranzas. */
export function TenantPlatformDocumentsTab({ tenantId }: { tenantId: string }) {
  const { data: access } = useBillingAccess();
  return <PlatformDocumentsPanel tenantId={tenantId} canOperate={Boolean(access?.can_operate)} />;
}
TenantPlatformDocumentsTab.displayName = "TenantPlatformDocumentsTab";
