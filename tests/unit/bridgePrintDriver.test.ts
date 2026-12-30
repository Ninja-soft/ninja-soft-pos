// @vitest-environment node
// HW-01: driver de impresión por el puente local (TCP 9100 y serie).
// Lo puro (destino, bloques, vaciado, estado de papel, errores, elección del
// driver) más una prueba de punta a punta SIN hardware: el puente real
// (tools/bridge/bridge.mjs) en un puerto libre y un servidor TCP de Node que
// hace de térmica en el 9100 (como `nc -l 9100`).
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { startBridge } from "@/tools/bridge/bridge.mjs";
import {
  BridgePrintDriver,
  ESCPOS_TCP_PORT,
  PAPER_STATUS_QUERY,
  PRINT_CHUNK_BYTES,
  PrintDriverError,
  chunkBytes,
  drainMs,
  mapPrintError,
  parsePaperStatus,
  printOverTransport,
  printerBridgeTarget,
  wantsStatusQuery,
} from "@/lib/print/bridgeDriver";
import {
  PrinterRouterDriver,
  WebPrintFallbackDriver,
  selectPrintRoute,
  type PrintEnv,
} from "@/lib/print/driverSelect";
import { WebSerialPrintDriver } from "@/lib/print/webSerialDriver";
import {
  decodeEscpos,
  encodeTicket,
  testTicketLines,
} from "@/lib/print/escpos";
import {
  backoffMs,
  enqueue,
  markFailed,
  markPrinting,
  runQueueStep,
  toBase64,
  type PrintDriver,
  type PrintJob,
} from "@/lib/print/queue";
import type { Printer } from "@/lib/print/printers";
import type { ByteTransport } from "@/lib/payments/terminal/framing";
import { BridgeTransport } from "@/lib/payments/terminal/transports";
import { TerminalError } from "@/lib/payments/terminal/types";

const printer = (over: Partial<Printer> = {}): Printer => ({
  id: "p1",
  store_id: "s1",
  cash_register_id: null,
  name: "Térmica Caja 1",
  kind: "thermal_80",
  connection: "network",
  address: "127.0.0.1",
  active: true,
  notes: null,
  last_test_at: null,
  last_test_ok: null,
  ...over,
});

const job = (over: Partial<PrintJob> = {}): PrintJob => ({
  id: "j1",
  doc: "test",
  label: "Prueba",
  printerId: "p1",
  payload: "",
  status: "printing",
  attempts: 1,
  maxAttempts: 3,
  lastError: null,
  createdAt: 0,
  updatedAt: 0,
  nextAttemptAt: 0,
  ...over,
});

const ticket = () =>
  encodeTicket(
    testTicketLines({
      business: "Kiosco Prueba",
      register: "Caja 1",
      when: new Date(2026, 11, 29, 10, 0),
    }),
    {
      paper: 80,
      cut: "partial",
    },
  );

// ── Puro ─────────────────────────────────────────────────────────────────────

describe("printerBridgeTarget", () => {
  it("red: IP sola va al 9100, con puerto o tcp://", () => {
    expect(printerBridgeTarget(printer({ address: "192.168.0.50" }))).toEqual({
      kind: "tcp",
      host: "192.168.0.50",
      port: ESCPOS_TCP_PORT,
    });
    expect(
      printerBridgeTarget(printer({ address: " 192.168.0.50:9101 " })),
    ).toEqual({ kind: "tcp", host: "192.168.0.50", port: 9101 });
    expect(
      printerBridgeTarget(printer({ address: "tcp://termica.local:9100" })),
    ).toEqual({ kind: "tcp", host: "termica.local", port: 9100 });
  });
  it("red: rechaza direcciones que no son host:puerto", () => {
    for (const address of [
      "",
      null,
      "192.168.0.50:0",
      "192.168.0.50:70000",
      "http://x/y",
      "COM3",
      "un nombre",
    ])
      expect(printerBridgeTarget(printer({ address }))).toBeNull();
  });
  it("USB / Bluetooth: puerto serie con baudios opcionales (9600 por defecto)", () => {
    expect(
      printerBridgeTarget(printer({ connection: "usb", address: "com3" })),
    ).toEqual({ kind: "serial", path: "COM3", baudRate: 9600 });
    expect(
      printerBridgeTarget(
        printer({ connection: "usb", address: "COM4@19200" }),
      ),
    ).toEqual({ kind: "serial", path: "COM4", baudRate: 19200 });
    expect(
      printerBridgeTarget(
        printer({ connection: "bluetooth", address: "/dev/rfcomm0 115200" }),
      ),
    ).toEqual({
      kind: "serial",
      path: "/dev/rfcomm0",
      baudRate: 115200,
    });
    expect(
      printerBridgeTarget(
        printer({ connection: "usb", address: "USB de la PC de caja" }),
      ),
    ).toBeNull();
    expect(
      printerBridgeTarget(printer({ connection: "usb", address: "COM3@50" })),
    ).toBeNull();
  });
  it("del navegador: nunca va por el puente", () => {
    expect(
      printerBridgeTarget(
        printer({ connection: "browser", address: "192.168.0.50" }),
      ),
    ).toBeNull();
  });
});

