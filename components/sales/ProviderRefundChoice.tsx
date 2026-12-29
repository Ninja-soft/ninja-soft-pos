"use client";

import { Wallet } from "lucide-react";
import { Input } from "@/components/ui/Input";
import { cn } from "@/lib/utils/cn";
import { formatCurrency } from "@/lib/utils/format";
import type { RefundChoice } from "@/lib/payments/refundProviders";

export interface ProviderRefundStepProps {
  available: boolean;
  /** Por qué no se ofrecen algunos medios (o ninguno). */
  reasons: string[];
  on: boolean;
  choices: RefundChoice[];
  choice: RefundChoice | null;
  amountStr: string;
  max: number;
  amount: number;
  rest: number;
  needsPin: boolean;
  onToggle: (v: boolean) => void;
  onPayment: (id: string) => void;
  onAmount: (v: string) => void;
}

const choiceLabel = (c: RefundChoice) =>
  c.provider.key === "mercadopago"
    ? `Mercado Pago ${c.payment.provider_key === "mercadopago_point" ? "Point" : "QR o link"}`
    : c.provider.label;

// H21h · PAY-20: reintegro por el medio original (Mercado Pago, Talo, Ualá Bis
// o dLocal Go) al medio con el que pagó el cliente. Lo que no va por ahí sale
// por efectivo o vale. Ualá Bis y dLocal Go sólo devuelven el cobro completo.
export function ProviderRefundChoice({ mp }: { mp: ProviderRefundStepProps }) {
  const reasons =
    mp.reasons.length > 0 ? (
      <div className="space-y-1.5">
        {mp.reasons.map((r) => (
          <p
            key={r}
            className="rounded-xl border border-dashed border-border px-3.5 py-3 text-xs text-muted-foreground"
          >
            <Wallet size={13} className="mr-1.5 inline align-[-2px]" />
            {r}
          </p>
        ))}
      </div>
    ) : null;
  if (!mp.available || !mp.choice) return reasons;
  const p = mp.choice.provider;
  const single = new Set(mp.choices.map((c) => c.provider.key)).size === 1;
  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={() => mp.onToggle(!mp.on)}
        className={cn(
          "flex w-full items-start gap-3 rounded-xl border p-3.5 text-left transition-colors",
          mp.on ? "choice-on choice-check" : "border-border hover:bg-muted/40",
        )}
      >
        <span
          className={cn(
            "grid h-9 w-9 shrink-0 place-items-center rounded-lg",
            mp.on ? "bg-ninja-flame/20 text-ninja-flameSoft" : "bg-muted text-muted-foreground",
          )}
        >
          <Wallet size={18} />
        </span>
        <span>
          <span className="block text-sm font-semibold">
            {single ? `Reintegrar por ${p.label}` : "Reintegrar por el medio de pago original"}
          </span>
          <span className="block text-xs text-muted-foreground">
            {p.destination} {p.partial ? `Hasta ${formatCurrency(mp.max)}.` : `El cobro completo: ${formatCurrency(mp.max)}.`}
            {mp.needsPin ? " Pide PIN de supervisor." : ""}
          </span>
        </span>
      </button>

      {mp.on && (
        <div className="space-y-3 rounded-xl bg-muted/30 p-3.5">
          {mp.choices.length > 1 && (
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-muted-foreground">Cobro a reintegrar</span>
              <select
                value={mp.choice.payment.payment_id}
                onChange={(e) => mp.onPayment(e.target.value)}
                className="h-10 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-ninja-flameSoft focus:ring-2 focus:ring-ninja-flameSoft/20"
              >
                {mp.choices.map((c) => (
                  <option key={c.payment.payment_id} value={c.payment.payment_id} className="bg-popover text-popover-foreground">
                    {choiceLabel(c)} · cobrado {formatCurrency(c.payment.paid)} · disponible{" "}
                    {formatCurrency(c.payment.refundable)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {p.partial ? (
            <Input
              label={`Monto a reintegrar por ${p.label}`}
              inputMode="decimal"
              value={mp.amountStr}
              onChange={(e) => mp.onAmount(e.target.value)}
              className="h-10"
            />
          ) : (
            <p className="text-xs text-muted-foreground">
              {p.label} sólo devuelve el cobro completo: no se puede reintegrar una parte.
            </p>
          )}
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">Por {p.label}</span>
            <span className="font-semibold tabular-nums">{formatCurrency(mp.amount)}</span>
          </div>
          {mp.rest > 0.009 && (
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">El resto, por el medio de abajo</span>
              <span className="font-semibold tabular-nums">{formatCurrency(mp.rest)}</span>
            </div>
          )}
        </div>
      )}
      {reasons}
    </div>
  );
}
ProviderRefundChoice.displayName = "ProviderRefundChoice";
