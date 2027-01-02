import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FrameSplitter,
  SCALE_PROTOCOLS,
  parseFrame,
  protocolDefaults,
  type FrameResult,
} from "@/lib/hardware/scale/protocols";
import { formatKg, netWeight } from "@/lib/hardware/scale/stable";
import { ScaleReader, ScaleSimulatorTransport } from "@/lib/hardware/devices";
import { CR, ETX, LF, SCALE_FIXTURES, STX, WRONG_BAUD, type CaseKind } from "@/tests/fixtures/scale";

// HW-09 (ADR-063): tramas de referencia por preset (tests/fixtures/scale) y
// casos borde reproducidos con el simulador. Ningún preset cambia su parser
// sin que falle alguno de estos casos.

const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function parseChunks(chunks: string[], protocol: (typeof SCALE_FIXTURES)[number]["protocol"]): FrameResult[] {
  const sp = new FrameSplitter();
  const cfg = protocolDefaults(protocol);
  return chunks.flatMap((c) => sp.push(enc(c))).map((f) => parseFrame(f, cfg));
}

const ALL_KINDS: CaseKind[] = [
  "estable",
  "inestable",
  "negativo",
  "sobrecarga",
  "tara",
  "partida",
  "basura_antes_stx",
  "baudios",
];

describe.each(SCALE_FIXTURES)("tramas de referencia · $protocol", (fx) => {
  it.each(fx.cases)("$kind · $name", (c) => {
    const got = parseChunks(c.chunks, fx.protocol);
    expect(got).toEqual(c.frames);
    // Sin -0: la pantalla mostraría "-0,000 kg".
    for (const r of got) if ("weightKg" in r) expect(Object.is(r.weightKg, -0)).toBe(false);
  });

  it("cita su fuente y cubre todos los casos borde", () => {
    expect(fx.source.trim().length).toBeGreaterThan(10);
    expect(new Set(fx.cases.map((c) => c.kind))).toEqual(new Set(ALL_KINDS));
  });

  it("el estado del fixture coincide con el del preset", () => {
    // Un preset pasa a `verified: true` sólo con tramas confirmadas con el equipo.
    const verified = fx.status === "confirmado";
    if (fx.protocol !== "generic") expect(SCALE_PROTOCOLS[fx.protocol].verified).toBe(verified);
  });
});

describe("cero negativo", () => {
  it("el neto no queda en -0 por redondeo", () => {
    expect(Object.is(netWeight(0.35, 0.3504), -0)).toBe(false);
    expect(formatKg(netWeight(0.35, 0.3504))).toBe("0,000 kg");
  });

  it("una trama -0.000 se muestra 0,000 kg", () => {
    const r = parseFrame("ST,GS,-0000.000kg", protocolDefaults("generic"));
    expect("weightKg" in r && formatKg(r.weightKg)).toBe("0,000 kg");
  });
});

