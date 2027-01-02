// =============================================================================
// lib/shipping/print.ts  (Envíos · ADR-103)
// Impresión de etiquetas: el PDF se abre en una pestaña para imprimirlo por
// el navegador (impresión web, igual que los tickets); el ZPL se encola en la
// cola de impresión del equipo (ADR-101) como trabajo `etiqueta_envio`, que
// procesa el Mostrador simulado o, cuando exista, el puente local a la Zebra.
// HW-04 (ADR-317): con una Zebra registrada (tipo `zpl`) y el puente
// emparejado, `sendZpl` encola UN trabajo por etiqueta a esa impresora (sale
// sola por el puente, sin diálogo); si no, descarga el archivo .zpl.
// =============================================================================
import { toBase64, type PrintDocKind } from "@/lib/print/queue";
import { addToDeviceQueue } from "@/lib/print/usePrintQueue";
import { enqueueOnDevice } from "@/lib/print/deviceQueue";
import { splitZplLabels, type ZplPlan } from "@/lib/print/zebra";

/** Bytes del texto ZPL (ASCII; lo que no lo es se reemplaza). */
export function zplBytes(zpl: string): Uint8Array {
  const out = new Uint8Array(zpl.length);
  for (let i = 0; i < zpl.length; i++) {
    const c = zpl.charCodeAt(i);
    out[i] = c < 128 ? c : 63;
  }
  return out;
}

/** Encola una o varias etiquetas ZPL en la cola de este equipo. */
export function enqueueZplLabel(zpl: string, label: string, printerId = "simulator"): number {
  const q = addToDeviceQueue({
    doc: "etiqueta_envio",
    label: label.slice(0, 60),
    printerId,
    payload: toBase64(zplBytes(zpl)),
  });
  return q.filter((j) => j.status === "pending").length;
}

/** Abre el PDF firmado para imprimir. Devuelve false si el navegador bloqueó la pestaña. */
export function openPdfForPrint(url: string): boolean {
  // Sin "noopener" en features: con él window.open devuelve null siempre.
  const w = window.open(url, "_blank");
  if (w) w.opener = null;
  return w !== null;
}

/** Descarga un texto como archivo (el .zpl cuando no hay Zebra). */
export function downloadTextFile(text: string, name: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export type ZplSendResult =
  | { mode: "zebra"; jobs: number; printerName: string }
  | { mode: "download"; reason: "no_printer" | "no_bridge" | "no_storage" };

export interface ZplSendDeps {
  /** Encola un trabajo; tira si no pudo (sin storage). */
  enqueue?: (job: { doc: PrintDocKind; label: string; printerId: string; payload: string }) => void;
  download?: (text: string, name: string) => void;
}

/**
 * Manda un ZPL (una o varias etiquetas) según el plan: a la Zebra, un trabajo
 * por etiqueta (`Lote (3/50)`), o descarga del archivo.
 */
export function sendZpl(
  zpl: string,
  label: string,
  plan: ZplPlan,
  fileName: string,
  deps: ZplSendDeps = {},
): ZplSendResult {
  const download = deps.download ?? downloadTextFile;
  if (plan.mode === "download") {
    download(zpl, fileName);
    return { mode: "download", reason: plan.reason };
  }
  const enqueue =
    deps.enqueue ??
    ((j) => {
      if (!enqueueOnDevice(j)) throw new Error("sin storage");
    });
  const labels = splitZplLabels(zpl);
  try {
    labels.forEach((one, i) =>
      enqueue({
        doc: "etiqueta_envio",
        label: (labels.length > 1 ? `${label.slice(0, 48)} (${i + 1}/${labels.length})` : label).slice(0, 60),
        printerId: plan.printer.id,
        payload: toBase64(zplBytes(one)),
      }),
    );
  } catch {
    download(zpl, fileName);
    return { mode: "download", reason: "no_storage" };
  }
  return { mode: "zebra", jobs: labels.length, printerName: plan.printer.name };
}
