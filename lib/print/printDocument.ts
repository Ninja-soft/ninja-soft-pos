// Imprimir un documento del POS por la cola ESC/POS del equipo (HW-03). Si el
// perfil no pide ESC/POS, no hay impresora directa o no hay storage, devuelve
// false y el llamador imprime por el navegador, como siempre.
import type { TicketLine } from "./escpos";
import { buildEscposJob } from "./documentJobs";
import { enqueueOnDevice } from "./deviceQueue";
import type { PrintTarget } from "./printers";
import type { PrintDocKind } from "./queue";

export function enqueueDocument(input: {
  doc: PrintDocKind;
  label: string;
  lines: TicketLine[];
  target: PrintTarget | null | undefined;
}): boolean {
  if (!input.target) return false;
  // Nunca bloquea la venta: si algo falla al armar el trabajo, va por el navegador.
  try {
    const job = buildEscposJob({ ...input, target: input.target });
    return job ? enqueueOnDevice(job) : false;
  } catch {
    return false;
  }
}
