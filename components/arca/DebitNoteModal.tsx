"use client";

// Nota de débito del negocio (FIS-012 · ADR-288): recargo o interés sobre la
// factura aprobada de una venta. Sale con la letra de la factura, asociada a
// ella (CbtesAsoc) y con sus mismas alícuotas. La base valida todo (dueño o
// encargado, plan, factura, sucursal) y audita; esto arma el pedido y explica.
import { useEffect, useMemo, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Segmented } from "@/components/ui/Segmented";
import { useToast } from "@/components/ui/Toast";
import { formatCurrency } from "@/lib/utils/format";
import { arcaErrorMessage } from "@/lib/arca/labels";
import { DEBIT_KIND_LABEL, debitReason, debitTipoFor, validateDebitNote, type DebitKind } from "@/lib/arca/debitNote";
import { CBTE_LABEL } from "@/supabase/functions/_shared/arca/comprobante";
import { useArcaMutations } from "@/modules/arca/hooks";

export interface DebitNoteTarget {
  sale: { id: string; number: number | string; total: number };
  invoice: { id: string; cbte_tipo: number | null; cbte_letter?: string | null; label: string };
}

function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function DebitNoteModal({
  target,
  onOpenChange,
}: {
  target: DebitNoteTarget | null;
  onOpenChange: (o: boolean) => void;
}) {
  const { toast } = useToast();
  const m = useArcaMutations();
  const [kind, setKind] = useState<DebitKind>("recargo");
  const [amount, setAmount] = useState("");
  const [detail, setDetail] = useState("");
  const [touched, setTouched] = useState(false);
  // Una clave por apertura: un doble click o un reintento no hace dos notas.
  const [key, setKey] = useState(newKey);

  useEffect(() => {
    if (!target) return;
    setKind("recargo");
    setAmount("");
    setDetail("");
    setTouched(false);
    setKey(newKey());
  }, [target]);

  const v = useMemo(() => validateDebitNote({ amount, detail }), [amount, detail]);
  const tipo = target ? debitTipoFor(target.invoice) : null;
  const tipoLabel = (tipo != null && CBTE_LABEL[tipo]) || "Nota de débito";

  async function submit() {
    setTouched(true);
    if (!target || !v.ok) return;
    try {
      const r = await m.enqueueDebitNote.mutateAsync({
        saleId: target.sale.id,
        amount: v.amount,
        reason: debitReason(kind, detail),
        idempotencyKey: key,
      });
      toast({
        title: `${tipoLabel} por ${formatCurrency(r.amount)}`,
        description: "Quedó en la cola de ARCA, asociada a la factura.",
        variant: "success",
      });
      onOpenChange(false);
    } catch (e) {
      toast({ title: "No se pudo hacer la nota de débito", description: arcaErrorMessage(e), variant: "error" });
    }
  }

  return (
    <Modal open={target !== null} onOpenChange={onOpenChange} title="Nota de débito" className="max-w-md">
      {target && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {`${tipoLabel} sobre la ${target.invoice.label} de la venta ${target.sale.number} (${formatCurrency(target.sale.total)}). `}
            El importe se reparte con las mismas alícuotas de IVA que la factura. No mueve stock ni la cuenta
            corriente.
          </p>
          <Segmented
            value={kind}
            onChange={setKind}
            aria-label="Tipo de nota de débito"
            options={(Object.keys(DEBIT_KIND_LABEL) as DebitKind[]).map((k) => ({ value: k, label: DEBIT_KIND_LABEL[k] }))}
          />
          <Input
            label="Importe"
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            hint="Con IVA incluido."
          />
          <Input
            label="Motivo"
            value={detail}
            onChange={(e) => setDetail(e.target.value)}
            maxLength={480}
            placeholder={kind === "interes" ? "Ej.: interés por pago fuera de término" : "Ej.: recargo por pago con tarjeta"}
            hint="Queda en el comprobante y en la auditoría."
          />
          {touched && !v.ok && (
            <p role="alert" className="text-sm text-danger">
              {v.error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Cancelar
            </Button>
            <Button loading={m.enqueueDebitNote.isPending} disabled={!v.ok} onClick={submit}>
              Emitir nota de débito
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
DebitNoteModal.displayName = "DebitNoteModal";