describe("bloques, vaciado y estado de papel", () => {
  it("parte los bytes en bloques sin perder ni duplicar", () => {
    const bytes = new Uint8Array(PRINT_CHUNK_BYTES * 2 + 5).map(
      (_, i) => i & 0xff,
    );
    const parts = chunkBytes(bytes);
    expect(parts.map((p) => p.length)).toEqual([
      PRINT_CHUNK_BYTES,
      PRINT_CHUNK_BYTES,
      5,
    ]);
    expect(
      Array.from(new Uint8Array(parts.flatMap((p) => Array.from(p)))),
    ).toEqual(Array.from(bytes));
    expect(chunkBytes(new Uint8Array(0))).toEqual([]);
  });
  it("vaciado: margen fijo por red, por baudios en serie (con tope)", () => {
    expect(drainMs({ kind: "tcp", host: "h", port: 9100 }, 100_000)).toBe(150);
    expect(drainMs({ kind: "serial", path: "COM3", baudRate: 9600 }, 960)).toBe(
      1150,
    );
    expect(drainMs({ kind: "serial", path: "COM3" }, 960)).toBe(1150);
    expect(
      drainMs({ kind: "serial", path: "COM3", baudRate: 9600 }, 10_000_000),
    ).toBe(30_000);
  });
  it("DLE EOT 4: papel ok, por acabarse, sin papel y bytes que no son estado", () => {
    expect(Array.from(PAPER_STATUS_QUERY)).toEqual([0x10, 0x04, 0x04]);
    expect(parsePaperStatus(0x12)).toBe("ok");
    expect(parsePaperStatus(0x1e)).toBe("near_end");
    expect(parsePaperStatus(0x72)).toBe("out");
    expect(parsePaperStatus(0x7e)).toBe("out");
    expect(parsePaperStatus(0x41)).toBeNull();
    expect(parsePaperStatus(undefined)).toBeNull();
  });
  it("no se pregunta el estado a las etiquetas ZPL", () => {
    expect(wantsStatusQuery("sale_ticket")).toBe(true);
    expect(wantsStatusQuery("test")).toBe(true);
    expect(wantsStatusQuery("etiqueta_envio")).toBe(false);
    expect(wantsStatusQuery("label")).toBe(false);
  });
  it("decodeEscpos reconoce el pedido de estado sin imprimirlo", () => {
    const out = decodeEscpos(
      new Uint8Array([...PAPER_STATUS_QUERY, ...ticket()]),
    );
    expect(out.events[0]).toEqual({ kind: "status", n: 4 });
    expect(out.lines.some((l) => l.includes("?"))).toBe(false);
  });
});

