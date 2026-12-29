"use client";

// =============================================================================
// "Mi suscripción > Facturas" (FIS-050 · ADR-251): las facturas, notas de
// crédito y notas de débito que NinjaSoft le emitió al negocio, con CAE y el
// PDF (URL firmada de 10 minutos). Dueño y encargada; sólo los aprobados de
// producción (my_platform_documents y la policy del bucket lo validan).
// Mientras NinjaSoft no emite: "Facturación pendiente" y dónde están los
// comprobantes no fiscales.
// =============================================================================

import { useState } from "react";
import { Download, FileText, ReceiptText } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { EmptyState } from "@/components/ui/EmptyState";
import { SectionHeader } from "@/components/ui/PageHeader";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toast";
import { billingErrorMessage, formatCents, formatDay } from "@/lib/billing/ledger";
import { canDownloadPlatformDoc, platformDocTitle } from "@/lib/billing/platformDocumentsUi";
import { platformDocumentPdfUrl, useMyPlatformDocuments, type MyPlatformDocument } from "@/modules/billing/platformDocuments";

function fileName(d: MyPlatformDocument): string {
  return `${platformDocTitle(d).replace(/[^\w-]+/g, "-")}.pdf`;
}

export function PlatformInvoicesCard() {
  const { data, isLoading, error } = useMyPlatformDocuments();
  const { toast } = useToast();
  const [downloading, setDownloading] = useState<string | null>(null);

  // Sin la migración aplicada (o sin permiso) no mostramos nada.
  if (error) return null;

  async function download(d: MyPlatformDocument) {
    if (!d.pdf_path) return;
    setDownloading(d.id);
    try {
      const url = await platformDocumentPdfUrl(d.pdf_path, fileName(d));
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (e) {
      toast({ title: "No se pudo bajar la factura", description: billingErrorMessage(e), variant: "error" });
    } finally {
      setDownloading(null);
    }
  }

  return (
    <section>
      <SectionHeader
        title="Facturas"
        icon={ReceiptText}
        description="Mi suscripción: las facturas que te emitió NinjaSoft, con su CAE. Precios con IVA incluido."
      />
      <div className="mt-3 space-y-3">
        {isLoading || !data ? (
          <Skeleton className="h-32 rounded-xl" />
        ) : (
          <>
            {!data.issuing && (
              <Callout tone="info" icon={ReceiptText} title="Facturación pendiente: NinjaSoft todavía no emite facturas">
                Cuando empecemos a facturar vas a ver acá cada factura para descargar. Mientras tanto, tus cargos y pagos están en
                Estado de cuenta y los comprobantes no fiscales te llegan por email.
              </Callout>
            )}
            {data.documents.length === 0 ? (
              <div className="rounded-xl border border-border bg-card">
                <EmptyState
                  compact
                  icon={FileText}
                  title="Todavía no tenés facturas"
                  description={data.issuing ? "La factura de cada cuota aparece acá cuando ARCA la aprueba." : "Aparecen acá cuando NinjaSoft empiece a facturar."}
                />
              </div>
            ) : (
              <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {data.documents.map((d) => (
                  <li key={d.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center" data-testid="my-platform-doc">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">{platformDocTitle(d)}</p>
                      <p className="text-xs text-muted-foreground">
                        {formatDay(d.issue_date)}
                        {d.service_from && d.service_to ? ` · servicio del ${formatDay(d.service_from)} al ${formatDay(d.service_to)}` : ""}
                        {d.cae ? ` · CAE ${d.cae}` : ""}
                      </p>
                    </div>
                    <span className="text-sm font-semibold tabular-nums">{formatCents(d.total_cents)}</span>
                    {canDownloadPlatformDoc({ status: "approved", pdf_path: d.pdf_path }, false) ? (
                      <Button variant="secondary" size="sm" loading={downloading === d.id} onClick={() => download(d)}>
                        <Download size={15} aria-hidden /> Descargar
                      </Button>
                    ) : (
                      <span className="text-xs text-muted-foreground">PDF en preparación</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
PlatformInvoicesCard.displayName = "PlatformInvoicesCard";
