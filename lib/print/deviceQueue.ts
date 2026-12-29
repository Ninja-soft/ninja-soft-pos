// Encolar un trabajo en la cola de impresión DEL EQUIPO (ADR-101) sin montar
// el hook: misma clave de localStorage que usePrintQueue. El trabajo queda
// pendiente y lo procesa el procesador del equipo (el del POS, montado en el
// layout, o el Diagnóstico de hardware; HW-03). Lo usan Mercado Libre para las
// etiquetas ZPL (ADR-104) y el POS para tickets, Z y devoluciones ESC/POS.
// Sin storage devuelve false (el llamador imprime por el navegador o ofrece
// descargar el archivo).
import { enqueue, parseQueue, type PrintJob } from "./queue";

export const PRINT_QUEUE_KEY = "ninja-print-queue";
/** Evento de esta pestaña: la cola cambió (el evento `storage` sólo llega a las otras). */
export const PRINT_QUEUE_EVENT = "ninja-print-queue-change";

export function notifyQueueChange(): void {
  try {
    window.dispatchEvent(new Event(PRINT_QUEUE_EVENT));
  } catch {
    /* sin window */
  }
}

export function enqueueOnDevice(
  job: Pick<PrintJob, "doc" | "label" | "printerId" | "payload"> & { maxAttempts?: number },
  now = Date.now(),
): boolean {
  try {
    const raw = window.localStorage.getItem(PRINT_QUEUE_KEY);
    const current = raw ? parseQueue(JSON.parse(raw)) : [];
    const id = `j_${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    window.localStorage.setItem(PRINT_QUEUE_KEY, JSON.stringify(enqueue(current, { ...job, id }, now)));
  } catch {
    return false;
  }
  notifyQueueChange();
  return true;
}
