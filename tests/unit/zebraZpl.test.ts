// @vitest-environment node
// HW-04 (ADR-317): ZPL directo a una Zebra por el puente local.
// Lo puro (qué Zebras sirven, cuál se usa, partir el lote, plan de salida y
// descarga de respaldo) y el criterio H124: "50 etiquetas en lote sin
// diálogo" → 50 trabajos `impreso` por la cola + router + BridgePrintDriver
// contra el puente fake de HW-01 (transporte en memoria; y, con WebSocket
// global, el puente real con una Zebra falsa en TCP).
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startBridge } from "@/tools/bridge/bridge.mjs";
import { BridgePrintDriver, printerBridgeTarget, wantsStatusQuery } from "@/lib/print/bridgeDriver";
import { PrinterRouterDriver, selectPrintRoute, type PrintEnv } from "@/lib/print/driverSelect";
import { kindsFor, paperOf, type Printer } from "@/lib/print/printers";
import { enqueue, fromBase64, runQueueStep, type PrintDriver, type PrintJob } from "@/lib/print/queue";
import { pickZebraPrinter, planZplOutput, splitZplLabels, zebraPrinters } from "@/lib/print/zebra";
import { sendZpl } from "@/lib/shipping/print";
import type { ByteTransport } from "@/lib/payments/terminal/framing";
import { BridgeTransport } from "@/lib/payments/terminal/transports";
import { TerminalError } from "@/lib/payments/terminal/types";

const zebra = (over: Partial<Printer> = {}): Printer => ({
  id: "z1",
  store_id: "s1",
  cash_register_id: null,
  name: "Zebra Depósito",
  kind: "zpl",
  connection: "network",
  address: "192.168.0.80",
  active: true,
  notes: null,
  last_test_at: null,
  last_test_ok: null,
  ...over,
});

const label = (n: number) => `^XA^FO50,50^A0N,40,40^FDEnvio ${n}^FS^BCN,80^FD${1000 + n}^FS^XZ`;
const batch = (n: number) => Array.from({ length: n }, (_, i) => label(i + 1)).join("\n");
const loc = { storeId: "s1", registerId: "r1" };
const text = (b: Uint8Array) => Buffer.from(b).toString("latin1");

describe("Zebras registradas", () => {
  it("sólo tipo zpl, activa, de la sucursal y con dirección para el puente", () => {
    const list = zebraPrinters(
      [
        zebra(),
        zebra({ id: "t", kind: "thermal_80" }),
        zebra({ id: "off", active: false }),
        zebra({ id: "otra", store_id: "s2" }),
        zebra({ id: "nav", connection: "browser" }),
        zebra({ id: "sin", address: null }),
        zebra({ id: "usb", connection: "usb", address: "COM4" }),
      ],
      loc,
    );
    expect(list.map((p) => p.id).sort()).toEqual(["usb", "z1"]);
  });
  it("la elegida en este equipo gana; si no, la de la caja antes que la de la sucursal", () => {
    const all = [zebra({ id: "a", name: "A" }), zebra({ id: "caja", name: "Z", cash_register_id: "r1" })];
    expect(pickZebraPrinter(all, loc, null)?.id).toBe("caja");
    expect(pickZebraPrinter(all, loc, "a")?.id).toBe("a");
    expect(pickZebraPrinter(all, loc, "borrada")?.id).toBe("caja");
    expect(pickZebraPrinter([], loc, "a")).toBeNull();
  });
  it("una Zebra nunca se elige para tickets y sale por el puente sin preguntar papel", () => {
    expect(kindsFor("sale")).not.toContain("zpl");
    expect(kindsFor("product_label")).not.toContain("zpl");
    expect(paperOf("zpl")).toBe("58");
    expect(printerBridgeTarget(zebra())).toEqual({ kind: "tcp", host: "192.168.0.80", port: 9100 });
    const env: PrintEnv = { bridge: true, webSerial: false, serialPaired: () => false };
    expect(selectPrintRoute("z1", zebra(), env)).toBe("bridge");
    expect(wantsStatusQuery("etiqueta_envio")).toBe(false);
  });
});

describe("splitZplLabels", () => {
  it("una etiqueta por bloque ^XA…^XZ, sin perder contenido", () => {
    const parts = splitZplLabels(`\n${batch(3)}\n`);
    expect(parts).toEqual([label(1), label(2), label(3)]);
  });
  it("minúsculas y sin bloques", () => {
    expect(splitZplLabels("^xa^fdhola^fs^xz")).toHaveLength(1);
    expect(splitZplLabels("~HS")).toEqual(["~HS"]);
    expect(splitZplLabels("  ")).toEqual([]);
  });
});

