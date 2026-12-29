// Driver de impresión por Web Serial directo, sin puente (HW-01 · ADR-101).
//
// Para la térmica USB o Bluetooth que la PC ve como puerto COM, en Chrome o
// Edge de escritorio (lib/hardware/capabilities.ts → "webserial"). El puerto
// se elige una vez por impresora en este equipo (gesto del usuario) y se
// guarda la identidad USB en localStorage; después la cola lo abre sola.
// Mismo envío que el puente: printOverTransport (estado de papel, bloques,
// vaciado y errores traducidos).

import { detectCapabilities } from "@/lib/hardware/capabilities";
import type { ByteTransport } from "@/lib/payments/terminal/framing";
import {
  DEFAULT_SERIAL,
  WebSerialTransport,
  pairSerialPort,
  type DeviceMatch,
  type SerialSettings,
} from "@/lib/payments/terminal/transports";
import {
  PrintDriverError,
  drainMs,
  mapPrintError,
  printOverTransport,
  wantsStatusQuery,
} from "./bridgeDriver";
import type { PrintDriver, PrintJob } from "./queue";

/** Web Serial usable en este navegador (existe y el sitio es contexto seguro). */
export function webSerialAvailable(): boolean {
  return detectCapabilities().some(
    (c) => c.key === "webserial" && c.status === "ok",
  );
}

// ── Emparejamiento por impresora (localStorage de esta PC) ──────────────────

export const printerPairKey = (printerId: string) =>
  `ninja.hw.pair.printer.${printerId}`;

export function loadPrinterPairing(printerId: string): DeviceMatch | null {
  try {
    const raw = window.localStorage.getItem(printerPairKey(printerId));
    if (!raw) return null;
    const m = JSON.parse(raw) as DeviceMatch;
    return m && typeof m === "object" && typeof m.index === "number" ? m : null;
  } catch {
    return null;
  }
}

export function savePrinterPairing(
  printerId: string,
  match: DeviceMatch | null,
): void {
  try {
    if (!match) window.localStorage.removeItem(printerPairKey(printerId));
    else
      window.localStorage.setItem(
        printerPairKey(printerId),
        JSON.stringify(match),
      );
  } catch {
    /* modo privado: se empareja cada vez */
  }
}

/** Pide el puerto al usuario (llamar desde un clic) y lo guarda para la impresora. */
export async function pairPrinterSerial(
  printerId: string,
): Promise<DeviceMatch> {
  try {
    const match = await pairSerialPort();
    savePrinterPairing(printerId, match);
    return match;
  } catch (e) {
    throw mapPrintError(e);
  }
}

// ── Driver ──────────────────────────────────────────────────────────────────

export interface WebSerialPrintDriverOptions {
  /** Puerto emparejado de la impresora del trabajo (null = no emparejada). */
  match: (job: PrintJob) => DeviceMatch | null;
  /** Baudios y formato del puerto (por defecto 9600 8N1). */
  settings?: (job: PrintJob) => Partial<SerialSettings> | null;
  /** Para tests. */
  transport?: (match: DeviceMatch, settings: SerialSettings) => ByteTransport;
  statusTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class WebSerialPrintDriver implements PrintDriver {
  constructor(private readonly opts: WebSerialPrintDriverOptions) {}

  async print(job: PrintJob, bytes: Uint8Array): Promise<void> {
    const match = this.opts.match(job);
    if (!match) {
      throw new PrintDriverError(
        "unsupported",
        "Falta elegir el puerto USB de la impresora en esta PC (Emparejar)",
        false,
      );
    }
    const settings: SerialSettings = {
      ...DEFAULT_SERIAL,
      ...(this.opts.settings?.(job) ?? {}),
    };
    const transport = this.opts.transport
      ? this.opts.transport(match, settings)
      : new WebSerialTransport(match, settings);
    await printOverTransport(transport, bytes, {
      statusQuery: wantsStatusQuery(job.doc),
      statusTimeoutMs: this.opts.statusTimeoutMs,
      drainMs: drainMs(
        { kind: "serial", baudRate: settings.baudRate },
        bytes.length,
      ),
      sleep: this.opts.sleep,
    });
  }
}
