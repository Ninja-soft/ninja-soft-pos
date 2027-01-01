// Driver de impresión por el puente local NinjaPOS (HW-01 · ADR-101, ADR-053).
//
// La cola (lib/print/queue.ts) no sabe cómo se imprime; este driver toma un
// trabajo, abre la impresora a través del puente (tools/bridge: TCP al 9100
// de una térmica de red o el puerto serie de la PC), manda los bytes y cierra.
// Abrir, mandar y cerrar en cada trabajo deja el puente libre para el cajón y
// la balanza, que usan la misma conexión única (busy).
//
// Lo puro (dirección → destino, partir en bloques, espera de vaciado, estado
// de papel y traducción de errores) está separado y testeado; la parte con
// I/O se arma sobre cualquier ByteTransport, así Web Serial directo
// (webSerialDriver.ts) usa el mismo camino.

import type { ByteTransport } from "@/lib/payments/terminal/framing";
import {
  BRIDGE_DEFAULT_URL,
  BridgeTransport,
  DEFAULT_SERIAL,
  type BridgeConfig,
  type BridgeTarget,
} from "@/lib/payments/terminal/transports";
import { TerminalError } from "@/lib/payments/terminal/types";
import type { BridgeAuth } from "@/lib/hardware/config";
import type { Printer } from "./printers";
import type { PrintDocKind, PrintDriver, PrintJob } from "./queue";

// ── Dirección de la impresora → destino del puente ──────────────────────────

/** Puerto RAW de las térmicas de red (JetDirect / AppSocket). */
export const ESCPOS_TCP_PORT = 9100;

const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const SERIAL_RE = /^(COM\d{1,3}|\/dev\/[\w./-]+)(?:\s*[@:,\s]\s*(\d{3,7}))?$/i;

/**
 * Destino del puente según la impresora registrada (printers.ts):
 *   • Red: `192.168.0.50`, `192.168.0.50:9100` o `tcp://host:puerto`
 *     (sin puerto, 9100).
 *   • USB / Bluetooth: el puerto serie que ve la PC, `COM3` o `/dev/ttyUSB0`,
 *     con baudios opcionales (`COM3@19200`; sin baudios, 9600).
 * Devuelve null si la impresora sale por el navegador o la dirección no se
 * entiende (en ese caso la cola cae a web print).
 */
export function printerBridgeTarget(
  p: Pick<Printer, "connection" | "address">,
): BridgeTarget | null {
  const raw = (p.address ?? "").trim();
  if (!raw) return null;
  if (p.connection === "network") {
    // "COM3" en una impresora de red es un error de carga, no un host.
    if (SERIAL_RE.test(raw)) return null;
    const m = /^(?:tcp:\/\/)?([^:/\s]+)(?::(\d{1,5}))?\/?$/i.exec(raw);
    if (!m || !HOST_RE.test(m[1]!)) return null;
    const port = m[2] ? Number(m[2]) : ESCPOS_TCP_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { kind: "tcp", host: m[1]!, port };
  }
  if (p.connection === "usb" || p.connection === "bluetooth") {
    const m = SERIAL_RE.exec(raw);
    if (!m) return null;
    const path = /^com/i.test(m[1]!) ? m[1]!.toUpperCase() : m[1]!;
    const baud = m[2] ? Number(m[2]) : DEFAULT_SERIAL.baudRate;
    if (baud < 300 || baud > 1_000_000) return null;
    return { kind: "serial", path, baudRate: baud };
  }
  return null;
}

// ── Bytes: bloques, vaciado y estado ────────────────────────────────────────

/**
 * Tamaño de cada mensaje `data` al puente. El puente corta frames de más de
 * 1 MB y el base64 agranda 4/3: 8 KB por bloque deja margen y no bloquea el
 * puerto serie con un solo write enorme.
 */
export const PRINT_CHUNK_BYTES = 8192;

export function chunkBytes(
  bytes: Uint8Array,
  size = PRINT_CHUNK_BYTES,
): Uint8Array[] {
  const n = Math.max(1, Math.trunc(size));
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += n)
    out.push(bytes.subarray(i, Math.min(bytes.length, i + n)));
  return out;
}

/**
 * Cuánto esperar después del último write antes de cerrar: el puente escribe
 * al destino de forma asíncrona y cerrar antes corta el ticket. En serie se
 * calcula por baudios (10 bits por byte); por red alcanza con un margen fijo.
 */
export function drainMs(
  target: BridgeTarget | { kind: "serial"; baudRate?: number },
  length: number,
): number {
  const margin = 150;
  if (target.kind === "tcp") return margin;
  const baud =
    target.baudRate && target.baudRate > 0
      ? target.baudRate
      : DEFAULT_SERIAL.baudRate;
  return Math.min(30_000, Math.ceil((length * 10 * 1000) / baud) + margin);
}

