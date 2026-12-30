"use client";

import { CloudOff } from "lucide-react";
import { Callout } from "@/components/ui/Callout";
import { offlinePeriodNote, offlinePeriodSummary, offlineSaleDates, offlineShiftNote, type OfflineDatedSale } from "@/lib/sales/offlineDate";
import { useOfflineInPeriod } from "@/modules/reports/hooks";
import { useShiftOfflineEarlier } from "@/modules/pos/offline/hooks";
import { cn } from "@/lib/utils/cn";

/**
 * PRD-70 (ADR-261): avisos de la fecha de las ventas offline. Los números
 * salen siempre por la fecha de registro (sincronización); esto sólo explica
 * cuándo la hora real cae en otro día, período o turno. No cambia nada.
 */

/** Marca en la fila / detalle de una venta offline sincronizada. */
export function OfflineSaleDateMark({ sale, className }: { sale: OfflineDatedSale; className?: string }) {
  const d = offlineSaleDates(sale);
  if (!d) return null;
  return (
    <p className={cn("inline-flex items-center gap-1.5 text-xs text-muted-foreground", className)} title={d.hint}>
      <CloudOff size={13} aria-hidden className="shrink-0" />
      <span>{d.label}</span>
    </p>
  );
}

/** Aviso del reporte por período. */
export function OfflinePeriodNotice({
  fromISO,
  toISO,
  storeId,
  className,
}: {
  fromISO: string;
  toISO: string;
  storeId: string | null;
  className?: string;
}) {
  const { data } = useOfflineInPeriod(fromISO, toISO, storeId);
  const text = data ? offlinePeriodNote(offlinePeriodSummary(data, fromISO, toISO)) : null;
  if (!text) return null;
  return (
    <Callout tone="info" icon={CloudOff} title={text.title} className={className}>
      <p>{text.body}</p>
    </Callout>
  );
}

/** Aviso del Z: ventas del turno vendidas offline antes de su apertura. */
export function OfflineShiftEarlierNotice({ shiftId, openedAt }: { shiftId: string | null; openedAt: string | null }) {
  const { data } = useShiftOfflineEarlier(shiftId, openedAt);
  const text = offlineShiftNote(data ?? 0);
  if (!text) return null;
  return (
    <Callout tone="info" icon={CloudOff} title={text.title}>
      <p>{text.body}</p>
    </Callout>
  );
}
