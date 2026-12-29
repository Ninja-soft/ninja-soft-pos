// Qué driver imprime cada trabajo de la cola (HW-01 · ADR-101).
//
// La cola procesa trabajos de varias impresoras; cada trabajo trae su
// printerId. Se elige por la impresora registrada (printers.ts):
//   • "simulator" o un id que no es una impresora registrada (destinos
//     genéricos como las etiquetas de envío) → el driver de respaldo de la
//     pantalla (hoy, la impresora simulada del Diagnóstico).
//   • USB / Bluetooth emparejada por Web Serial en esta PC → Web Serial directo.
//   • Red (IP:9100) o USB/Bluetooth con puerto COM, con el puente emparejado →
//     puente local.
//   • Lo demás (del navegador, sin puente ni Web Serial) → web print, como
//     hasta ahora.

import { decodeEscpos } from "./escpos";
import {
  PrintDriverError,
  printerBridgeTarget,
  wantsStatusQuery,
} from "./bridgeDriver";
import type { Printer } from "./printers";
import type { PrintDriver, PrintJob } from "./queue";
import { printTextLines } from "./webPrint";

export type PrintRoute = "fallback" | "webserial" | "bridge" | "web";

export const PRINT_ROUTE_LABELS: Record<PrintRoute, string> = {
  fallback: "Impresora simulada",
  webserial: "Directo por USB (Web Serial)",
  bridge: "Puente local",
  web: "Diálogo del navegador",
};

export interface PrintEnv {
  /** Hay URL y token del puente en esta PC. */
  bridge: boolean;
  /** El navegador tiene Web Serial en contexto seguro. */
  webSerial: boolean;
  /** La impresora tiene un puerto Web Serial emparejado en esta PC. */
  serialPaired: (printerId: string) => boolean;
}

/** Elige el camino de impresión de una impresora (PURO). */
export function selectPrintRoute(
  printerId: string,
  printer: Printer | null | undefined,
  env: PrintEnv,
): PrintRoute {
  if (printerId === "simulator" || !printer) return "fallback";
  if (printer.connection === "browser") return "web";
  const serialLike =
    printer.connection === "usb" || printer.connection === "bluetooth";
  if (serialLike && env.webSerial && env.serialPaired(printer.id))
    return "webserial";
  if (env.bridge && printerBridgeTarget(printer)) return "bridge";
  return "web";
}

/**
 * Web print de un trabajo de la cola: interpreta los bytes ESC/POS y abre el
 * diálogo del navegador con el texto. Las etiquetas ZPL no se pueden pasar a
 * texto: necesitan el puente.
 */
export class WebPrintFallbackDriver implements PrintDriver {
  constructor(private readonly print_ = printTextLines) {}

  async print(job: PrintJob, bytes: Uint8Array): Promise<void> {
    if (!wantsStatusQuery(job.doc)) {
      throw new PrintDriverError(
        "unsupported",
        "Las etiquetas para térmica (ZPL) salen sólo por el puente local: emparejalo en esta PC",
        false,
      );
    }
    const ok = this.print_(decodeEscpos(bytes).lines);
    if (!ok)
      throw new PrintDriverError(
        "unsupported",
        "El navegador no pudo abrir la impresión",
        false,
      );
  }
}

export interface PrinterRouterOptions {
  printers: () => Printer[];
  env: () => PrintEnv;
  drivers: Record<PrintRoute, PrintDriver>;
}

/** Driver único para la cola: delega en el que corresponde a cada trabajo. */
export class PrinterRouterDriver implements PrintDriver {
  constructor(private readonly opts: PrinterRouterOptions) {}

  routeFor(printerId: string): PrintRoute {
    const printer = this.opts.printers().find((p) => p.id === printerId);
    return selectPrintRoute(printerId, printer, this.opts.env());
  }

  print(job: PrintJob, bytes: Uint8Array): Promise<void> {
    return this.opts.drivers[this.routeFor(job.printerId)].print(job, bytes);
  }
}
