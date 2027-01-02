// HW-08 (criterio de H23): "un lector USB escanea 100 productos seguidos sin
// perder foco ni duplicar lecturas; un móvil usa cámara como fallback".
//
// 1) Caja rápida con el foco en la búsqueda, cableada igual que
//    app/(app)/pos/page.tsx (useScanner + Enter del campo = quickEnter).
//    Bug encontrado: el Enter del lector disparaba los dos caminos y cada
//    producto entraba dos veces. 2) Cámara con BarcodeDetector mockeado.
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { QuickScanPane } from "@/components/pos/screen/QuickScanPane";
import { BarcodeScanner } from "@/components/pos/BarcodeScanner";
import { stripScannedCode, useScanner } from "@/modules/pos/useScanner";
import { distinctEans, humanType, useWedgeClock, wedgeScan } from "@/tests/fixtures/scanner/wedge";

const EANS = distinctEans(100);

function stubMatchMedia() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
}

// Espejo del POS: addByCode es el único lugar que agrega al carrito.
function CajaRapida({ add }: { add: (code: string) => void }) {
  const [search, setSearch] = useState("");
  useScanner((code) => {
    setSearch((s) => stripScannedCode(s, code));
    add(code);
  });
  function quickEnter() {
    const code = search.trim();
    if (!code) return;
    add(code);
    setSearch("");
  }
  return (
    <QuickScanPane
      search={search}
      onSearch={setSearch}
      onScan={() => {}}
      onEnter={quickEnter}
      pendingQty={1}
      onClearQty={() => {}}
      results={[]}
      onPick={() => {}}
      canFreeSale={false}
      onFreeSale={() => {}}
      ticket={null}
    />
  );
}

describe("Caja rápida · 100 lecturas con el foco en la búsqueda", () => {
  beforeEach(() => {
    stubMatchMedia();
    useWedgeClock();
  });
  afterEach(() => vi.useRealTimers());

  it("100 productos, 1 vez cada uno, el campo queda limpio y con foco", () => {
    const add = vi.fn();
    render(<CajaRapida add={add} />);
    const input = screen.getByRole("textbox", { name: "Buscar producto" }) as HTMLInputElement;
    input.focus();
    for (const c of EANS) {
      vi.advanceTimersByTime(350);
      act(() => wedgeScan(c));
      expect(input.value).toBe("");
    }
    expect(add).toHaveBeenCalledTimes(100);
    expect(add.mock.calls.map((c) => c[0])).toEqual(EANS);
    expect(document.activeElement).toBe(input);
  });

  it("el Enter humano del campo sigue buscando el PLU tipeado", () => {
    const add = vi.fn();
    render(<CajaRapida add={add} />);
    const input = screen.getByRole("textbox", { name: "Buscar producto" }) as HTMLInputElement;
    input.focus();
    act(() => humanType("1234", { enter: true }));
    expect(add.mock.calls).toEqual([["1234"]]);
    expect(input.value).toBe("");
  });

  it("lo tipeado antes de escanear se conserva y no se pega al código", () => {
    const add = vi.fn();
    render(<CajaRapida add={add} />);
    const input = screen.getByRole("textbox", { name: "Buscar producto" }) as HTMLInputElement;
    input.focus();
    act(() => humanType("yer"));
    vi.advanceTimersByTime(400);
    act(() => wedgeScan(EANS[0]!));
    expect(add.mock.calls).toEqual([[EANS[0]]]);
    expect(input.value).toBe("yer");
  });
});

describe("BarcodeScanner · fallback de cámara", () => {
  let frames: FrameRequestCallback[];
  const stop = vi.fn();

  beforeEach(() => {
    frames = [];
    stop.mockReset();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop }] })) },
    });
    Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: async () => {} });
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", { configurable: true, writable: true, value: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as { BarcodeDetector?: unknown }).BarcodeDetector;
  });

  async function nextFrame() {
    const cb = frames.shift();
    expect(cb).toBeDefined();
    await act(async () => {
      await cb!(0);
    });
  }

  it("lee el código de la cámara una sola vez, cierra y apaga la cámara", async () => {
    // Dos frames sin código, después el EAN (el detector lo sigue viendo).
    const detect = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("frame"))
      .mockResolvedValue([{ rawValue: EANS[0] }]);
    const ctorOpts = vi.fn();
    (window as { BarcodeDetector?: unknown }).BarcodeDetector = class {
      constructor(o: unknown) {
        ctorOpts(o);
      }
      detect = detect;
    };
    const onDetected = vi.fn();
    const onOpenChange = vi.fn();
    const { rerender } = render(<BarcodeScanner open onOpenChange={onOpenChange} onDetected={onDetected} />);
    await act(async () => {});
    expect(ctorOpts).toHaveBeenCalledWith({ formats: expect.arrayContaining(["ean_13", "ean_8", "code_128"]) });

    await nextFrame();
    await nextFrame();
    expect(onDetected).not.toHaveBeenCalled();
    await nextFrame();
    expect(onDetected.mock.calls).toEqual([[EANS[0]]]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(frames).toHaveLength(0); // no sigue leyendo: sin duplicados

    rerender(<BarcodeScanner open={false} onOpenChange={onOpenChange} onDetected={onDetected} />);
    expect(stop).toHaveBeenCalled();
  });

  it("sin BarcodeDetector avisa y sugiere el lector USB", async () => {
    render(<BarcodeScanner open onOpenChange={() => {}} onDetected={() => {}} />);
    expect(await screen.findByText(/no soporta lectura por cámara/)).toBeInTheDocument();
  });

  it("sin permiso de cámara avisa", async () => {
    (window as { BarcodeDetector?: unknown }).BarcodeDetector = class {
      detect = vi.fn();
    };
    (navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("denied"));
    render(<BarcodeScanner open onOpenChange={() => {}} onDetected={() => {}} />);
    expect(await screen.findByText(/No pudimos acceder a la cámara/)).toBeInTheDocument();
  });
});
