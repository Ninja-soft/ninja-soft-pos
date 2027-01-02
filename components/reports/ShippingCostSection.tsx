"use client";

import { useState } from "react";
import { Download, Lock } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { TableWrap } from "@/components/ui/Table";
import { Spinner } from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { useFeature } from "@/modules/saas/gating";
import { useRolePermissions } from "@/lib/permissions/useRole";
import { useShippingCostReport } from "@/modules/shipping/hooks";
import { shippingErrorMessage } from "@/lib/shipping/form";
import { shippingCostSheet, shippingCostTotals } from "@/lib/shipping/costReport";
import { formatCurrency } from "@/lib/utils/format";
import { cn } from "@/lib/utils/cn";

// Reporte de costo de envío (LOG-06 · ADR-326): lo cobrado al cliente (renglón
// "Envío" de la venta) contra lo que cobró la logística (costo de la
// cotización guardada), por logística y sucursal. Sólo datos guardados: no
// llama a ningún carrier. Dueño o encargado, con la feature `envios`.

export function ShippingCostSection({
  fromISO,
  toISO,
  storeId,
  periodLabel,
  fileTag,
}: {
  fromISO: string;
  toISO: string;
  storeId: string | null;
  /** Período y alcance para el subtítulo del XLSX. */
  periodLabel?: string;
  /** Sufijo del nombre del archivo (período, sucursal). */
  fileTag?: string;
}) {
  const enabled = useFeature("envios");
  const { role } = useRolePermissions();
  const isManager = role === "owner" || role === "manager";
  const report = useShippingCostReport(fromISO, toISO, storeId, enabled === true && isManager);
  const { toast } = useToast();
  const [exporting, setExporting] = useState(false);

  if (role && !isManager) return null;

  if (enabled === false) {
    return (
      <section className="rounded-lg border border-border bg-card p-4 sm:p-5 lg:col-span-2">
        <h3 className="text-base font-semibold">Costo de envío</h3>
        <p className="mt-1 flex items-center gap-2 text-sm text-muted-foreground">
          <Lock size={14} aria-hidden /> Disponible con Envíos, desde el plan Pro: cuánto cobraste de envío y cuánto te
          cobró cada logística.
        </p>
      </section>
    );
  }

  const rows = report.data ?? [];
  const t = shippingCostTotals(rows);

  async function exportar() {
    if (rows.length === 0) return;
    setExporting(true);
    try {
      const { exportXlsx } = await import("@/lib/utils/xlsx");
      await exportXlsx(`costo-envio${fileTag ? `-${fileTag}` : ""}`, [shippingCostSheet(rows, periodLabel)]);
    } catch (e) {
      toast({ title: e instanceof Error ? e.message : "No se pudo exportar", variant: "error" });
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="rounded-lg border border-border bg-card p-4 sm:p-5 lg:col-span-2" aria-labelledby="ship-cost-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id="ship-cost-title" className="text-base font-semibold">
            Costo de envío
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {rows.length === 0
              ? "Sin envíos en el período."
              : `${t.shipments} envío${t.shipments === 1 ? "" : "s"}. Cobraste ${formatCurrency(t.charged)} de envío y las logísticas cobraron ${formatCurrency(
                  t.carrier_cost,
                )}. Diferencia ${formatCurrency(t.difference)}.`}
          </p>
          {(t.without_charge > 0 || t.without_cost > 0) && (
            <p className="mt-1 text-xs text-warning">
              {[
                t.without_charge > 0 &&
                  `${t.without_charge === 1 ? "Un envío no tiene" : `${t.without_charge} envíos no tienen`} cobro de envío en la venta`,
                t.without_cost > 0 &&
                  `${t.without_cost === 1 ? "un envío no tiene" : `${t.without_cost} envíos no tienen`} costo guardado de la logística`,
              ]
                .filter(Boolean)
                .join("; ")}
              : se cuentan en 0.
            </p>
          )}
        </div>
        <Button variant="secondary" size="sm" onClick={exportar} disabled={rows.length === 0 || exporting}>
          {exporting ? <Spinner size={14} /> : <Download size={14} />} Exportar XLSX
        </Button>
      </div>

      {report.isLoading ? (
        <div className="grid place-items-center py-8">
          <Spinner size={20} />
        </div>
      ) : report.error ? (
        <p className="mt-4 text-sm text-muted-foreground">{shippingErrorMessage(report.error)}</p>
      ) : rows.length > 0 ? (
        <TableWrap className="mt-4">
          <table className="w-full min-w-[640px] text-sm tabular-nums">
            <thead className="text-left text-xs text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-3 py-2 font-medium">Logística</th>
                <th className="px-3 py-2 text-right font-medium">Envíos</th>
                <th className="px-3 py-2 text-right font-medium">Cobrado al cliente</th>
                <th className="px-3 py-2 text-right font-medium">Cobró la logística</th>
                <th className="px-3 py-2 text-right font-medium">Diferencia</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.store_id}|${r.provider_key ?? ""}`} className="border-b border-border last:border-0">
                  <td className="px-3 py-2">
                    <div className="font-medium">{r.provider_name}</div>
                    <div className="text-xs text-muted-foreground">{r.store_name}</div>
                  </td>
                  <td className="px-3 py-2 text-right">{r.shipments}</td>
                  <td className="px-3 py-2 text-right">{formatCurrency(r.charged)}</td>
                  <td className="px-3 py-2 text-right">{formatCurrency(r.carrier_cost)}</td>
                  <td className={cn("px-3 py-2 text-right font-medium", r.difference < 0 && "text-danger")}>
                    {formatCurrency(r.difference)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : null}

      <p className="mt-3 text-xs text-muted-foreground">
        Lo cobrado sale del renglón Envío de cada venta; lo de la logística, del costo de la cotización guardada en el envío.
        Sin borradores, cotizados, cancelados ni con error.
      </p>
    </section>
  );
}
ShippingCostSection.displayName = "ShippingCostSection";