describe("mapPrintError", () => {
  const cases: [unknown, string, boolean][] = [
    [new TerminalError("bridge_auth", "Token inválido"), "bridge_auth", false],
    [
      new TerminalError("timeout", "El puente local no respondió"),
      "timeout",
      true,
    ],
    [
      new TerminalError(
        "not_connected",
        "No se encontró el puente local: ¿está abierto en esta PC?",
      ),
      "bridge_missing",
      true,
    ],
    [
      new TerminalError("transport", "connect ECONNREFUSED 192.168.0.50:9100"),
      "offline",
      true,
    ],
    [
      new TerminalError("transport", "connect EHOSTUNREACH 192.168.0.50:9100"),
      "offline",
      true,
    ],
    [
      new TerminalError("transport", "connect ETIMEDOUT 192.168.0.50:9100"),
      "timeout",
      true,
    ],
    [
      new TerminalError("transport", "Opening COM9: File not found"),
      "offline",
      true,
    ],
    [
      new TerminalError("transport", "Opening COM3: Access denied"),
      "busy",
      true,
    ],
    [
      new TerminalError(
        "transport",
        "El puente ya está en uso por otra pestaña",
      ),
      "busy",
      true,
    ],
    [new TerminalError("busy", "El puerto está en uso"), "busy", true],
    [new TerminalError("transport", "Destino inválido"), "bad_target", false],
    [
      new TerminalError(
        "transport",
        "Falta el paquete serialport (npm i serialport en tools/bridge)",
      ),
      "unsupported",
      false,
    ],
    [
      new TerminalError("unsupported", "Este navegador no soporta Web Serial"),
      "unsupported",
      false,
    ],
    [new Error("algo raro"), "error", true],
  ];
  it.each(cases)("%s → %s", (e, code, retryable) => {
    const m = mapPrintError(e);
    expect(m).toBeInstanceOf(PrintDriverError);
    expect(m.code).toBe(code);
    expect(m.retryable).toBe(retryable);
    expect(m.message).toBeTruthy();
  });
});

describe("selectPrintRoute", () => {
  const env = (over: Partial<PrintEnv> = {}): PrintEnv => ({
    bridge: true,
    webSerial: true,
    serialPaired: () => false,
    ...over,
  });
  it("simulador y destinos que no son una impresora registrada → respaldo", () => {
    expect(selectPrintRoute("simulator", printer(), env())).toBe("fallback");
    expect(selectPrintRoute("label", undefined, env())).toBe("fallback");
  });
  it("red con puente → puente; sin puente → web print", () => {
    expect(selectPrintRoute("p1", printer(), env())).toBe("bridge");
    expect(selectPrintRoute("p1", printer(), env({ bridge: false }))).toBe(
      "web",
    );
    expect(
      selectPrintRoute("p1", printer({ address: "no es una ip" }), env()),
    ).toBe("web");
  });
  it("USB emparejada por Web Serial gana sobre el puente; sin emparejar usa el COM del puente", () => {
    const usb = printer({ connection: "usb", address: "COM3" });
    expect(selectPrintRoute("p1", usb, env({ serialPaired: () => true }))).toBe(
      "webserial",
    );
    expect(
      selectPrintRoute(
        "p1",
        usb,
        env({ serialPaired: () => true, webSerial: false }),
      ),
    ).toBe("bridge");
    expect(selectPrintRoute("p1", usb, env())).toBe("bridge");
    expect(selectPrintRoute("p1", usb, env({ bridge: false }))).toBe("web");
  });
  it("del navegador → web print aunque haya puente", () => {
    expect(
      selectPrintRoute("p1", printer({ connection: "browser" }), env()),
    ).toBe("web");
  });
  it("el router delega en el driver de la ruta", async () => {
    const calls: string[] = [];
    const d = (name: string): PrintDriver => ({
      print: async () => void calls.push(name),
    });
    const router = new PrinterRouterDriver({
      printers: () => [printer()],
      env: () => env(),
      drivers: {
        fallback: d("fallback"),
        bridge: d("bridge"),
        webserial: d("webserial"),
        web: d("web"),
      },
    });
    await router.print(job({ printerId: "p1" }), new Uint8Array());
    await router.print(job({ printerId: "simulator" }), new Uint8Array());
    expect(calls).toEqual(["bridge", "fallback"]);
  });
  it("web print: texto de los bytes; las etiquetas ZPL fallan sin reintento", async () => {
    const printed: string[][] = [];
    const web = new WebPrintFallbackDriver(
      (lines) => (printed.push(lines), true),
    );
    await web.print(job(), ticket());
    expect(printed[0]!.join("\n")).toContain("Kiosco Prueba");
    await expect(
      web.print(job({ doc: "etiqueta_envio" }), new Uint8Array([0x5e])),
    ).rejects.toMatchObject({ retryable: false });
  });
});