describe("planZplOutput + sendZpl", () => {
  it("sin Zebra o sin puente: descarga el .zpl (comportamiento anterior)", () => {
    const downloads: string[] = [];
    const enq: unknown[] = [];
    const deps = { download: (_t: string, n: string) => void downloads.push(n), enqueue: (j: unknown) => void enq.push(j) };
    expect(sendZpl(batch(2), "Lote", planZplOutput(null, true), "a.zpl", deps)).toEqual({ mode: "download", reason: "no_printer" });
    expect(sendZpl(batch(2), "Lote", planZplOutput(zebra(), false), "b.zpl", deps)).toEqual({ mode: "download", reason: "no_bridge" });
    expect(downloads).toEqual(["a.zpl", "b.zpl"]);
    expect(enq).toHaveLength(0);
  });
  it("con Zebra y puente: un trabajo etiqueta_envio por etiqueta a esa impresora", () => {
    const jobs: { doc: string; label: string; printerId: string; payload: string }[] = [];
    const r = sendZpl(batch(3), "Lote de envíos", planZplOutput(zebra(), true), "x.zpl", {
      enqueue: (j) => void jobs.push(j),
      download: () => {
        throw new Error("no debería descargar");
      },
    });
    expect(r).toEqual({ mode: "zebra", jobs: 3, printerName: "Zebra Depósito" });
    expect(jobs.map((j) => j.label)).toEqual(["Lote de envíos (1/3)", "Lote de envíos (2/3)", "Lote de envíos (3/3)"]);
    expect(jobs.every((j) => j.doc === "etiqueta_envio" && j.printerId === "z1")).toBe(true);
    expect(text(fromBase64(jobs[1]!.payload))).toBe(label(2));
  });
  it("si no se puede encolar (sin storage), descarga el archivo", () => {
    const downloads: string[] = [];
    const r = sendZpl(batch(2), "Lote", planZplOutput(zebra(), true), "c.zpl", {
      enqueue: () => {
        throw new Error("sin storage");
      },
      download: (_t, n) => void downloads.push(n),
    });
    expect(r).toEqual({ mode: "download", reason: "no_storage" });
    expect(downloads).toEqual(["c.zpl"]);
  });
});

// ── Criterio H124: 50 etiquetas en lote, sin diálogo ────────────────────────

/** Puente fake en memoria: abre, recibe bytes, cierra (como HW-01). */
class FakeBridge implements ByteTransport {
  readonly kind = "memory" as const;
  opened = false;
  constructor(private readonly sink: Uint8Array[]) {}
  get isOpen() {
    return this.opened;
  }
  async open() {
    this.opened = true;
  }
  async write(d: Uint8Array) {
    this.sink.push(d.slice());
  }
  onData() {
    return () => {};
  }
  async close() {
    this.opened = false;
  }
}

/** Encola el lote como lo hace la pantalla Envíos y procesa la cola hasta vaciarla. */
async function runBatch(n: number, driver: PrintDriver): Promise<PrintJob[]> {
  let q: PrintJob[] = [];
  let id = 0;
  const r = sendZpl(batch(n), "Lote de envíos", planZplOutput(zebra(), true), "x.zpl", {
    enqueue: (j) => void (q = enqueue(q, { ...j, id: `j${++id}` }, 0)),
    download: () => {
      throw new Error("no debería descargar");
    },
  });
  expect(r).toMatchObject({ mode: "zebra", jobs: n });
  const finished: PrintJob[] = [];
  const web: PrintDriver = {
    print: async () => {
      throw new Error("no debería abrir el diálogo del navegador");
    },
  };
  const router = new PrinterRouterDriver({
    printers: () => [zebra()],
    env: () => ({ bridge: true, webSerial: false, serialPaired: () => false }),
    drivers: { bridge: driver, web, webserial: web, fallback: web },
  });
  for (let i = 0; i < n * 4; i++) {
    const done = await runQueueStep(
      () => q,
      (next) => void (q = next),
      router,
      () => Date.now() + 60_000 * i,
    );
    if (!done) break;
    if (done.status === "printed") finished.push(done);
  }
  return finished;
}

