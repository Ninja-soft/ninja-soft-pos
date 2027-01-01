// HW-05 (ADR-318): visor de cliente de 2 líneas. Formato de 20 columnas,
// acentos a ASCII, alineación del precio, comandos DM-D y CD5220, mapeo desde
// la pantalla del cliente, throttle y transporte fake = emulador.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  POLE_COLS,
  decodePole,
  encodePoleFor,
  poleLines,
  poleMoney,
  poleText,
} from "@/lib/hardware/poleDisplay";
import { POLE_TEST_STEPS, PoleDisplaySender, poleStateFromDisplay } from "@/lib/hardware/poleDriver";
import {
  DEFAULT_POLE_DEVICE,
  emptyRegisterHardware,
  pairingProblem,
  parsePoleDevice,
  parseRegisterHardware,
  parseStoreHardware,
  poleDeviceProblem,
  serializePoleDevice,
} from "@/lib/hardware/config";
import { DrawerSimulatorTransport, poleDisplayTransport } from "@/lib/hardware/devices";
import { EMPTY_BRANDING, idleState, onLocalDisplayState, publishDisplayState, type DisplayState } from "@/lib/pos/customerDisplay";
import type { ByteTransport } from "@/lib/payments/terminal/framing";

const cart = (lines: { id: string; name: string; qty: number; price: number }[], extra: Partial<DisplayState> = {}): DisplayState => {
  const l = lines.map((x) => ({
    lineId: x.id,
    name: x.name,
    unit: "un",
    quantity: x.qty,
    unitPrice: x.price,
    lineTotal: x.qty * x.price,
  }));
  const total = l.reduce((a, b) => a + b.lineTotal, 0);
  return { ...idleState(EMPTY_BRANDING), phase: "cart", lines: l, subtotal: total, total, ...extra };
};

