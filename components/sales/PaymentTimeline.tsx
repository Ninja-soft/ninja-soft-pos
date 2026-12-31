"use client";

// Trazabilidad por transacción (PAY-16, ADR-292): estado central de PAY-15
// (payment_transactions_v) y la línea de tiempo del cobro: intent creado,
// avisos del procesador (webhook_events), aprobación, venta, reintegros,
// disputas y conciliación. Sólo lectura, para dueño / encargado (la vista no
// le devuelve filas al cajero). Renderiza SÓLO los campos de TxEvent
// (lista blanca, ver lib/payments/txTimeline.ts).
import { Badge } from "@/components/ui/Badge";
import { formatCurrency } from "@/lib/utils/format";
import { cn } from "@/lib/utils/cn";
import { txStateMeta, type TxEvent, type TxTone } from "@/lib/payments/txTimeline";
import type { TxTrace } from "@/modules/sales/paymentTrace";

const time = (iso: string) =>
  new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

const DOT: Record<TxTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  info: "bg-info",
  neutral: "bg-muted-foreground/50",
};

/** Pastilla del estado central (PAY-15). */
export function TxStateBadge({ state }: { state: string | null | undefined }) {
  const meta = txStateMeta(state);
  if (!meta) return null;
  return (
    <Badge tone={meta.tone} title={meta.hint}>
      {meta.label}
    </Badge>
  );
}

export function PaymentTimeline({ trace, className }: { trace: TxTrace; className?: string }) {
  const { tx } = trace;
  const events: TxEvent[] = trace.events;
  const partialRefund = tx.refunded > 0 && tx.state !== "reversada";
  return (
    <section aria-label="Trazabilidad del cobro" className={cn("px-3 py-3", className)}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-[11px] uppercase tracking-wide text-muted-foreground">Trazabilidad</span>
        <TxStateBadge state={tx.state} />
        {partialRefund && (
          <span className="text-xs text-muted-foreground">Reintegrado {formatCurrency(tx.refunded)}</span>
        )}
      </div>
      {events.length === 0 ? (
        <p className="text-sm text-muted-foreground">Sin eventos registrados para este cobro.</p>
      ) : (
        <ol className="relative space-y-2 pl-4 text-sm">
          <span aria-hidden className="absolute bottom-1 left-[3px] top-1 w-px bg-border" />
          {events.map((e) => (
            <li key={e.key} className="relative" data-kind={e.kind}>
              <span aria-hidden className={cn("absolute -left-4 top-1.5 h-[7px] w-[7px] rounded-full", DOT[e.tone])} />
              <div className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1">{e.label}</span>
                <time dateTime={e.at} className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {time(e.at)}
                </time>
              </div>
              {e.detail && <p className="break-words text-xs text-muted-foreground">{e.detail}</p>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