// ── Transporte en memoria ────────────────────────────────────────────────────

class FakeTransport implements ByteTransport {
  readonly kind = "memory" as const;
  readonly written: Uint8Array[] = [];
  opened = false;
  closed = 0;
  private listeners = new Set<(c: Uint8Array) => void>();
  constructor(
    private readonly behavior: {
      openError?: unknown;
      answer?: (data: Uint8Array) => number[] | null;
      dropAfterWrite?: boolean;
    } = {},
  ) {}
  get isOpen() {
    return this.opened;
  }
  async open() {
    if (this.behavior.openError) throw this.behavior.openError;
    this.opened = true;
  }
  async write(data: Uint8Array) {
    this.written.push(data.slice());
    const a = this.behavior.answer?.(data);
    if (a)
      setTimeout(
        () => this.listeners.forEach((cb) => cb(new Uint8Array(a))),
        1,
      );
    if (this.behavior.dropAfterWrite) this.opened = false;
  }
  onData(cb: (c: Uint8Array) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  async close() {
    this.opened = false;
    this.closed += 1;
  }
}

const isStatusQuery = (d: Uint8Array) =>
  d.length === 3 && d[0] === 0x10 && d[1] === 0x04;
const noSleep = async () => {};

describe("printOverTransport", () => {
  it("pregunta el papel, manda el ticket y cierra", async () => {
    const t = new FakeTransport({
      answer: (d) => (isStatusQuery(d) ? [0x12] : null),
    });
    await printOverTransport(t, ticket(), {
      statusQuery: true,
      statusTimeoutMs: 200,
      drainMs: 0,
      sleep: noSleep,
    });
    expect(isStatusQuery(t.written[0]!)).toBe(true);
    expect(decodeEscpos(t.written[1]!).lines.join("\n")).toContain(
      "Kiosco Prueba",
    );
    expect(t.closed).toBe(1);
  });
  it("sin papel: no imprime y falla con reintento", async () => {
    const t = new FakeTransport({
      answer: (d) => (isStatusQuery(d) ? [0x72] : null),
    });
    await expect(
      printOverTransport(t, ticket(), {
        statusQuery: true,
        statusTimeoutMs: 200,
        drainMs: 0,
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ code: "paper_out", retryable: true });
    expect(t.written).toHaveLength(1);
    expect(t.closed).toBe(1);
  });
  it("si la impresora no contesta el estado, imprime igual", async () => {
    const t = new FakeTransport();
    await printOverTransport(t, ticket(), {
      statusQuery: true,
      statusTimeoutMs: 20,
      drainMs: 0,
      sleep: noSleep,
    });
    expect(t.written).toHaveLength(2);
  });
  it("conexión cortada a mitad del trabajo", async () => {
    const t = new FakeTransport({ dropAfterWrite: true });
    await expect(
      printOverTransport(t, ticket(), {
        statusQuery: false,
        drainMs: 0,
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ code: "connection_lost" });
  });
  it("Web Serial sin emparejar: falla sin reintento", async () => {
    const d = new WebSerialPrintDriver({ match: () => null });
    await expect(d.print(job(), ticket())).rejects.toMatchObject({
      code: "unsupported",
      retryable: false,
    });
  });
  it("Web Serial emparejada: usa los baudios de la impresora", async () => {
    const t = new FakeTransport();
    const seen: number[] = [];
    const d = new WebSerialPrintDriver({
      match: () => ({ vendorId: 1, productId: 2, index: 0, name: "USB" }),
      settings: () => ({ baudRate: 19200 }),
      transport: (_m, s) => (seen.push(s.baudRate), t),
      statusTimeoutMs: 5,
      sleep: noSleep,
    });
    await d.print(job(), ticket());
    expect(seen).toEqual([19200]);
    expect(t.written.length).toBe(2);
  });
});

// ── Reintentos con espera creciente (fake timers) ────────────────────────────

describe("cola + BridgePrintDriver: reintentos", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("impresora apagada: reintenta a los 2 s y 4 s y queda fallida al tercer intento", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const driver = new BridgePrintDriver({
      auth: () => ({ url: "ws://127.0.0.1:1", token: "t".repeat(32) }),
      target: () => ({ kind: "tcp", host: "192.168.0.50", port: 9100 }),
      transport: () =>
        new FakeTransport({
          openError: new TerminalError(
            "transport",
            "connect ECONNREFUSED 192.168.0.50:9100",
          ),
        }),
      sleep: noSleep,
    });
    let q = enqueue(
      [],
      {
        id: "j1",
        doc: "test",
        label: "Prueba",
        printerId: "p1",
        payload: toBase64(ticket()),
      },
      Date.now(),
    );
    const get = () => q;
    const set = (n: PrintJob[]) => void (q = n);
    const waits: number[] = [];

    for (let attempt = 1; attempt <= 3; attempt++) {
      const before = Date.now();
      const done = await runQueueStep(get, set, driver);
      expect(done?.attempts).toBe(attempt);
      expect(done?.lastError).toMatch(/no responde/);
      if (attempt < 3) {
        expect(done?.status).toBe("pending");
        waits.push(done!.nextAttemptAt - before);
        // Antes de la espera no hay trabajo listo.
        expect(await runQueueStep(get, set, driver)).toBeNull();
        vi.advanceTimersByTime(done!.nextAttemptAt - Date.now());
      } else {
        expect(done?.status).toBe("failed");
      }
    }
    expect(waits).toEqual([backoffMs(1), backoffMs(2)]);
    expect(waits).toEqual([2_000, 4_000]);
  });

  it("token del puente inválido: queda fallido al primer intento", async () => {
    const driver = new BridgePrintDriver({
      auth: () => ({ url: "ws://127.0.0.1:1", token: "x" }),
      target: () => ({ kind: "tcp", host: "h", port: 9100 }),
      transport: () =>
        new FakeTransport({
          openError: new TerminalError("bridge_auth", "Token inválido"),
        }),
    });
    let q = enqueue(
      [],
      {
        id: "j1",
        doc: "test",
        label: "Prueba",
        printerId: "p1",
        payload: toBase64(ticket()),
      },
      0,
    );
    const done = await runQueueStep(
      () => q,
      (n) => void (q = n),
      driver,
      () => 0,
    );
    expect(done?.status).toBe("failed");
    expect(done?.attempts).toBe(1);
  });

  it("markFailed final no gasta los intentos que faltan", () => {
    const q = markPrinting(
      enqueue(
        [],
        { id: "a", doc: "test", label: "x", printerId: "p", payload: "" },
        0,
      ),
      "a",
      0,
    );
    expect(markFailed(q, "a", "e", 1)[0]!.status).toBe("pending");
    expect(markFailed(q, "a", "e", 1, true)[0]!.status).toBe("failed");
  });

  it("sin puente emparejado: falla sin reintento", async () => {
    const d = new BridgePrintDriver({ auth: () => null, target: () => null });
    await expect(d.print(job(), ticket())).rejects.toMatchObject({
      code: "bridge_auth",
      retryable: false,
    });
  });
});

// ── Punta a punta: puente real + térmica falsa en TCP ────────────────────────

const TOKEN = "token-de-prueba-de-al-menos-32-caracteres";
const ORIGIN = "http://localhost:3000";
type WsFactory = NonNullable<ConstructorParameters<typeof BridgeTransport>[1]>;
const nodeWs: WsFactory = (url) =>
  new WebSocket(url, {
    headers: { origin: ORIGIN },
  } as unknown as string[]) as unknown as ReturnType<WsFactory>;

function listen(server: net.Server | Server): Promise<number> {
  return new Promise((resolve) => {
    if (server.listening) resolve((server.address() as AddressInfo).port);
    else
      server.once("listening", () =>
        resolve((server.address() as AddressInfo).port),
      );
  });
}

/** Térmica falsa: guarda lo que recibe y, si se pide, contesta el estado. */
function fakePrinter(statusByte: number | null) {
  const received: Buffer[] = [];
  const server = net.createServer((s) => {
    s.on("data", (b) => {
      received.push(Buffer.from(b));
      if (statusByte != null && b.includes(0x10))
        s.write(Buffer.from([statusByte]));
    });
    s.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  return { server, received: () => new Uint8Array(Buffer.concat(received)) };
}

// El driver habla con el puente por WebSocket. Node 22 lo trae global; el job
// `quality` de CI corre en Node 20, donde no existe sin flag: ahí se omite este
// bloque (la lógica pura de arriba sí corre). Correrlo local con Node 22.
describe.skipIf(typeof globalThis.WebSocket === "undefined")("BridgePrintDriver contra el puente real (sin hardware)", () => {
  let bridge: Server;
  let bridgePort = 0;

  beforeAll(async () => {
    // bridge.mjs es JS: TS infiere mal el parámetro con default.
    const start = startBridge as unknown as (o: {
      port: number;
      token: string;
      log: () => void;
    }) => Server;
    bridge = start({ port: 0, token: TOKEN, log: () => {} });
    bridgePort = await listen(bridge);
  });
  afterAll(() => {
    bridge.close();
  });
  // El puente acepta una conexión a la vez: dejar que suelte la anterior.
  afterEach(() => new Promise((r) => setTimeout(r, 100)));

  const driverFor = (port: number, token = TOKEN) =>
    new BridgePrintDriver({
      auth: () => ({ url: `ws://127.0.0.1:${bridgePort}`, token }),
      target: () =>
        printerBridgeTarget(printer({ address: `127.0.0.1:${port}` })),
      wsFactory: nodeWs,
      statusTimeoutMs: 300,
    });

  it("el ticket de prueba llega por TCP y decodeEscpos lo lee", async () => {
    const p = fakePrinter(0x12);
    const port = await listen(p.server);
    try {
      await driverFor(port).print(job(), ticket());
      await new Promise((r) => setTimeout(r, 50));
      const got = decodeEscpos(p.received());
      expect(got.events[0]).toEqual({ kind: "status", n: 4 });
      expect(got.lines.join("\n")).toContain("Kiosco Prueba");
      expect(got.events.some((e) => e.kind === "cut" && e.partial)).toBe(true);
    } finally {
      p.server.close();
    }
  });

  it("una térmica que no contesta el estado igual recibe el ticket (como nc -l 9100)", async () => {
    const p = fakePrinter(null);
    const port = await listen(p.server);
    try {
      await driverFor(port).print(job(), ticket());
      await new Promise((r) => setTimeout(r, 50));
      expect(decodeEscpos(p.received()).lines.join("\n")).toContain("Caja 1");
    } finally {
      p.server.close();
    }
  });

  it("sin papel: el puente trae el estado y no se imprime el ticket", async () => {
    const p = fakePrinter(0x72);
    const port = await listen(p.server);
    try {
      await expect(
        driverFor(port).print(job(), ticket()),
      ).rejects.toMatchObject({ code: "paper_out" });
      await new Promise((r) => setTimeout(r, 50));
      expect(Array.from(p.received())).toEqual(Array.from(PAPER_STATUS_QUERY));
    } finally {
      p.server.close();
    }
  });

  it("impresora apagada (nadie en el puerto) → desconectada, con reintento", async () => {
    const tmp = net.createServer();
    tmp.listen(0, "127.0.0.1");
    const port = await listen(tmp);
    await new Promise<void>((r) => tmp.close(() => r()));
    await expect(driverFor(port).print(job(), ticket())).rejects.toMatchObject({
      code: "offline",
      retryable: true,
    });
  });

  it("token equivocado → sin reintento", async () => {
    await expect(
      driverFor(9, "otro-token-equivocado-de-32-caracteres!!").print(
        job(),
        ticket(),
      ),
    ).rejects.toMatchObject({
      code: "bridge_auth",
      retryable: false,
    });
  });

  it("puente cerrado → 'no se encontró el puente'", async () => {
    const d = new BridgePrintDriver({
      auth: () => ({ url: "ws://127.0.0.1:1", token: TOKEN }),
      target: () => ({ kind: "tcp", host: "127.0.0.1", port: 9100 }),
      wsFactory: nodeWs,
    });
    await expect(d.print(job(), ticket())).rejects.toMatchObject({
      code: "bridge_missing",
      retryable: true,
    });
  });
});