describe("ScaleSimulatorTransport · secuencias grabadas", () => {
  afterEach(() => vi.useRealTimers());

  it("en continuo reproduce la secuencia y después vuelve a la trama generada", async () => {
    vi.useFakeTimers();
    const sim = new ScaleSimulatorTransport(100, 0);
    const raw: string[] = [];
    const r = new ScaleReader(sim, protocolDefaults("kretz"));
    r.onReading((x) => raw.push(x.raw));
    sim.play([`  0.750 kg${CR}${LF}`, `  0.751 kg${CR}${LF}`]);
    expect(sim.pending).toBe(2);
    await r.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(sim.pending).toBe(0);
    expect(raw.slice(0, 2)).toEqual(["  0.750 kg", "  0.751 kg"]);
    // El simulador vuelve a su formato ("ST,GS,+0000.350kg"), que Kretz también lee.
    expect(raw[2]).toMatch(/^ST,GS,/);
    await r.stop();
  });

  it("a pedido: cada ENQ de Systel recibe la próxima trama grabada y estabiliza por software", async () => {
    vi.useFakeTimers();
    let now = 0;
    const sim = new ScaleSimulatorTransport(null);
    const written: number[][] = [];
    const origWrite = sim.write.bind(sim);
    sim.write = async (d?: Uint8Array) => {
      written.push([...(d ?? [])]);
      return origWrite();
    };
    const r = new ScaleReader(sim, { ...protocolDefaults("systel"), pollMs: 100 }, undefined, () => now);
    sim.play([`${STX}00310${ETX}`, `${STX}00500${ETX}`, `${STX}00500${ETX}`, `${STX}00500${ETX}`, `${STX}00500${ETX}`]);
    await r.start();
    for (let i = 0; i < 5; i++) {
      now += 150;
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(written[0]).toEqual([5]);
    expect(sim.pending).toBe(0);
    expect(r.reading).toMatchObject({ grossKg: 0.5, stable: true, raw: "00500" });
    await r.stop();
  });

  it("trama partida en dos envíos arma una sola lectura", async () => {
    vi.useFakeTimers();
    const sim = new ScaleSimulatorTransport(100);
    const r = new ScaleReader(sim, protocolDefaults("moretti"));
    const seen: number[] = [];
    r.onReading((x) => seen.push(x.grossKg));
    sim.play([`P   1,`, `250${CR}`]);
    await r.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(seen[0]).toBe(1.25);
    await r.stop();
  });

  it("basura y velocidad equivocada no generan lecturas ni errores", async () => {
    vi.useFakeTimers();
    const sim = new ScaleSimulatorTransport(100);
    const r = new ScaleReader(sim, protocolDefaults("systel"));
    const seen: number[] = [];
    const errs: string[] = [];
    r.onReading((x) => seen.push(x.grossKg));
    r.onError((e) => errs.push(e));
    sim.play([`${WRONG_BAUD}${CR}`, `zz${WRONG_BAUD}`, `${STX}00250${ETX}`]);
    await r.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(seen[0]).toBe(0.25);
    expect(errs).toEqual([]);
    await r.stop();
  });

  it("sobrecarga grabada se avisa y no pisa la última lectura", async () => {
    vi.useFakeTimers();
    const sim = new ScaleSimulatorTransport(100);
    const r = new ScaleReader(sim, protocolDefaults("kretz"));
    const errs: string[] = [];
    r.onError((e) => errs.push(e));
    sim.play([`  2.000 kg${CR}`, `  OVER${CR}`]);
    await r.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(errs).toEqual(["overload"]);
    expect(r.reading?.grossKg).toBe(2);
    await r.stop();
  });

  it("tara del POS sobre tramas grabadas: neto y -0 en cero", async () => {
    vi.useFakeTimers();
    const sim = new ScaleSimulatorTransport(100);
    const r = new ScaleReader(sim, protocolDefaults("kretz"));
    sim.play([`  0.050 kg${CR}`, `  0.050 kg${CR}`, `  1.300 kg${CR}`, `-  0.000 kg${CR}`]);
    await r.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(r.reading?.grossKg).toBe(0.05);
    expect(r.tareNow()).toBe(0.05);
    await vi.advanceTimersByTimeAsync(100);
    expect(r.reading).toMatchObject({ netKg: 0, tareKg: 0.05 });
    await vi.advanceTimersByTimeAsync(100);
    expect(r.reading?.netKg).toBe(1.25);
    r.setTare(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(formatKg(r.reading!.netKg)).toBe("0,000 kg");
    await r.stop();
  });

  it("acepta chunks en bytes y strings latin1 (un byte por carácter)", async () => {
    const sim = new ScaleSimulatorTransport(null);
    const got: number[][] = [];
    sim.onData((c) => got.push([...c]));
    sim.play([new Uint8Array([2, 0x30, 3]), "\xff\r"]);
    await sim.open();
    vi.useFakeTimers();
    await sim.write();
    await sim.write();
    await vi.advanceTimersByTimeAsync(20);
    expect(got).toEqual([
      [2, 0x30, 3],
      [0xff, 13],
    ]);
    await sim.close();
  });
});