/** DLE EOT 4: estado del sensor de papel en tiempo real (ESC/POS). */
export const PAPER_STATUS_QUERY = new Uint8Array([0x10, 0x04, 0x04]);

export type PaperStatus = "ok" | "near_end" | "out";

/**
 * Interpreta la respuesta a DLE EOT 4. Formato fijo: bit 1 y 4 en 1, bit 0 y
 * 7 en 0; bits 2-3 = papel por acabarse, bits 5-6 = sin papel. Otro byte no
 * es una respuesta de estado (null).
 */
export function parsePaperStatus(b: number | undefined): PaperStatus | null {
  if (b == null || (b & 0x93) !== 0x12) return null;
  if (b & 0x60) return "out";
  if (b & 0x0c) return "near_end";
  return "ok";
}

/**
 * Sólo se pregunta el estado a lo que es ESC/POS. Las etiquetas (ZPL de una
 * Zebra) interpretarían DLE EOT como basura.
 */
export function wantsStatusQuery(doc: PrintDocKind): boolean {
  return doc !== "label" && doc !== "etiqueta_envio";
}

// ── Errores → estados de la cola ────────────────────────────────────────────

export type PrintErrorCode =
  | "offline"
  | "timeout"
  | "paper_out"
  | "busy"
  | "connection_lost"
  | "bridge_missing"
  | "bridge_auth"
  | "bad_target"
  | "unsupported"
  | "error";

/**
 * Error de un driver de impresión. `retryable: false` hace que la cola deje el
 * trabajo "fallido" sin reintentar (lo arregla una persona, no la espera).
 */
export class PrintDriverError extends Error {
  readonly code: PrintErrorCode;
  readonly retryable: boolean;
  constructor(
    code: PrintErrorCode,
    message: string,
    retryable = RETRYABLE[code],
  ) {
    super(message);
    this.name = "PrintDriverError";
    this.code = code;
    this.retryable = retryable;
  }
}

const RETRYABLE: Record<PrintErrorCode, boolean> = {
  offline: true,
  timeout: true,
  paper_out: true,
  busy: true,
  connection_lost: true,
  bridge_missing: true,
  bridge_auth: false,
  bad_target: false,
  unsupported: false,
  error: true,
};

export const PRINT_ERROR_MESSAGES: Record<PrintErrorCode, string> = {
  offline: "La impresora no responde: revisá que esté prendida y conectada",
  timeout: "La impresora tardó demasiado en responder",
  paper_out: "La impresora no tiene papel",
  busy: "El puerto de la impresora está en uso por otro programa o pestaña",
  connection_lost: "Se cortó la conexión con la impresora a mitad del trabajo",
  bridge_missing: "No se encontró el puente local: ¿está abierto en esta PC?",
  bridge_auth:
    "El puente local rechazó la conexión: volvé a emparejarlo (token u origen)",
  bad_target: "La dirección de la impresora no es válida para el puente",
  unsupported: "Esta impresora no se puede usar desde este equipo",
  error: "Error de impresión",
};

const pe = (code: PrintErrorCode) =>
  new PrintDriverError(code, PRINT_ERROR_MESSAGES[code]);

/**
 * Traduce lo que tiran el puente, Web Serial o el sistema a un error de la
 * cola. El puente reenvía el mensaje de Node (ECONNREFUSED, ETIMEDOUT…) dentro
 * de un `TerminalError("transport")`, por eso se mira también el texto.
 */
export function mapPrintError(e: unknown): PrintDriverError {
  if (e instanceof PrintDriverError) return e;
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  if (e instanceof TerminalError) {
    if (e.code === "bridge_auth") return pe("bridge_auth");
    if (e.code === "timeout") return pe("timeout");
    if (e.code === "busy") return pe("busy");
    if (e.code === "unsupported") return pe("unsupported");
    if (e.code === "not_connected" && /puente/i.test(msg))
      return pe("bridge_missing");
  }
  if (/ETIMEDOUT|timed? ?out/i.test(msg)) return pe("timeout");
  if (
    /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EADDRNOTAVAIL|ECONNRESET|File not found|cannot find|no such file/i.test(
      msg,
    )
  )
    return pe("offline");
  if (/EBUSY|Access denied|en uso|busy/i.test(msg)) return pe("busy");
  if (/Destino inv[aá]lido|bad_target/i.test(msg)) return pe("bad_target");
  if (/serialport/i.test(msg))
    return new PrintDriverError(
      "unsupported",
      "Al puente le falta el soporte de puerto serie (npm i serialport en tools/bridge)",
    );
  if (e instanceof TerminalError && e.code === "not_connected")
    return pe("offline");
  return new PrintDriverError("error", msg || PRINT_ERROR_MESSAGES.error);
}

// ── Envío sobre un transporte ───────────────────────────────────────────────

