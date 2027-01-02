// HW-08 (criterio de H23): 100 lecturas seguidas del lector USB/Bluetooth sin
// pérdidas ni duplicados, con tiempos reales de un lector tipo teclado
// (tests/fixtures/scanner/wedge.ts) y fake timers: sin esperas reales.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, renderHook } from "@testing-library/react";
import { stripScannedCode, useScanner, type ScanInfo } from "@/modules/pos/useScanner";
import { distinctEans, gs1CheckDigit, humanType, press, useWedgeClock, wedgeScan } from "@/tests/fixtures/scanner/wedge";

const EANS = distinctEans(100);
// Pausa entre un producto y el siguiente: la persona mueve el lector.
const BETWEEN_MS = 350;

function scanAll(codes: string[], opts?: Parameters<typeof wedgeScan>[1]) {
  for (const c of codes) {
    vi.advanceTimersByTime(BETWEEN_MS);
    wedgeScan(c, opts);
  }
}

beforeEach(() => useWedgeClock());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("fixture de EAN", () => {
  it("100 EAN-13 distintos y con dígito verificador válido", () => {
    expect(new Set(EANS).size).toBe(100);
    for (const e of EANS) {
      expect(e).toMatch(/^779\d{10}$/);
      expect(Number(e[12])).toBe(gs1CheckDigit(e.slice(0, 12)));
    }
  });
});

describe("useScanner · 100 lecturas seguidas", () => {
  it("sin foco: 100 EAN a 8 ms por tecla + Enter → 100 onScan, en orden y sin duplicados", () => {
    const onScan = vi.fn();
    const onRaw = vi.fn<(i: ScanInfo) => void>();
    renderHook(() => useScanner(onScan, { onRaw }));
    scanAll(EANS);
    expect(onScan).toHaveBeenCalledTimes(100);
    expect(onScan.mock.calls.map((c) => c[0])).toEqual(EANS);
    expect(onRaw.mock.calls.filter(([i]) => i.duplicate)).toHaveLength(0);
    const info = onRaw.mock.calls[0]![0];
    expect(info).toMatchObject({ length: 13, format: "EAN-13", duplicate: false });
    expect(info.avgGapMs).toBeLessThan(10);
  });

  it("con foco en un input: 100 onScan y el Enter del lector no llega al input", () => {
    const onScan = vi.fn();
    const inputEnter = vi.fn();
    const { getByRole } = render(<input aria-label="buscar" onKeyDown={(e) => e.key === "Enter" && inputEnter()} />);
    const input = getByRole("textbox") as HTMLInputElement;
    renderHook(() => useScanner(onScan));
    input.focus();
    scanAll(EANS);
    expect(onScan.mock.calls.map((c) => c[0])).toEqual(EANS);
    expect(inputEnter).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input); // no pierde el foco
  });

  it.each([2, 5, 15, 30])("ráfaga a %i ms por tecla: 100 lecturas", (charMs) => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    scanAll(EANS, { charMs });
    expect(onScan).toHaveBeenCalledTimes(100);
    expect(new Set(onScan.mock.calls.map((c) => c[0])).size).toBe(100);
  });

  it("lecturas pegadas (el lector en modo continuo, 0 ms entre códigos)", () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    for (const c of EANS) wedgeScan(c);
    expect(onScan.mock.calls.map((c) => c[0])).toEqual(EANS);
  });

  it("tecleo humano intercalado no se mezcla con las lecturas ni dispara lecturas", () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    EANS.forEach((c, i) => {
      vi.advanceTimersByTime(BETWEEN_MS);
      if (i % 10 === 0) humanType("yerba", { enter: true });
      if (i % 10 === 5) humanType("12");
      // Entre la última tecla de la persona y el gatillo pasan cientos de ms.
      vi.advanceTimersByTime(BETWEEN_MS);
      wedgeScan(c);
    });
    expect(onScan.mock.calls.map((c) => c[0])).toEqual(EANS);
  });

  it("una persona tipeando un código + Enter no es un escaneo", () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    humanType("7791234567890", { enter: true });
    humanType("abc", { charMs: 60, enter: true });
    expect(onScan).not.toHaveBeenCalled();
  });

  it("gap de 50 ms o más corta la ráfaga: no se acepta una lectura parcial", () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    wedgeScan(EANS[0]!, { charMs: 51 });
    expect(onScan).not.toHaveBeenCalled();
  });
});

