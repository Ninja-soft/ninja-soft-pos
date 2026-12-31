"use client";

import { useState } from "react";
import { startOfDay, subDays } from "date-fns";
import { BarChart3, Download } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { DateRangePicker, type DateRange } from "@/components/ui/DateRangePicker";
import { useToast } from "@/components/ui/Toast";
import { promotionsApi, type PromotionPerfReport } from "@/modules/promotions/api";
import { exportXlsx } from "@/lib/utils/xlsx";
import { formatCurrency } from "@/lib/utils/format";
import { NoData } from "@/components/ui/NoData";

// F9 · H56 — Reporte de performance de promociones. Para el período elegido,
// muestra cuánto descuento otorgó cada promo, en cuántas ventas se usó y la
// facturación de esas ventas. Read-only; export XLSX.
// PRD-03 (ADR-284): margen por promo (neto de las líneas alcanzadas − costo
// guardado en la venta) y cobertura de costo. Las promos de regalo muestran lo
// regalado y su costo. El margen sólo llega con el permiso reports.costs.
export function PromotionPerfModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [range, setRange] = useState<DateRange | undefined>(() => ({
    from: startOfDay(subDays(new Date(), 29)),
    to: startOfDay(new Date()),
  }));
  const [report, setReport] = useState<PromotionPerfReport | null>(null);
  const [loading, setLoading] = useState(false);

  function rangeIso() {
    const from = startOfDay(range?.from ?? new Date());
    const to = startOfDay(range?.to ?? range?.from ?? new Date());
    to.setDate(to.getDate() + 1); // inclusivo del día "hasta"
    return { fromISO: from.toISOString(), toISO: to.toISOString() };
  }

  async function run() {
    setLoading(true);
    setReport(null);
    try {
      const { fromISO, toISO } = rangeIso();
      setReport(await promotionsApi.performance(fromISO, toISO));
    } catch (e) {
      toast({
        title: "No se pudo cargar el reporte",
        description: e instanceof Error ? e.message : undefined,
        variant: "error",
      });
    } finally {
      setLoading(false);
    }
  }

  async function downloadXlsx() {
    if (!report) return;
    try {
      await exportXlsx("rendimiento-promociones", [
        {
          name: "Promociones",
          title: "Rendimiento de promociones",
          columns: [
            { header: "Promoción", key: "promo", type: "text", width: 32 },
            { header: "Ventas", key: "count", type: "number" },
            { header: "Descuento otorgado", key: "discount", type: "money", width: 18 },
            { header: "Facturación", key: "sold", type: "money", width: 16 },
            { header: "% sobre vendido", key: "pct", type: "number" },
            { header: "Regalado (valor de lista)", key: "gifts", type: "money", width: 20 },
            ...(report.costs_visible
              ? ([
                  { header: "Costo", key: "cost", type: "money", width: 16 },
                  { header: "Margen", key: "margin", type: "money", width: 16 },
                  { header: "% margen", key: "margin_pct", type: "number" },
                  { header: "Cobertura de costo %", key: "coverage", type: "number", width: 18 },
                  { header: "Costo aproximado", key: "approx", type: "text", width: 16 },
                ] as const)
              : []),
          ],
          rows: report.rows.map((r) => ({
            promo: r.promo_name,
            count: r.count,
            discount: r.total_discount,
            sold: r.total_sold,
            pct: r.total_sold > 0 ? Math.round((r.total_discount / r.total_sold) * 1000) / 10 : 0,
            gifts: r.gifts_value ?? 0,
            cost: r.cost ?? null,
            margin: r.margin ?? null,
            margin_pct: r.margin_pct ?? null,
            coverage: r.cost_coverage ?? null,
            approx: r.approx ? "Sí" : "",
          })),
          totals: {
            count: report.count,
            discount: report.total_discount,
            sold: report.total_sold,
            gifts: report.gifts_value ?? 0,
            ...(report.costs_visible
              ? { cost: report.total_cost ?? 0, margin: report.total_margin ?? 0 }
              : {}),
          },
        },
      ]);
    } catch (e) {
      toast({
        title: "No se pudo exportar",
        description: e instanceof Error ? e.message : undefined,
        variant: "error",
      });
    }
  }

  const showCosts = Boolean(report?.costs_visible);
  const notes = report ? perfNotes(report) : [];

  const totalPct =
    report && report.total_sold > 0
      ? (report.total_discount / report.total_sold) * 100
      : null;

  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Rendimiento de promociones"
      className="max-w-2xl"
    >
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Cuánto descuento otorgó cada promoción en el período, en cuántas ventas
          se aplicó y cuánto te dejó: el <strong>margen</strong> es lo cobrado en
          los productos con promo (sin IVA) menos su costo. En las promos de{" "}
          <strong>regalo</strong> se ve lo regalado y lo que te costó.
        </p>

        <div className="flex flex-wrap items-end gap-2">
          <DateRangePicker value={range} onChange={setRange} />
          <Button onClick={run} loading={loading}>
            <BarChart3 size={16} /> Ver
          </Button>
          {report && report.rows.length > 0 && (
            <Button variant="secondary" onClick={downloadXlsx}>
              <Download size={16} /> Exportar XLSX
            </Button>
          )}
        </div>

        {report && (
          <>
            <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/20 p-4 sm:grid-cols-3 [&>*]:min-w-0">
              <Metric label="Ventas con promo" value={String(report.count)} />
              <Metric
                label="Descuento total"
                value={formatCurrency(report.total_discount)}
                accent
              />
              <Metric
                label="Sobre lo vendido"
                value={totalPct != null ? `${totalPct.toFixed(1)}%` : <NoData />}
              />
              {showCosts && (
                <>
                  <Metric
                    label="Margen de las promos"
                    value={report.total_margin != null ? formatCurrency(report.total_margin) : <NoData />}
                  />
                  <Metric
                    label="% de margen"
                    value={report.margin_pct != null ? `${report.margin_pct.toFixed(1)}%` : <NoData />}
                  />
                </>
              )}
            </div>

            {notes.length > 0 && (
              <ul className="space-y-1 text-xs text-muted-foreground">
                {notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}

            {report.rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No se aplicaron promociones en el período elegido.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                      <th className="px-3 py-2 font-medium">Promoción</th>
                      <th className="px-3 py-2 text-right font-medium">Ventas</th>
                      <th className="px-3 py-2 text-right font-medium">Descuento</th>
                      <th className="px-3 py-2 text-right font-medium">Facturación</th>
                      {showCosts && (
                        <>
                          <th className="px-3 py-2 text-right font-medium">Margen</th>
                          <th className="px-3 py-2 text-right font-medium">Cobertura</th>
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {report.rows.map((r) => (
                      <tr key={r.promo_id} className="border-b border-border last:border-0">
                        <td className="px-3 py-2 font-medium text-foreground">{r.promo_name}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{r.count}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ninja-flameSoft">
                          {formatCurrency(r.total_discount)}
                          {r.kind === "gift" && (
                            <div className="text-[11px] font-normal text-muted-foreground">regalado</div>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">
                          {formatCurrency(r.total_sold)}
                        </td>
                        {showCosts && (
                          <>
                            <td
                              className={`px-3 py-2 text-right tabular-nums ${r.margin != null && r.margin < 0 ? "text-danger" : ""}`}
                            >
                              {r.margin != null ? formatCurrency(r.margin) : <NoData />}
                              {r.margin_pct != null && (
                                <div className="text-[11px] text-muted-foreground">
                                  {r.margin_pct.toFixed(1)}%
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {r.cost_coverage != null ? `${r.cost_coverage.toFixed(0)}%` : <NoData />}
                              {r.approx && (
                                <div className="text-[11px] text-muted-foreground">aprox.</div>
                              )}
                            </td>
                          </>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        <div className="flex justify-end">
          <Button variant="ghost" onClick={onClose}>
            Cerrar
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// Avisos del margen (mismo criterio que Reportes › Gestión, ADR-174).
function perfNotes(r: PromotionPerfReport): string[] {
  const notes: string[] = [];
  if (!r.costs_visible) {
    notes.push("El margen y el costo sólo los ve quien tiene el permiso «Ver costos y márgenes».");
    return notes;
  }
  if (r.cost_coverage != null && r.cost_coverage < 95) {
    notes.push(
      `Sólo el ${r.cost_coverage.toLocaleString("es-AR")} % de los productos con promo tiene costo cargado: el margen se calcula sobre esos.`,
    );
  }
  if (r.approx) notes.push("Las ventas anteriores al 20/10/2026 usan el costo de ese día (aproximado).");
  return notes;
}

function Metric({
  label,
  value,
  accent,
}: {
  label: string;
  value: React.ReactNode;
  accent?: boolean;
}) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div
        className={`font-price text-lg font-bold tabular-nums ${accent ? "text-ninja-flameSoft" : "text-foreground"}`}
      >
        {value}
      </div>
    </div>
  );
}