class FakeTransport implements ByteTransport {
  readonly kind = "memory" as const;
  writes: Uint8Array[] = [];
  opened = false;
  fail = false;
  get isOpen() {
    return this.opened;
  }
  async open() {
    if (this.fail) throw new Error("puerto ocupado");
    this.opened = true;
  }
  async write(d: Uint8Array) {
    if (this.fail) throw new Error("puerto ocupado");
    this.writes.push(d);
  }
  onData() {
    return () => {};
  }
  async close() {
    this.opened = false;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("líneas de 20 columnas", () => {
  it("siempre dos líneas de exactamente 20 caracteres", () => {
    for (const { state } of POLE_TEST_STEPS) {
      const l = poleLines(state, "Almacén Ñandú de la esquina larguísimo");
      expect(l).toHaveLength(2);
      expect(l[0]).toHaveLength(POLE_COLS);
      expect(l[1]).toHaveLength(POLE_COLS);
    }
  });

  it("acentos y eñes van a ASCII; lo que no existe en el visor es ?", () => {
    expect(poleText("Ñoquis de maíz ¿ok? — €")).toBe("Noquis de maiz ?ok? ? ?");
    const [l1] = poleLines({ kind: "item", name: "Café con leche", qty: 1, price: 900, total: 900 });
    expect(l1.trim()).toBe("Cafe con leche");
    expect([...l1].every((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) < 0x7f)).toBe(true);
  });

  it("el precio queda alineado a la derecha y el nombre se corta antes", () => {
    const [, l2] = poleLines({ kind: "item", name: "X", qty: 3, price: 1250.5, total: 3751.5 });
    expect(l2.endsWith(poleMoney(3751.5))).toBe(true);
    expect(l2.startsWith("3 x")).toBe(true);
    const [p1, p2] = poleLines({ kind: "change", paid: 100000, change: 1234.56 });
    expect(p1.startsWith("PAGO")).toBe(true);
    expect(p1.endsWith("$100.000,00")).toBe(true);
    expect(p2.endsWith("$1.234,56")).toBe(true);
    // Un monto que no entra no pisa la etiqueta más allá de 20.
    expect(poleLines({ kind: "total", total: 123456789012 })[1]).toHaveLength(20);
  });
});

describe("comandos", () => {
  const lines = poleLines({ kind: "total", total: 6500 });

  it("DM-D: ESC @, CLR, línea 1, US $ 1 2, línea 2", () => {
    const b = encodePoleFor(lines, "dmd");
    expect([...b.slice(0, 3)]).toEqual([0x1b, 0x40, 0x0c]);
    expect([...b.slice(23, 27)]).toEqual([0x1f, 0x24, 1, 2]);
    expect(decodePole(b)).toEqual(lines);
  });

  it("CD5220: ESC Q A ... CR y ESC Q B ... CR", () => {
    const b = encodePoleFor(lines, "cd5220");
    expect([...b.slice(0, 6)]).toEqual([0x1b, 0x40, 0x0c, 0x1b, 0x51, 0x41]);
    expect(b[26]).toBe(0x0d);
    expect([...b.slice(27, 30)]).toEqual([0x1b, 0x51, 0x42]);
    expect(b[b.length - 1]).toBe(0x0d);
    expect(b.length).toBe(3 + (3 + 20 + 1) * 2);
    expect(decodePole(b)).toEqual(lines);
  });

  it("los bytes de texto son ASCII de 7 bits aunque llegue un acento", () => {
    const b = encodePoleFor(["Pañuelo", "Ñ"], "cd5220");
    expect([...b].every((x) => x < 0x80)).toBe(true);
    expect(decodePole(b)[0].trim()).toBe("Panuelo");
  });
});

describe("poleStateFromDisplay", () => {
  it("espera, ítem nuevo, cantidad cambiada, línea borrada → total", () => {
    expect(poleStateFromDisplay(idleState(EMPTY_BRANDING)).kind).toBe("idle");
    const a = cart([{ id: "1", name: "Yerba", qty: 1, price: 3000 }]);
    expect(poleStateFromDisplay(a, null)).toMatchObject({ kind: "item", name: "Yerba", qty: 1, price: 3000 });
    const b = cart([
      { id: "1", name: "Yerba", qty: 1, price: 3000 },
      { id: "2", name: "Azúcar", qty: 1, price: 1200 },
    ]);
    expect(poleStateFromDisplay(b, a)).toMatchObject({ kind: "item", name: "Azúcar" });
    const c = cart([
      { id: "1", name: "Yerba", qty: 3, price: 3000 },
      { id: "2", name: "Azúcar", qty: 1, price: 1200 },
    ]);
    expect(poleStateFromDisplay(c, b)).toMatchObject({ kind: "item", name: "Yerba", qty: 3, price: 3000 });
    const d = cart([{ id: "2", name: "Azúcar", qty: 1, price: 1200 }]);
    expect(poleStateFromDisplay(d, c)).toEqual({ kind: "total", total: 1200 });
  });

  it("cobrando muestra el total; al cerrar, vuelto o gracias", () => {
    const a = cart([{ id: "1", name: "Yerba", qty: 1, price: 3000 }]);
    expect(poleStateFromDisplay({ ...a, phase: "paying" })).toEqual({ kind: "total", total: 3000 });
    expect(poleStateFromDisplay({ ...a, phase: "paid", change: 2000 })).toEqual({ kind: "change", paid: 5000, change: 2000 });
    expect(poleStateFromDisplay({ ...a, phase: "paid", change: 0 })).toMatchObject({ kind: "thanks" });
  });

  it("los estados publicados llegan a los oyentes de la misma pestaña", () => {
    const got: DisplayState[] = [];
    const off = onLocalDisplayState((s) => got.push(s));
    const boom = onLocalDisplayState(() => {
      throw new Error("visor roto");
    });
    expect(() => publishDisplayState(idleState(EMPTY_BRANDING))).not.toThrow();
    off();
    boom();
    publishDisplayState(idleState(EMPTY_BRANDING));
    expect(got).toHaveLength(1);
  });
});

describe("PoleDisplaySender (transporte fake)", () => {
  it("el emulador y el transporte fake reciben las mismas líneas", async () => {
    for (const protocol of ["dmd", "cd5220"] as const) {
      const t = new FakeTransport();
      const s = new PoleDisplaySender(t, { protocol, business: "Kiosco Ñandú", throttleMs: 0 });
      for (const step of POLE_TEST_STEPS) {
        s.push(step.state);
        await s.flush();
        const emulator = decodePole(encodePoleFor(poleLines(step.state, "Kiosco Ñandú"), protocol));
        expect(decodePole(t.writes[t.writes.length - 1]!)).toEqual(emulator);
        expect(s.lastLines).toEqual(emulator);
      }
      expect(t.writes).toHaveLength(POLE_TEST_STEPS.length);
      await s.close();
      expect(t.isOpen).toBe(false);
    }
  });

  it("throttle de 150 ms: el primero sale ya, los del medio se juntan en el último", async () => {
    vi.useFakeTimers();
    let now = 0;
    const t = new FakeTransport();
    const s = new PoleDisplaySender(t, { now: () => now });
    s.push({ kind: "total", total: 1 });
    await s.flush();
    expect(t.writes).toHaveLength(1);
    s.push({ kind: "total", total: 2 });
    s.push({ kind: "total", total: 3 });
    now = 100;
    await vi.advanceTimersByTimeAsync(100);
    expect(t.writes).toHaveLength(1);
    now = 150;
    await vi.advanceTimersByTimeAsync(60);
    await s.flush();
    expect(t.writes).toHaveLength(2);
    expect(decodePole(t.writes[1]!)[1].trim()).toBe(poleMoney(3));
  });

  it("no repite lo que ya está en pantalla", async () => {
    const t = new FakeTransport();
    const s = new PoleDisplaySender(t, { throttleMs: 0 });
    s.push({ kind: "total", total: 10 });
    await s.flush();
    s.push({ kind: "total", total: 10 });
    await s.flush();
    expect(t.writes).toHaveLength(1);
  });

  it("si el visor falla no tira: avisa y reintenta después", async () => {
    let now = 0;
    const t = new FakeTransport();
    t.fail = true;
    const errors: string[] = [];
    const s = new PoleDisplaySender(t, { throttleMs: 0, retryMs: 5000, now: () => now, onError: (m) => errors.push(m) });
    s.push({ kind: "total", total: 10 });
    await expect(s.flush()).resolves.toBeUndefined();
    expect(errors).toEqual(["puerto ocupado"]);
    t.fail = false;
    now = 1000;
    s.push({ kind: "total", total: 11 });
    await s.flush();
    expect(t.writes).toHaveLength(0);
    now = 6000;
    s.push({ kind: "total", total: 12 });
    await s.flush();
    expect(t.writes).toHaveLength(1);
  });
});

describe("configuración del visor por caja", () => {
  it("apagado por defecto: sin flag del negocio y sin visor en la caja", () => {
    expect(parseStoreHardware(null).poleDisplayEnabled).toBe(false);
    expect(parseStoreHardware({ pole_display_enabled: true }).poleDisplayEnabled).toBe(true);
    expect(emptyRegisterHardware("r", "s").poleDisplay).toEqual(DEFAULT_POLE_DEVICE);
    expect(parseRegisterHardware({ cash_register_id: "r", store_id: "s" }).poleDisplay.transport).toBe("none");
  });

  it("sanea lo que llega y serializa sin red", () => {
    expect(parsePoleDevice({ transport: "bluetooth", protocol: "raro", baud: 7 })).toEqual(DEFAULT_POLE_DEVICE);
    const d = parsePoleDevice({ transport: "bridge", protocol: "cd5220", baud: 19200, bridge_kind: "serial", bridge_path: "COM4" });
    expect(d).toEqual({ transport: "bridge", protocol: "cd5220", baud: 19200, bridge: { kind: "serial", path: "COM4" } });
    expect(serializePoleDevice(d)).toEqual({
      transport: "bridge",
      protocol: "cd5220",
      baud: 19200,
      bridge_kind: "serial",
      bridge_path: "COM4",
    });
    expect(serializePoleDevice({ ...d, bridge: { kind: "tcp", host: "10.0.0.1", port: 9100 } })).not.toHaveProperty("bridge_kind");
    expect(poleDeviceProblem({ ...d, bridge: null })).toMatch(/puerto/);
    expect(poleDeviceProblem(d)).toBeNull();
  });

  it("transportes: simulador, sin visor, sin emparejar y puente sin token", () => {
    expect(poleDisplayTransport({ ...DEFAULT_POLE_DEVICE, transport: "simulator" }, null, null)).toBeInstanceOf(
      DrawerSimulatorTransport,
    );
    expect(() => poleDisplayTransport(DEFAULT_POLE_DEVICE, null, null)).toThrow(/no tiene visor/);
    expect(() => poleDisplayTransport({ ...DEFAULT_POLE_DEVICE, transport: "webserial" }, null, null)).toThrow(/emparejar/);
    expect(() =>
      poleDisplayTransport({ ...DEFAULT_POLE_DEVICE, transport: "bridge", bridge: { kind: "serial", path: "COM4" } }, null, null),
    ).toThrow(/puente/);
    expect(pairingProblem("none", null, null)).toBeNull();
    expect(pairingProblem("webserial", null, null)).toMatch(/Emparejar/);
  });
});
