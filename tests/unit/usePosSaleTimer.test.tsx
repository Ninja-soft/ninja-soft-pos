// PRD-20 (ADR-333): hook usePosSaleTimer. Arranca con el primer ítem, cuenta
// pointerdown, encola la fila al confirmar la venta y la envía en segundo
// plano sin tirar nunca (si el envío falla, el cobro no se entera).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

vi.mock("@/lib/supabase/currentUser", () => ({ getCurrentTenantId: async () => "t1" }));
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({}) }));

import { usePosSaleTimer } from "@/modules/pos/screen/usePosSaleTimer";
import { useCartStore, type CartLine } from "@/modules/pos/store";
import { BUFFER_KEY, type SaleTimingRow, type SendResult } from "@/lib/pos/saleTiming";

const setLines = (n: number) =>
  act(() => {
    useCartStore.setState({ lines: Array.from({ length: n }, (_, i) => ({ lineId: `l${i}` }) as unknown as CartLine) });
  });
const tap = (pointerType = "touch") =>
  act(() => {
    const e = new Event("pointerdown", { bubbles: true }) as Event & { pointerType?: string };
    Object.defineProperty(e, "pointerType", { value: pointerType });
    window.dispatchEvent(e);
  });

describe("usePosSaleTimer", () => {
  beforeEach(() => {
    // Storage en memoria: igual en jsdom y en Node con localStorage propio.
    const mem = new Map<string, string>();
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => void mem.set(k, String(v)),
        removeItem: (k: string) => void mem.delete(k),
        clear: () => mem.clear(),
        key: (i: number) => [...mem.keys()][i] ?? null,
        get length() {
          return mem.size;
        },
      },
    });
    useCartStore.setState({ lines: [] });
  });
  afterEach(() => {
    useCartStore.setState({ lines: [] });
  });

  it("mide desde el primer ítem, cuenta los toques y envía la fila en segundo plano", async () => {
    const sent: SaleTimingRow[][] = [];
    const send = vi.fn(async (rows: SaleTimingRow[]): Promise<SendResult> => {
      sent.push(rows);
      return "ok";
    });
    const { result } = renderHook(() => usePosSaleTimer({ enabled: true, send }));
    tap(); // carrito vacío: no cuenta
    setLines(1);
    tap();
    tap("mouse");
    setLines(2);
    tap();
    let ret: unknown = "x";
    act(() => {
      ret = result.current.finish("sale-1", 2);
    });
    expect(ret).toBeUndefined(); // síncrono: el cobro no espera nada
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4000 });
    expect(sent[0]).toEqual([
      expect.objectContaining({ tenant_id: "t1", sale_id: "sale-1", taps: 3, items: 2, is_touch: true }),
    ]);
    expect(sent[0]![0]!.ms).toBeGreaterThanOrEqual(0);
    await waitFor(() => expect(window.localStorage.getItem(BUFFER_KEY)).toBeNull());
  });

  it("si el envío falla por red la fila queda en la cola y finish no tira", async () => {
    const send = vi.fn(async (): Promise<SendResult> => {
      throw new TypeError("Failed to fetch");
    });
    const { result } = renderHook(() => usePosSaleTimer({ enabled: true, send }));
    setLines(1);
    expect(() => act(() => result.current.finish("sale-2", 1))).not.toThrow();
    await waitFor(() => expect(send).toHaveBeenCalled(), { timeout: 4000 });
    await waitFor(() => {
      const q = JSON.parse(window.localStorage.getItem(BUFFER_KEY) ?? "[]") as SaleTimingRow[];
      expect(q.map((r) => r.sale_id)).toEqual(["sale-2"]);
    });
  });

  it("apagado (pos_settings.measure_sale_timing=false) no mide ni envía", async () => {
    const send = vi.fn(async (): Promise<SendResult> => "ok");
    const { result } = renderHook(() => usePosSaleTimer({ enabled: false, send }));
    setLines(1);
    tap();
    act(() => result.current.finish("sale-3", 1));
    await new Promise((r) => setTimeout(r, 50));
    expect(send).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(BUFFER_KEY)).toBeNull();
  });

  it("sin ítems (carrito vaciado) o sin venta no encola nada", async () => {
    const send = vi.fn(async (): Promise<SendResult> => "ok");
    const { result } = renderHook(() => usePosSaleTimer({ enabled: true, send }));
    setLines(1);
    setLines(0);
    act(() => result.current.finish("sale-4", 1));
    setLines(1);
    act(() => result.current.finish(null, 1));
    await new Promise((r) => setTimeout(r, 50));
    expect(window.localStorage.getItem(BUFFER_KEY)).toBeNull();
  });
});
