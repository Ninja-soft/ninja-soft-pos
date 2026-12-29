"use client";

// Cobro contra entrega en la parada (PLT-60 · H171): monto (lo pendiente por
// defecto) y medio. Se guarda en la cola del teléfono con su id: sin señal se
// manda después y el mismo id nunca cobra dos veces.

import { useEffect, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { cn } from "@/lib/utils/cn";
import {
  COLLECT_METHODS,
  COLLECT_METHOD_LABEL,
  collectAmountError,
  moneyLabel,
  type CollectMethod,
} from "@/lib/logistics/collections";

export interface CollectResult {
  amount: number;
  method: CollectMethod;
}

export function CollectSheet({
  open,
  title,
  pending,
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  pending: number;
  onClose: () => void;
  onConfirm: (r: CollectResult) => Promise<void> | void;
}) {
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<CollectMethod>("cash");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setAmount(String(pending));
    setMethod("cash");
  }, [open, pending]);

  const value = Number(amount.replace(/\./g, "").replace(",", "."));
  const error = collectAmountError(value, pending);

  async function confirm() {
    if (error) return;
    setSaving(true);
    try {
      await onConfirm({ amount: Math.round(value * 100) / 100, method });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && !saving && onClose()}
      title={`Cobrar ${moneyLabel(pending)}`}
      description={title}
      footer={
        <Button
          className="h-12 w-full text-base"
          onClick={confirm}
          disabled={Boolean(error)}
          loading={saving}
        >
          Guardar el cobro
        </Button>
      }
    >
      <div className="space-y-5">
        <Input
          label="Monto cobrado"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          error={amount ? (error ?? undefined) : undefined}
          hint={`Pendiente: ${moneyLabel(pending)}`}
        />
        <div
          className="grid grid-cols-2 gap-2"
          role="radiogroup"
          aria-label="Medio"
        >
          {COLLECT_METHODS.map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={method === m}
              onClick={() => setMethod(m)}
              className={cn(
                "flex min-h-12 items-center justify-center rounded-lg px-3 py-2 text-sm font-medium transition",
                method === m
                  ? "bg-ninja-flame/15 text-ninja-flameSoft"
                  : "bg-muted/50 hover:bg-muted",
              )}
            >
              {COLLECT_METHOD_LABEL[m]}
            </button>
          ))}
        </div>
        {method === "cash" && (
          <p className="text-xs text-muted-foreground">
            El efectivo queda a rendir hasta que el encargado rinda la hoja.
          </p>
        )}
      </div>
    </Modal>
  );
}
CollectSheet.displayName = "CollectSheet";
