"use client";

import { useCallback, useMemo } from "react";
import { useToast } from "@/components/ui/Toast";
import { usePrinters } from "@/modules/config/hooks";
import { usePrintQueue, usePrinterDriver } from "@/lib/print/usePrintQueue";
import { PrintDriverError, wantsStatusQuery } from "@/lib/print/bridgeDriver";
import { decodeEscpos } from "@/lib/print/escpos";
import { fromBase64, type PrintDriver, type PrintJob } from "@/lib/print/queue";
import { printTextLines } from "@/lib/print/webPrint";
import { PrintQueueIndicator } from "@/components/print/PrintQueueIndicator";

// Procesador de la cola de impresión del equipo en el layout (HW-03): imprime
// los tickets, Z y devoluciones que el POS encola con salida ESC/POS. Uno solo
// por equipo (turno en localStorage, lib/print/workerLease.ts). Toma sólo los
// trabajos de impresoras registradas: los del simulador y las etiquetas sin
// impresora quedan para el Diagnóstico de hardware, como hasta ahora.
// La impresión nunca bloquea la venta: si falla 3 veces, avisa y ofrece
// imprimir por el navegador.

const NEVER: PrintDriver = {
  async print() {
    throw new Error("Este destino se imprime desde Diagnóstico de hardware");
  },
};

/** Respaldo: el texto del trabajo ESC/POS por el diálogo del navegador. */
export function webPrintJob(job: PrintJob, print = printTextLines): boolean {
  if (!wantsStatusQuery(job.doc)) return false;
  try {
    return print(decodeEscpos(fromBase64(job.payload)).lines);
  } catch {
    return false;
  }
}

export function PrintQueueHost() {
  const { toast } = useToast();
  const { data: printers } = usePrinters();
  const router = usePrinterDriver(printers, NEVER);
  const accept = useCallback((j: PrintJob) => router.routeFor(j.printerId) !== "fallback", [router]);
  // Sin puente ni Web Serial, el trabajo no se manda solo al diálogo del
  // navegador (abrirlo sin que el cajero lo pida molesta): falla de una y el
  // aviso ofrece "Imprimir por el navegador".
  const driver = useMemo<PrintDriver>(
    () => ({
      print: (job, bytes) =>
        router.routeFor(job.printerId) === "web"
          ? Promise.reject(
              new PrintDriverError(
                "unsupported",
                "No hay puente local ni USB emparejado en esta PC",
                false,
              ),
            )
          : router.print(job, bytes),
    }),
    [router],
  );

  const q = usePrintQueue(
    driver,
    (job) => {
      if (job.status !== "failed") return;
      toast({
        title: "No se pudo imprimir",
        description: `${job.label}${job.lastError ? `: ${job.lastError}` : ""}`,
        variant: "error",
        duration: 12_000,
        actions: wantsStatusQuery(job.doc) ? [{ label: "Imprimir por el navegador", onClick: () => webPrint(job) }] : [],
      });
    },
    { accept },
  );

  const webPrint = (job: PrintJob) => {
    if (webPrintJob(job)) q.cancel(job.id);
    else toast({ title: "El navegador no pudo imprimir", variant: "error" });
  };

  const failed = useMemo(() => q.queue.filter((j) => j.status === "failed" && accept(j)), [q.queue, accept]);

  return (
    <PrintQueueIndicator
      failed={failed}
      onRetry={q.retry}
      onCancel={q.cancel}
      onWebPrint={webPrint}
    />
  );
}
