// Visor de cliente de 2 líneas en el POS (HW-05 · ADR-318).
//
// El POS ya publica el estado de la venta para la pantalla del cliente
// (lib/pos/customerDisplay.ts). Acá:
//   • poleStateFromDisplay: de ese estado a lo que muestra el visor (ítem
//     recién agregado o cambiado, total al cobrar, vuelto o gracias al cerrar).
//   • PoleDisplaySender: arma las dos líneas (poleLines) y los bytes
//     (encodePoleFor) y los manda por un ByteTransport de ADR-053 (Web Serial,
//     puente local o el simulador). Agrupa los cambios (150 ms), no repite lo
//     que ya está en pantalla y nunca tira errores al POS: si el visor falla,
//     avisa por onError y reintenta más tarde.
// El emulador de Diagnóstico dibuja decodePole(lastBytes): ve exactamente lo
// mismo que recibió el transporte.

import type { ByteTransport } from "@/lib/payments/terminal/framing";
import type { DisplayState } from "@/lib/pos/customerDisplay";
import { encodePoleFor, poleLines, type PoleProtocol, type PoleState } from "./poleDisplay";

export const POLE_THROTTLE_MS = 150;
export const POLE_RETRY_MS = 5000;

/** Qué muestra el visor para un estado de la pantalla del cliente. */
export function poleStateFromDisplay(state: DisplayState, prev: DisplayState | null = null): PoleState {
  const welcome = state.branding.welcomeMessage;
  switch (state.phase) {
    case "paid":
      if ((state.change ?? 0) > 0.004) {
        return { kind: "change", paid: state.total + (state.change ?? 0), change: state.change ?? 0 };
      }
      return { kind: "thanks", message: state.branding.thanksMessage };
    case "paying":
      return { kind: "total", total: state.qr?.amount ?? state.transfer?.amount ?? state.total };
    case "cart": {
      if (state.lines.length === 0) return { kind: "idle", message: welcome };
      // La línea nueva o la que cambió de cantidad; si no, la última.
      const before = new Map((prev?.lines ?? []).map((l) => [l.lineId, l]));
      const changed =
        [...state.lines].reverse().find((l) => {
          const p = before.get(l.lineId);
          return !p || p.quantity !== l.quantity || p.lineTotal !== l.lineTotal;
        }) ?? state.lines[state.lines.length - 1]!;
      const name = changed.variantLabel ? `${changed.name} ${changed.variantLabel}` : changed.name;
      // Si una línea se borró (ninguna cambió) o cambió sólo el descuento, va el total.
      if (prev && prev.phase === "cart" && prev.lines.length > state.lines.length && before.has(changed.lineId)) {
        return { kind: "total", total: state.total };
      }
      return {
        kind: "item",
        name,
        qty: changed.quantity,
        price: changed.quantity ? changed.lineTotal / changed.quantity : changed.unitPrice,
        total: state.total,
      };
    }
    case "idle":
    default:
      return { kind: "idle", message: welcome };
  }
}

export interface PoleSenderOptions {
  protocol?: PoleProtocol;
  business?: string;
  throttleMs?: number;
  retryMs?: number;
  now?: () => number;
  onError?: (message: string) => void;
  onSent?: (lines: [string, string], bytes: Uint8Array) => void;
}

/**
 * Manda al visor con throttle: el primer cambio sale enseguida y los que
 * llegan dentro de la ventana se juntan en uno (el último). Deja el puerto
 * abierto mientras dure la venta (lo cierra close()).
 */
export class PoleDisplaySender {
  private pending: PoleState | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSentAt = -Infinity;
  private lastKey = "";
  private failedAt = -Infinity;
  private busy: Promise<void> = Promise.resolve();
  private closed = false;
  lastLines: [string, string] | null = null;
  lastBytes: Uint8Array | null = null;

  constructor(
    readonly transport: ByteTransport,
    private readonly opts: PoleSenderOptions = {},
  ) {}

  private get now() {
    return (this.opts.now ?? Date.now)();
  }

  private get throttle() {
    return this.opts.throttleMs ?? POLE_THROTTLE_MS;
  }

  /** Pide mostrar un estado. No espera ni tira errores. */
  push(state: PoleState): void {
    if (this.closed) return;
    this.pending = state;
    if (this.timer) return;
    const wait = Math.max(0, this.lastSentAt + this.throttle - this.now);
    if (wait === 0) {
      void this.flush();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, wait);
  }

  /** Manda lo pendiente ya (tests y prueba guiada). */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const state = this.pending;
    this.pending = null;
    if (!state || this.closed) return this.busy;
    this.busy = this.busy.then(() => this.send(state));
    return this.busy;
  }

  private async send(state: PoleState): Promise<void> {
    const lines = poleLines(state, this.opts.business ?? "");
    const key = lines.join("\n");
    if (key === this.lastKey) return;
    // Después de una falla, espera antes de volver a intentar (no traba el POS).
    if (this.now - this.failedAt < (this.opts.retryMs ?? POLE_RETRY_MS)) return;
    const bytes = encodePoleFor(lines, this.opts.protocol ?? "dmd");
    this.lastSentAt = this.now;
    try {
      if (!this.transport.isOpen) await this.transport.open();
      await this.transport.write(bytes);
      this.lastKey = key;
      this.lastLines = lines;
      this.lastBytes = bytes;
      this.opts.onSent?.(lines, bytes);
    } catch (e) {
      this.failedAt = this.now;
      this.lastKey = "";
      try {
        await this.transport.close();
      } catch {
        /* ya cerrado */
      }
      this.opts.onError?.(e instanceof Error ? e.message : "El visor no respondió");
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
    await this.busy;
    try {
      await this.transport.close();
    } catch {
      /* ya cerrado */
    }
  }
}

/** Pasos de la prueba guiada (Diagnóstico y Equipos de la caja). */
export const POLE_TEST_STEPS: { label: string; state: PoleState }[] = [
  { label: "Espera", state: { kind: "idle", message: "Prueba de visor" } },
  { label: "Ítem", state: { kind: "item", name: "Yerba mate 1 kg", qty: 2, price: 3250, total: 6500 } },
  { label: "Total", state: { kind: "total", total: 6500 } },
  { label: "Vuelto", state: { kind: "change", paid: 10000, change: 3500 } },
  { label: "Gracias", state: { kind: "thanks", message: "Gracias por su compra" } },
];
