"use client";

import { useState } from "react";
import { Ban, Printer, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { wantsStatusQuery } from "@/lib/print/bridgeDriver";
import { PRINT_DOC_LABELS, type PrintJob } from "@/lib/print/queue";

// Indicador de la cola de impresión en el POS (HW-03): aparece sólo si hay
// trabajos ESC/POS que fallaron. Abre la lista con Reimprimir, Cancelar e
// "Imprimir por el navegador" (respaldo cuando la impresora o el puente no
// responden). Presentacional: las acciones las conecta PrintQueueHost.

export function PrintQueueIndicator({
  failed,
  onRetry,
  onCancel,
  onWebPrint,
}: {
  failed: PrintJob[];
  onRetry: (id: string) => void;
  onCancel: (id: string) => void;
  /** Imprime el trabajo por el diálogo del navegador (no se ofrece para ZPL). */
  onWebPrint: (job: PrintJob) => void;
}) {
  const [open, setOpen] = useState(false);
  if (failed.length === 0) return null;
  const n = failed.length;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="no-print fixed bottom-4 left-4 z-40 inline-flex items-center gap-2 rounded-full border border-danger/40 bg-card px-3 py-2 text-sm font-medium text-danger shadow-lg hover:bg-danger/10"
        aria-label={`${n} ${n === 1 ? "impresión fallida" : "impresiones fallidas"}`}
      >
        <Printer size={16} aria-hidden />
        <span className="grid h-5 min-w-5 place-items-center rounded-full bg-danger px-1.5 text-xs font-bold text-white">
          {n}
        </span>
        <span className="hidden sm:inline">{n === 1 ? "No se imprimió" : "No se imprimieron"}</span>
      </button>
      <Modal
        open={open}
        onOpenChange={setOpen}
        title="Impresiones que fallaron"
        description="La venta ya quedó registrada. Reintentá cuando la impresora o el puente local estén listos, o imprimí por el navegador."
      >
        <ul className="divide-y divide-border">
          {failed.map((j) => (
            <li key={j.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{j.label}</div>
                <div className="text-xs text-muted-foreground">
                  {PRINT_DOC_LABELS[j.doc]} · {j.attempts} {j.attempts === 1 ? "intento" : "intentos"}
                  {j.lastError ? ` · ${j.lastError}` : ""}
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                <Button size="sm" variant="secondary" onClick={() => onRetry(j.id)}>
                  <RotateCcw size={14} /> Reimprimir
                </Button>
                {wantsStatusQuery(j.doc) && (
                  <Button size="sm" variant="secondary" onClick={() => onWebPrint(j)}>
                    <Printer size={14} /> Imprimir por el navegador
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => onCancel(j.id)}>
                  <Ban size={14} /> Cancelar
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </Modal>
    </>
  );
}
