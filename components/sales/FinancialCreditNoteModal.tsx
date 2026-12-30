"use client";

// Nota de crédito por importe (PLT-53 · H168, ADR-254): importe libre o % de
// la factura, con o sin factura asociada, sin tocar stock. Acredita en la
// cuenta corriente del cliente y, con ARCA, encola la NC. La base valida todo
// (plan, permiso, PIN, tope); esto sólo arma el pedido y explica.
import { useEffect, useMemo, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Segmented } from "@/components/ui/Segmented";
import { useToast } from "@/components/ui/Toast";
import { formatCurrency } from "@/lib/utils/format";
import { financialCreditErrorMessage, resolveCreditAmount } from "@/lib/sales/financialCreditNote";
import { useCreateFinancialCreditNote } from "@/modules/sales/creditNote";

export interface FinancialCreditTarget {
  customerId: string;
  customerName?: string | null;
  /** Factura asociada (venta). Sin venta, la NC no tiene comprobante asociado. */
  sale?: { id: string; number: number | string; total: number } | null;
}

function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function FinancialCreditNoteModal({
  target,
  onOpenChange,
}: {
  target: FinancialCreditTarget | null;
  onOpenChange: (o: boolean) => void;
}) {
  const { toast } = useToast();
  const create = useCreateFinancialCreditNote();
  const [mode, setMode] = useState<"amount" | "pct">("amount");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  // Una clave por apertura: un doble click o un reintento no hace dos NC.
  const [key, setKey] = useState(newKey);

  useEffect(() => {
    if (!target) return;
    setMode("amount");
    setValue("");
    setReason("");
    setKey(newKey());
  }, [target]);

  const sale = target?.sale ?? null;
  const num = Number(String(value).replace(",", "."));
  const resolved = useMemo(
    () =>
      resolveCreditAmount({
        amount: mode === "amount" && value !== "" ? num : null,
        pct: mode === "pct" && value !== "" ? num : null,
        saleTotal: sale ? sale.total : null,
      }),
    [mode, value, num, sale],
  );
  const valid = resolved.ok && reason.trim().length >= 3;

  async function submit() {
    if (!target || !resolved.ok) return;
    try {
      const r = await create.mutateAsync({
        customerId: target.customerId,
        saleId: sale?.id ?? null,
        amount: resolved.amount,
        pct: mode === "pct" ? num : null,
        reason: reason.trim(),
        idempotencyKey: key,
      });
      toast({
        title: `Nota de crédito por ${formatCurrency(r.amount)}`,
        description: r.fiscal_document_id
          ? "Acreditada en la cuenta corriente. El comprobante quedó en la cola de ARCA."
          : "Acreditada en la cuenta corriente.",
        variant: "success",
      });
      onOpenChange(false);
    } catch (e) {
      toast({ title: "No se pudo registrar", description: financialCreditErrorMessage(e), variant: "error" });
    }
  }

  return (
    <Modal open={target !== null} onOpenChange={onOpenChange} title="Nota de crédito por importe" className="max-w-md">
      {target && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {sale
              ? `Sobre la venta ${sale.number} (${formatCurrency(sale.total)}). No mueve stock: el crédito queda en la cuenta corriente`
              : "Sin factura asociada. No mueve stock: el crédito queda en la cuenta corriente"}
            {target.customerName ? ` de ${target.customerName}` : " del cliente"} y, con facturación electrónica, sale
            la nota de crédito.
          </p>
          {sale && (
            <Segmented
              value={mode}
              onChange={setMode}
              options={[
                { value: "amount", label: "Importe" },
                { value: "pct", label: "% de la factura" },
              ]}
            />
          )}
          <Input
            label={mode === "pct" ? "Porcentaje" : "Importe"}
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            max={mode === "pct" ? "100" : undefined}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            hint={mode === "pct" && resolved.ok ? `Son ${formatCurrency(resolved.amount)}.` : undefined}
          />
          <Input
            label="Motivo"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            hint="Queda en la nota y en la auditoría."
          />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Cancelar
            </Button>
            <Button loading={create.isPending} disabled={!valid} onClick={submit}>
              Emitir nota de crédito
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
