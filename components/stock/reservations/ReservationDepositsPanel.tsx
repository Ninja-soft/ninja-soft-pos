"use client";

// Señas de una reserva en Reservas (PRD-14 · ADR-304). Muestra lo cobrado y
// lo retenido; el dueño o el encargado la devuelven (sale de SU caja, con
// motivo) o la dan por perdida (sólo con la reserva cancelada o vencida, con
// motivo). Devolver o perder no se gatea por plan: la plata del cliente se
// respeta aunque el plan baje (ADR-299). Sin conexión no se opera.

import { useState } from "react";
import { HandCoins, Printer, Undo2, XCircle } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { formatCurrency } from "@/lib/utils/format";
import {
  RESERVATION_DEPOSIT_METHODS,
  RESERVATION_DEPOSIT_STATUS_LABEL,
  reservationDepositAvailable,
  reservationDepositErrorMessage,
  reservationDepositLeft,
  type ReservationDeposit,
  type ReservationDepositStatus,
} from "@/lib/stock/reservationDeposits";
import { useReservationDepositMutations } from "@/modules/stock/reservationDeposits";

const TONE: Record<ReservationDepositStatus, BadgeTone> = {
  held: "info",
  applied: "success",
  refunded: "neutral",
  forfeited: "warning",
};

type Action = { id: string; kind: "refund" | "forfeit" } | null;

export function ReservationDepositsPanel({
  reservationNumber,
  reservationOpen,
  deposits,
  canManage,
  offline,
  onPrint,
}: {
  reservationNumber: number;
  /** Reservada o preparada y sin vencer. */
  reservationOpen: boolean;
  deposits: ReservationDeposit[];
  canManage: boolean;
  offline: boolean;
  onPrint?: () => void;
}) {
  const { toast } = useToast();
  const m = useReservationDepositMutations();
  const [action, setAction] = useState<Action>(null);
  const [reason, setReason] = useState("");
  if (deposits.length === 0) return null;
  const held = reservationDepositAvailable(deposits);

  async function confirm() {
    if (!action) return;
    try {
      if (action.kind === "refund") {
        const r = await m.refund.mutateAsync({ depositId: action.id, reason });
        toast({ title: `Seña devuelta: ${formatCurrency(Number(r?.refunded ?? 0))}`, description: `Reserva #${reservationNumber}. Salió de tu caja.`, variant: "success" });
      } else {
        const r = await m.forfeit.mutateAsync({ depositId: action.id, reason });
        toast({ title: `Seña dada por perdida: ${formatCurrency(Number(r?.forfeited ?? 0))}`, description: `Reserva #${reservationNumber}.`, variant: "success" });
      }
      setAction(null);
      setReason("");
    } catch (e) {
      toast({
        title: action.kind === "refund" ? "No se pudo devolver la seña" : "No se pudo dar por perdida",
        description: reservationDepositErrorMessage(e),
        variant: "error",
      });
    }
  }

  return (
    <div className="mt-3 space-y-2 rounded-lg bg-muted/50 p-3 text-sm" data-testid={`reservation-deposits-${reservationNumber}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2 font-semibold">
          <HandCoins size={15} aria-hidden /> Seña
        </span>
        <span className="text-xs text-muted-foreground">
          {held > 0
            ? reservationOpen
              ? `Retenida ${formatCurrency(held)}: se descuenta al cobrar el saldo`
              : `Retenida ${formatCurrency(held)}: devolvela o dala por perdida`
            : "Sin seña retenida"}
        </span>
      </div>
      <ul className="space-y-2">
        {deposits.map((d) => {
          const left = reservationDepositLeft(d);
          const method = RESERVATION_DEPOSIT_METHODS.find((x) => x.value === d.method)?.label ?? d.method;
          const reasonText = d.refund_reason || d.forfeit_reason;
          return (
            <li key={d.id} className="space-y-2 border-t border-border pt-2 first:border-t-0 first:pt-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="tabular-nums">
                  {formatCurrency(Number(d.amount))} · {method}
                  {d.reference ? ` · ${d.reference}` : ""}
                </span>
                <Badge tone={TONE[d.status]}>{RESERVATION_DEPOSIT_STATUS_LABEL[d.status]}</Badge>
              </div>
              {reasonText && <p className="text-xs text-muted-foreground">Motivo: {reasonText}</p>}
              {canManage && d.status === "held" && left > 0 && action?.id !== d.id && (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" disabled={offline} onClick={() => setAction({ id: d.id, kind: "refund" })}>
                    <Undo2 size={14} aria-hidden /> Devolver {formatCurrency(left)}
                  </Button>
                  {!reservationOpen && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-danger"
                      disabled={offline}
                      onClick={() => setAction({ id: d.id, kind: "forfeit" })}
                    >
                      <XCircle size={14} aria-hidden /> Dar por perdida
                    </Button>
                  )}
                </div>
              )}
              {action?.id === d.id && (
                <div className="space-y-2">
                  <Input
                    label={action.kind === "refund" ? "Motivo de la devolución" : "Motivo para darla por perdida"}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={300}
                    autoFocus
                    hint={
                      action.kind === "refund"
                        ? `Sale de tu caja por ${method.toLowerCase()}.`
                        : "La plata ya está en la caja: no se mueve."
                    }
                  />
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setAction(null)}>
                      Volver
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={reason.trim().length < 3 || offline}
                      loading={m.refund.isPending || m.forfeit.isPending}
                      onClick={confirm}
                    >
                      {action.kind === "refund" ? "Devolver seña" : "Dar por perdida"}
                    </Button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {offline && <p className="text-xs text-warning">Sin conexión no se devuelven ni se pierden señas.</p>}
      {onPrint && (
        <Button size="sm" variant="ghost" onClick={onPrint}>
          <Printer size={14} aria-hidden /> Comprobante de seña
        </Button>
      )}
    </div>
  );
}
