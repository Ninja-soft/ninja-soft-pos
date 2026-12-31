"use client";

// FIS-012 / FIS-012b (ADR-288): botón "Nota de débito" del detalle de la venta.
// Sólo aparece con el flag `arca_debit_notes` prendido para el negocio (apagado
// por defecto, mientras carga también), para dueño o encargado con plan de
// facturación y una factura aprobada. La base exige lo mismo.
import { FilePlus2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { DEBIT_NOTE_FLAG, debitInvoiceFor, type DebitDocLike } from "@/lib/arca/debitNote";
import { useTenantFlag } from "@/modules/saas/flags";

interface Props<T extends DebitDocLike> {
  /** Dueño o encargado y plan con facturación (lo decide quien lo usa). */
  allowed: boolean;
  docs: ReadonlyArray<T>;
  saleStatus: string | null | undefined;
  onOpen: (invoice: T) => void;
}

export function DebitNoteButton<T extends DebitDocLike>({ allowed, docs, saleStatus, onOpen }: Props<T>) {
  const flag = useTenantFlag(DEBIT_NOTE_FLAG);
  const inv = allowed && flag === true ? debitInvoiceFor(docs, saleStatus) : null;
  if (!inv) return null;
  return (
    <Button
      size="sm"
      variant="secondary"
      className="no-print mt-2"
      title="Recargo o interés sobre esta factura (nota de débito asociada)"
      onClick={() => onOpen(inv)}
    >
      <FilePlus2 size={15} /> Nota de débito
    </Button>
  );
}