export interface TransportPrintOptions {
  /** Preguntar el estado de papel antes de imprimir (DLE EOT 4). */
  statusQuery: boolean;
  /** Espera de la respuesta de estado; sin respuesta se imprime igual. */
  statusTimeoutMs?: number;
  /** Espera antes de cerrar (ver drainMs). */
  drainMs: number;
  /** Tope para abrir el destino (puente + impresora). */
  openTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(pe("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (err) => {
        clearTimeout(t);
        reject(err);
      },
    );
  });
}

/** Pregunta el papel y espera un byte de estado válido (o null si no contesta). */
async function queryPaper(
  transport: ByteTransport,
  timeoutMs: number,
): Promise<PaperStatus | null> {
  let off: () => void = () => {};
  const answer = new Promise<PaperStatus | null>((resolve) => {
    const t = setTimeout(() => resolve(null), timeoutMs);
    off = transport.onData((chunk) => {
      for (const b of chunk) {
        const st = parsePaperStatus(b);
        if (st) {
          clearTimeout(t);
          resolve(st);
          return;
        }
      }
    });
  });
  try {
    await transport.write(PAPER_STATUS_QUERY);
    return await answer;
  } finally {
    off();
  }
}

/**
 * Abre el transporte, (opcional) pregunta el papel, manda los bytes en
 * bloques, espera el vaciado y cierra. Cualquier falla sale como
 * PrintDriverError.
 */
export async function printOverTransport(
  transport: ByteTransport,
  bytes: Uint8Array,
  opts: TransportPrintOptions,
): Promise<void> {
  const sleep = opts.sleep ?? defaultSleep;
  try {
    await withTimeout(transport.open(), opts.openTimeoutMs ?? 10_000);
    if (opts.statusQuery) {
      const st = await queryPaper(transport, opts.statusTimeoutMs ?? 400);
      if (st === "out") throw pe("paper_out");
    }
    for (const chunk of chunkBytes(bytes)) {
      if (!transport.isOpen) throw pe("connection_lost");
      await transport.write(chunk);
    }
    await sleep(opts.drainMs);
    if (!transport.isOpen) throw pe("connection_lost");
  } catch (e) {
    throw mapPrintError(e);
  } finally {
    try {
      await transport.close();
    } catch {
      /* ya cerrado */
    }
  }
}

// ── Driver ──────────────────────────────────────────────────────────────────

type WsFactory = NonNullable<ConstructorParameters<typeof BridgeTransport>[1]>;

export interface BridgePrintDriverOptions {
  /** URL y token del puente de esta PC (lib/hardware/config.ts). */
  auth: () => BridgeAuth | null;
  /** Destino de la impresora del trabajo (printerBridgeTarget). */
  target: (job: PrintJob) => BridgeTarget | null;
  /** Para tests: arma el transporte (por defecto, BridgeTransport con WebSocket). */
  transport?: (cfg: BridgeConfig) => ByteTransport;
  wsFactory?: WsFactory;
  statusTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * HW-04: el puente atiende una conexión por vez y la suelta cuando se cierra
   * el WebSocket anterior; en un lote (50 etiquetas a la Zebra) el trabajo
   * siguiente llega antes y recibe "busy". Se reintenta acá unas veces con una
   * espera corta en lugar de gastar un intento de la cola (2 s de espera).
   */
  busyRetries?: number;
  busyDelayMs?: number;
}

export class BridgePrintDriver implements PrintDriver {
  constructor(private readonly opts: BridgePrintDriverOptions) {}

  async print(job: PrintJob, bytes: Uint8Array): Promise<void> {
    const auth = this.opts.auth();
    if (!auth)
      throw new PrintDriverError(
        "bridge_auth",
        "Falta emparejar el puente local en esta PC",
        false,
      );
    const target = this.opts.target(job);
    if (!target) throw pe("bad_target");
    const cfg: BridgeConfig = {
      url: auth.url || BRIDGE_DEFAULT_URL,
      token: auth.token,
      target,
    };
    const retries = Math.max(0, this.opts.busyRetries ?? 10);
    const sleep = this.opts.sleep ?? defaultSleep;
    for (let attempt = 0; ; attempt++) {
      const transport = this.opts.transport
        ? this.opts.transport(cfg)
        : new BridgeTransport(cfg, this.opts.wsFactory);
      try {
        await printOverTransport(transport, bytes, {
          statusQuery: wantsStatusQuery(job.doc),
          statusTimeoutMs: this.opts.statusTimeoutMs,
          drainMs: drainMs(target, bytes.length),
          sleep: this.opts.sleep,
        });
        return;
      } catch (e) {
        if (!(e instanceof PrintDriverError) || e.code !== "busy" || attempt >= retries) throw e;
        await sleep(this.opts.busyDelayMs ?? 150);
      }
    }
  }
}