describe("useScanner · anti-duplicado", () => {
  it("el mismo código dentro de la ventana dispara 1 lectura (y se marca duplicado)", () => {
    const onScan = vi.fn();
    const onRaw = vi.fn<(i: ScanInfo) => void>();
    renderHook(() => useScanner(onScan, { onRaw, dupMs: 1500 }));
    wedgeScan(EANS[0]!);
    vi.advanceTimersByTime(300);
    wedgeScan(EANS[0]!);
    vi.advanceTimersByTime(300);
    wedgeScan(EANS[0]!);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onRaw.mock.calls.map(([i]) => i.duplicate)).toEqual([false, true, true]);
  });

  it("fuera de la ventana vuelve a leer (dos unidades del mismo producto)", () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan, { dupMs: 1500 }));
    wedgeScan(EANS[0]!);
    vi.advanceTimersByTime(1600);
    wedgeScan(EANS[0]!);
    expect(onScan).toHaveBeenCalledTimes(2);
  });

  it("dupMs = 0 apaga el anti-duplicado", () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan, { dupMs: 0 }));
    wedgeScan(EANS[0]!);
    wedgeScan(EANS[0]!);
    expect(onScan).toHaveBeenCalledTimes(2);
  });

  it("un duplicado con foco en un input tampoco dispara el Enter del input", () => {
    const inputEnter = vi.fn();
    const { getByRole } = render(<input onKeyDown={(e) => e.key === "Enter" && inputEnter()} />);
    renderHook(() => useScanner(() => {}));
    (getByRole("textbox") as HTMLInputElement).focus();
    wedgeScan(EANS[0]!);
    wedgeScan(EANS[0]!);
    expect(inputEnter).not.toHaveBeenCalled();
  });
});

describe("useScanner · terminador y perfil del lector", () => {
  it("Tab + Enter: el Tab se ignora y la lectura entra igual", () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    scanAll(EANS.slice(0, 10), { terminator: "TabEnter" });
    expect(onScan.mock.calls.map((c) => c[0])).toEqual(EANS.slice(0, 10));
  });

  it("sólo Tab: no es una lectura (el terminador soportado es Enter) y no deja basura", () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan));
    wedgeScan(EANS[0]!, { terminator: "Tab" });
    vi.advanceTimersByTime(BETWEEN_MS);
    wedgeScan(EANS[1]!); // el siguiente con Enter sale limpio, sin el anterior pegado
    expect(onScan.mock.calls).toEqual([[EANS[1]]]);
  });

  it("prefijo y sufijo del perfil se limpian en las 100 lecturas", () => {
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan, { prefix: "]E0", suffix: "#" }));
    scanAll(EANS, { prefix: "]E0", suffix: "#" });
    expect(onScan.mock.calls.map((c) => c[0])).toEqual(EANS);
  });

  it("QR de cliente y de cobro (NSP1:cu: / NSP1:pc:) entran como una lectura", () => {
    const onRaw = vi.fn<(i: ScanInfo) => void>();
    const onScan = vi.fn();
    renderHook(() => useScanner(onScan, { onRaw }));
    wedgeScan("NSP1:cu:9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f", { charMs: 4 });
    vi.advanceTimersByTime(BETWEEN_MS);
    wedgeScan("NSP1:pc:3f2b8c1e-9a4d-4b6f-8e21-7c5d0a9b1e42", { charMs: 4 });
    expect(onScan).toHaveBeenCalledTimes(2);
    expect(onRaw.mock.calls.map(([i]) => i.format)).toEqual(["QR de cliente (NinjaSoft)", "QR de cobro (NinjaSoft)"]);
  });

  it("deshabilitado no lee; un Enter suelto no es una lectura", () => {
    const onScan = vi.fn();
    const { rerender } = renderHook(({ enabled }) => useScanner(onScan, { enabled }), {
      initialProps: { enabled: false },
    });
    wedgeScan(EANS[0]!);
    expect(onScan).not.toHaveBeenCalled();
    rerender({ enabled: true });
    vi.advanceTimersByTime(BETWEEN_MS);
    wedgeScan(EANS[1]!);
    expect(onScan).toHaveBeenCalledTimes(1);
    press("Enter"); // Enter suelto, sin ráfaga: nada
    expect(onScan).toHaveBeenCalledTimes(1);
  });
});

describe("stripScannedCode", () => {
  it("saca el código del final y conserva lo tipeado antes", () => {
    expect(stripScannedCode("7791234567890", "7791234567890")).toBe("");
    expect(stripScannedCode("3x7791234567890", "7791234567890")).toBe("3x");
    expect(stripScannedCode("yerba", "7791234567890")).toBe("yerba");
    expect(stripScannedCode("", "7791234567890")).toBe("");
  });
});
