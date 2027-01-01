"use client";

import { useEffect, useState } from "react";
import { Gift } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { formatCurrency, formatInt } from "@/lib/utils/format";
import { loyaltyErrorMessage, loyaltyRedeemAmount, loyaltyRedeemProblem } from "@/lib/loyalty/points";
import type { PointsBalance, RedeemResult } from "@/modules/loyalty/api";
import { useRedeemPoints } from "@/modules/loyalty/hooks";

const newKey = () => crypto.randomUUID();

// Canje de puntos a saldo a favor (PRD-07 · ADR-298). Lo usan el POS ("Canjear
// y usar como saldo") y la ficha del cliente. El servidor valida saldo,
// mínimo, plan y rol; acá sólo se avisa antes. Una clave de idempotencia por
// intento: si la red se corta y se reintenta, no se canjea dos veces.
export function RedeemPointsModal({
  open,
  onOpenChange,
  customer,
  balance,
  ctaLabel = "Canjear",
  onRedeemed,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  customer: { id: string; name: string };
  balance: PointsBalance;
  ctaLabel?: string;
  onRedeemed?: (r: RedeemResult) => void;
}) {
  const { toast } = useToast();
  const redeem = useRedeemPoints();
  const program = balance.program;
  const pointValue = program?.point_value ?? 1;
  const minRedeem = program?.min_redeem_points ?? 1;
  const available = balance.available;
  const [raw, setRaw] = useState("");
  const [key, setKey] = useState(newKey);

  useEffect(() => {
    if (open) {
      setRaw(available > 0 ? String(available) : "");
      setKey(newKey());
    }
  }, [open, available]);

  const points = raw.trim() === "" ? 0 : Number(raw);
  const problem = loyaltyRedeemProblem({
    points,
    available,
    minRedeem,
    programActive: Boolean(program?.is_active),
  });
  const amount = loyaltyRedeemAmount(points, pointValue);
  const showProblem = raw.trim() !== "" && problem !== null;

  async function submit() {
    if (problem) return;
    try {
      const r = await redeem.mutateAsync({ customerId: customer.id, points, clientRequestId: key });
      toast({ title: `Canje hecho: ${formatCurrency(r.amount)} de saldo a favor`, variant: "success" });
      onRedeemed?.(r);
      onOpenChange(false);
    } catch (e) {
      toast({ title: loyaltyErrorMessage(e, "No se pudo canjear los puntos."), variant: "error" });
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Canjear puntos"
      description={`Los puntos de ${customer.name} pasan a saldo a favor para pagar esta u otra compra.`}
      className="sm:max-w-sm"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button loading={redeem.isPending} disabled={problem !== null} onClick={submit}>
            <Gift size={16} aria-hidden /> {ctaLabel}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <dl className="grid grid-cols-2 gap-3 text-sm">
          <div className="rounded-lg bg-muted/40 px-3 py-2">
            <dt className="text-xs text-muted-foreground">Disponibles</dt>
            <dd className="font-price text-lg font-semibold tabular-nums" data-testid="redeem-available">
              {formatInt(available)}
            </dd>
          </div>
          <div className="rounded-lg bg-muted/40 px-3 py-2">
            <dt className="text-xs text-muted-foreground">Valor del punto</dt>
            <dd className="font-price text-lg font-semibold tabular-nums">{formatCurrency(pointValue)}</dd>
          </div>
        </dl>

        <Input
          label="Puntos a canjear"
          type="number"
          inputMode="numeric"
          min={minRedeem}
          max={available}
          step={1}
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
          }}
          error={showProblem ? loyaltyErrorMessage(problem) : undefined}
          hint={minRedeem > 1 ? `Canje mínimo: ${formatInt(minRedeem)} puntos.` : undefined}
          autoFocus
        />

        <div className="flex items-center justify-between rounded-lg bg-success/10 px-3 py-2.5 text-sm">
          <span className="text-muted-foreground">Saldo a favor que se acredita</span>
          <span className="font-price text-lg font-semibold tabular-nums text-foreground" data-testid="redeem-amount">
            {formatCurrency(problem ? 0 : amount)}
          </span>
        </div>
      </div>
    </Modal>
  );
}