describe("H124 · 50 etiquetas en lote sin diálogo", () => {
  it("50 encoladas → 50 trabajos impreso por el puente fake, una etiqueta por conexión", async () => {
    const sink: Uint8Array[] = [];
    let opens = 0;
    const driver = new BridgePrintDriver({
      auth: () => ({ url: "ws://127.0.0.1:1", token: "t".repeat(32) }),
      target: () => printerBridgeTarget(zebra()),
      transport: (cfg) => {
        expect(cfg.target).toEqual({ kind: "tcp", host: "192.168.0.80", port: 9100 });
        opens += 1;
        return new FakeBridge(sink);
      },
      sleep: async () => {},
    });
    const printed = await runBatch(50, driver);
    expect(printed).toHaveLength(50);
    expect(opens).toBe(50);
    const got = sink.map(text);
    // Nada de DLE EOT (pregunta de papel ESC/POS) hacia la Zebra.
    expect(got.some((s) => s.includes("\x10\x04"))).toBe(false);
    expect(got).toEqual(Array.from({ length: 50 }, (_, i) => label(i + 1)));
  });

  it("puente ocupado soltando la etiqueta anterior: reintenta corto dentro del mismo intento", async () => {
    const sink: Uint8Array[] = [];
    let opens = 0;
    const driver = new BridgePrintDriver({
      auth: () => ({ url: "ws://x", token: "t".repeat(32) }),
      target: () => printerBridgeTarget(zebra()),
      transport: () => {
        opens += 1;
        const t = new FakeBridge(sink);
        if (opens <= 2) t.open = async () => Promise.reject(new TerminalError("busy", "El puente ya está en uso"));
        return t;
      },
      sleep: async () => {},
    });
    const printed = await runBatch(1, driver);
    expect(printed).toHaveLength(1);
    expect(printed[0]!.attempts).toBe(1);
    expect(opens).toBe(3);
  });
  it("ocupado de verdad (otro programa): tras los reintentos cortos falla con reintento de la cola", async () => {
    const driver = new BridgePrintDriver({
      auth: () => ({ url: "ws://x", token: "t".repeat(32) }),
      target: () => printerBridgeTarget(zebra()),
      transport: () => {
        const t = new FakeBridge([]);
        t.open = async () => Promise.reject(new TerminalError("busy", "ocupado"));
        return t;
      },
      busyRetries: 2,
      sleep: async () => {},
    });
    await expect(driver.print({ doc: "etiqueta_envio" } as PrintJob, new Uint8Array([0x5e]))).rejects.toMatchObject({
      code: "busy",
      retryable: true,
    });
  });
});

// Con WebSocket global (Node 22; el job quality de CI corre en Node 20 y lo
// omite): el puente real de tools/bridge y una Zebra falsa escuchando en TCP.
const TOKEN = "token-de-prueba-de-al-menos-32-caracteres";
type WsFactory = NonNullable<ConstructorParameters<typeof BridgeTransport>[1]>;
const nodeWs: WsFactory = (url) =>
  new WebSocket(url, { headers: { origin: "http://localhost:3000" } } as unknown as string[]) as unknown as ReturnType<WsFactory>;

function listen(server: net.Server | Server): Promise<number> {
  return new Promise((resolve) => {
    if (server.listening) resolve((server.address() as AddressInfo).port);
    else server.once("listening", () => resolve((server.address() as AddressInfo).port));
  });
}

describe.skipIf(typeof globalThis.WebSocket === "undefined")("H124 contra el puente real (sin hardware)", () => {
  let bridge: Server;
  let bridgePort = 0;
  beforeAll(async () => {
    const start = startBridge as unknown as (o: { port: number; token: string; log: () => void }) => Server;
    bridge = start({ port: 0, token: TOKEN, log: () => {} });
    bridgePort = await listen(bridge);
  });
  afterAll(() => {
    bridge.close();
  });

  it("un lote llega completo a la Zebra falsa por TCP", async () => {
    const received: Buffer[] = [];
    const zpl = net.createServer((s) => {
      s.on("data", (b) => received.push(Buffer.from(b)));
      s.on("error", () => {});
    });
    zpl.listen(0, "127.0.0.1");
    const port = await listen(zpl);
    try {
      const driver = new BridgePrintDriver({
        auth: () => ({ url: `ws://127.0.0.1:${bridgePort}`, token: TOKEN }),
        target: () => printerBridgeTarget(zebra({ address: `127.0.0.1:${port}` })),
        wsFactory: nodeWs,
      });
      // El puente atiende una conexión por vez: el driver reintenta "busy"
      // solo mientras suelta la anterior, sin gastar intentos de la cola.
      const printed = await runBatch(5, driver);
      await new Promise((r) => setTimeout(r, 100));
      expect(printed).toHaveLength(5);
      expect(splitZplLabels(Buffer.concat(received).toString("latin1"))).toEqual(
        Array.from({ length: 5 }, (_, i) => label(i + 1)),
      );
    } finally {
      zpl.close();
    }
  }, 30_000);
});
