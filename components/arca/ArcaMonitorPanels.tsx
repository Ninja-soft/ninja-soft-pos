"use client";

import { useMemo, useState } from "react";
import { Hash, RefreshCw, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { EmptyState } from "@/components/ui/EmptyState";
import { Select } from "@/components/ui/Select";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { humanError } from "@/supabase/functions/_shared/arca/errors";
import { CBTE_LABEL } from "@/supabase/functions/_shared/arca/comprobante";
import { ENV_SHORT, arcaErrorMessage } from "@/lib/arca/labels";
import { BATCH_RETRY_MAX, approvalRate, formatLatency, seriesLight } from "@/lib/arca/monitor";
import type { ArcaStoreRow, FiscalDocument, MonitorScope, MonitorStats, SeriesCheck } from "@/modules/arca/api";
import { useArcaMutations } from "@/modules/arca/hooks";
import { Dot, fmtDateTime } from "./shared";

// Monitor fiscal (FIS-010 · ADR-283): filtro por sucursal y PV, métricas de
// 24 h, numeración por serie con "Chequear ahora" y reproceso en lote.

const ALL = "all";
const pvLabel = (n: number) => `PV ${String(n).padStart(4, "0")}`;
const tipoLabel = (t: number) => CBTE_LABEL[t] ?? `Tipo ${t}`;

export function MonitorFilters({
  stores,
  pos,
  scope,
  onChange,
}: {
  stores: ArcaStoreRow[];
  pos: number[];
  scope: MonitorScope;
  onChange: (s: MonitorScope) => void;
}) {
  if (stores.length < 2 && pos.length < 2) return null;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {stores.length > 1 && (
        <Select
          label="Sucursal"
          value={scope.storeId ?? ALL}
          onChange={(v) => onChange({ storeId: v === ALL ? null : v, ptoVta: null })}
          options={[{ value: ALL, label: "Todas las sucursales" }, ...stores.map((s) => ({ value: s.id, label: s.name }))]}
        />
      )}
      {pos.length > 1 && (
        <Select
          label="Punto de venta"
          value={scope.ptoVta != null ? String(scope.ptoVta) : ALL}
          onChange={(v) => onChange({ ...scope, ptoVta: v === ALL ? null : Number(v) })}
          options={[{ value: ALL, label: "Todos los puntos de venta" }, ...pos.map((n) => ({ value: String(n), label: pvLabel(n) }))]}
        />
      )}
    </div>
  );
}
MonitorFilters.displayName = "MonitorFilters";

function Metric({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="min-w-0 bg-card p-4">
      <p className="truncate text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 text-lg font-semibold">{value}</p>
      {sub && <p className="text-xs text-muted-foreground">{sub}</p>}
    </div>
  );
}

export function StatsPanel({ stats, loading, failed }: { stats: MonitorStats | undefined; loading: boolean; failed: boolean }) {
  const rate = stats ? approvalRate(stats.approved, stats.rejected) : null;
  const p95 = formatLatency(stats?.p95_ms);
  return (
    <section aria-label="Últimas 24 horas" className="space-y-2">
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Últimas 24 horas</p>
      {loading ? (
        <SpinnerBlock className="py-6" />
      ) : failed || !stats ? (
        <p className="rounded-md bg-muted p-4 text-sm text-muted-foreground">No pudimos cargar las métricas. Probá de nuevo en un rato.</p>
      ) : (
        <div className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-border bg-border lg:grid-cols-4">
          <Metric label="Aprobadas" value={stats.approved} />
          <Metric label="Rechazadas" value={stats.rejected} sub={stats.dead_letter > 0 ? `${stats.dead_letter} sin reintentos` : undefined} />
          <Metric label="Aprobación" value={rate != null ? `${rate} %` : "Sin datos"} sub={`${stats.attempts} intentos`} />
          <Metric label="Demora de ARCA" value={p95 ?? "Sin datos"} sub={p95 ? "95 de cada 100 tardan menos" : undefined} />
        </div>
      )}
    </section>
  );
}
StatsPanel.displayName = "StatsPanel";

export function SeriesPanel({
  series,
  loading,
  stats,
  canWrite,
}: {
  series: SeriesCheck[];
  loading: boolean;
  stats: MonitorStats | undefined;
  canWrite: boolean;
}) {
  const { toast } = useToast();
  const m = useArcaMutations();
  const [checking, setChecking] = useState<string | null>(null);
  const byKey = useMemo(() => {
    const out = new Map<string, MonitorStats["by_series"][number]>();
    for (const s of stats?.by_series ?? []) out.set(`${s.environment}:${s.pto_vta}:${s.cbte_tipo}`, s);
    return out;
  }, [stats]);

  const check = async (c: SeriesCheck) => {
    setChecking(c.id);
    try {
      const r = await m.chequearSerie.mutateAsync({ env: c.environment, ptoVta: c.pto_vta, cbteTipo: c.cbte_tipo });
      const st = r.status;
      if (!r.ok || !st) throw new Error(r.error ?? "No pudimos chequear");
      if (st === "busy") {
        toast({ title: "Hay una factura en camino", description: "Probá de nuevo en un par de minutos." });
      } else if (st === "ok") {
        toast({ title: "Coincide con ARCA", variant: "success" });
      } else if (st === "error") {
        toast({ title: "No pudimos consultar a ARCA", description: r.message ?? undefined, variant: "error" });
      } else {
        toast({ title: "La numeración no coincide con ARCA", description: "Mirá el detalle en la tarjeta.", variant: "error" });
      }
    } catch (e) {
      toast({ title: "No pudimos chequear", description: arcaErrorMessage(e), variant: "error" });
    } finally {
      setChecking(null);
    }
  };

  return (
    <section aria-label="Numeración" className="rounded-md border border-border bg-card">
      <p className="flex items-center gap-2 border-b border-border px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        <Hash size={14} aria-hidden /> Numeración
      </p>
      {loading ? (
        <SpinnerBlock className="py-6" />
      ) : series.length === 0 ? (
        <EmptyState
          compact
          icon={Hash}
          title="Acá vas a ver la numeración de cada punto de venta"
          description="NinjaSoft la compara con ARCA cada 6 horas, después de la primera factura aprobada."
        />
      ) : (
        <ul className="divide-y divide-border text-sm">
          {series.map((c) => {
            const l = seriesLight(c);
            const st = byKey.get(`${c.environment}:${c.pto_vta}:${c.cbte_tipo}`);
            return (
              <li key={c.id} className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-0.5">
                  <p className="flex flex-wrap items-center gap-2">
                    <Dot tone={l.tone} />
                    <span className="font-medium">
                      {pvLabel(c.pto_vta)} · {tipoLabel(c.cbte_tipo)}
                    </span>
                    <Badge tone={l.tone}>{l.label}</Badge>
                    <Badge tone="neutral">{ENV_SHORT[c.environment]}</Badge>
                  </p>
                  <p className="break-words text-muted-foreground">{l.hint}</p>
                  <p className="text-xs text-muted-foreground">
                    Chequeado {fmtDateTime(c.checked_at)}
                    {st ? ` · 24 h: ${st.approved} aprobadas, ${st.rejected} rechazadas` : ""}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  className="w-full shrink-0 sm:w-auto"
                  onClick={() => check(c)}
                  loading={checking === c.id}
                  disabled={!canWrite || (checking != null && checking !== c.id)}
                  aria-label={`Chequear ahora ${pvLabel(c.pto_vta)} ${tipoLabel(c.cbte_tipo)}`}
                >
                  <RefreshCw size={14} /> Chequear ahora
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
SeriesPanel.displayName = "SeriesPanel";

export function DeadLetterPanel({
  docs,
  canWrite,
  label,
}: {
  docs: FiscalDocument[];
  canWrite: boolean;
  label: (d: FiscalDocument) => string;
}) {
  const { toast } = useToast();
  const m = useArcaMutations();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  if (docs.length === 0) return null;

  const visible = docs.slice(0, BATCH_RETRY_MAX);
  const chosen = visible.filter((d) => selected.has(d.id));
  const all = chosen.length === visible.length;
  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const run = async () => {
    try {
      const r = await m.retryBatch.mutateAsync(chosen.map((d) => d.id));
      setSelected(new Set());
      const extra = [
        r.blocked > 0 ? `${r.blocked} siguen esperando un dato` : null,
        r.failed > 0 ? `${r.failed} no se pudieron reprocesar` : null,
      ].filter(Boolean);
      toast({
        title: r.queued > 0 ? `${r.queued} vuelven a la cola` : "Ninguno volvió a la cola",
        description: extra.length ? extra.join(" · ") : undefined,
        variant: r.queued > 0 && r.failed === 0 ? "success" : "error",
      });
    } catch (e) {
      toast({ title: "No se pudo reprocesar", description: arcaErrorMessage(e), variant: "error" });
    }
  };

  return (
    <section aria-label="Sin reintentos" className="rounded-md border border-border bg-card">
      <div className="flex flex-col gap-2 border-b border-border px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
        <label className="flex items-center gap-2 py-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <Checkbox
            checked={all ? true : chosen.length > 0 ? "indeterminate" : false}
            onCheckedChange={() => setSelected(all ? new Set() : new Set(visible.map((d) => d.id)))}
            disabled={!canWrite}
            aria-label="Elegir todos"
          />
          Sin reintentos ({docs.length})
        </label>
        <Button size="sm" className="w-full sm:w-auto" onClick={run} loading={m.retryBatch.isPending} disabled={!canWrite || chosen.length === 0}>
          <RotateCcw size={14} /> Reprocesar{chosen.length ? ` (${chosen.length})` : ""}
        </Button>
      </div>
      <ul className="divide-y divide-border text-sm">
        {visible.map((d) => {
          const h = d.last_error_code ? humanError(d.last_error_code, d.last_error_msg) : null;
          return (
            <li key={d.id}>
              <label className="flex cursor-pointer items-start gap-3 px-3 py-2.5 hover:bg-muted/50">
                <Checkbox
                  className="mt-0.5"
                  checked={selected.has(d.id)}
                  onCheckedChange={(on) => toggle(d.id, on)}
                  disabled={!canWrite}
                  aria-label={`Elegir ${label(d)}`}
                />
                <span className="min-w-0">
                  <span className="font-medium">{label(d)}</span>{" "}
                  <span className="text-muted-foreground">· {fmtDateTime(d.created_at)} · {ENV_SHORT[d.environment]}</span>
                  {h && <span className="block truncate text-muted-foreground">{h.title}</span>}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {docs.length > BATCH_RETRY_MAX && (
        <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          Se reprocesan hasta {BATCH_RETRY_MAX} por vez.
        </p>
      )}
    </section>
  );
}
DeadLetterPanel.displayName = "DeadLetterPanel";
