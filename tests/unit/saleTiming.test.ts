// PRD-20 (ADR-333): cronómetro, cola local y resumen de segundos y toques por venta.
import { describe, it, expect } from "vitest";
import {
  BUFFER_KEY,
  BUFFER_TTL_MS,
  MAX_BUFFER,
  buildRow,
  enqueue,
  flushBuffer,
  idleTimer,
  onCartSize,
  onTap,
  readBuffer,
  writeBuffer,
  type BufferedTiming,
  type SaleTimingRow,
} from "@/lib/pos/saleTiming";
import { parseActivation, saleTimingSummary } from "@/lib/saas/activation";

function memStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    map: m,
  };
}

const row = (sale: string, tenant = "t1"): SaleTimingRow => ({
  tenant_id: tenant,
  sale_id: sale,
  ms: 8000,
  taps: 5,
  items: 2,
  is_touch: true,
});

describe("saleTiming · cronómetro", () => {
  it("arranca con el primer ítem, no se reinicia al sumar más y se descarta con el carrito vacío", () => {
    let s = onCartSize(idleTimer(), 1, 100);
    expect(s.startedAt).toBe(100);
    s = onCartSize(s, 3, 900);
    expect(s.startedAt).toBe(100);
    expect(onCartSize(s, 0, 1000)).toEqual(idleTimer());
  });

  it("cuenta toques sólo mientras mide y marca táctil con touch o pen", () => {
    expect(onTap(idleTimer(), "touch")).toEqual(idleTimer());
    let s = onCartSize(idleTimer(), 1, 0);
    s = onTap(s, "mouse");
    expect(s).toMatchObject({ taps: 1, touched: false });
    s = onTap(s, "touch");
    expect(s).toMatchObject({ taps: 2, touched: true });
  });

  it("arma la fila sin datos personales y sólo si se estaba midiendo", () => {
    const s = onTap(onCartSize(idleTimer(), 1, 1000), "mouse");
    const r = buildRow(s, { tenantId: "t1", saleId: "s1", items: 3, now: 9400.4, coarsePointer: false });
    expect(r).toEqual({ tenant_id: "t1", sale_id: "s1", ms: 8400, taps: 1, items: 3, is_touch: false });
    expect(Object.keys(r!).sort()).toEqual(["is_touch", "items", "ms", "sale_id", "taps", "tenant_id"]);
    expect(buildRow(idleTimer(), { tenantId: "t1", saleId: "s1", items: 1, now: 1, coarsePointer: false })).toBeNull();
    expect(buildRow(s, { tenantId: null, saleId: "s1", items: 1, now: 2000, coarsePointer: false })).toBeNull();
    expect(buildRow(s, { tenantId: "t1", saleId: "s1", items: 1, now: 500, coarsePointer: false })).toBeNull();
    // Puntero grueso sin toques touch: igual cuenta como táctil.
    expect(buildRow(s, { tenantId: "t1", saleId: "s1", items: 1, now: 2000, coarsePointer: true })!.is_touch).toBe(true);
  });
});

describe("saleTiming · cola local", () => {
  it("lee y escribe con tope, descarta vencidas, basura y storage roto", () => {
    const st = memStorage();
    let rows: BufferedTiming[] = [];
    for (let i = 0; i < MAX_BUFFER + 5; i++) rows = enqueue(rows, row(`s${i}`), 1000);
    expect(rows).toHaveLength(MAX_BUFFER);
    expect(rows[0]!.sale_id).toBe("s5");
    writeBuffer(st, rows);
    expect(readBuffer(st, 1000)).toHaveLength(MAX_BUFFER);
    expect(readBuffer(st, 1000 + BUFFER_TTL_MS + 1)).toEqual([]);
    writeBuffer(st, []);
    expect(st.map.has(BUFFER_KEY)).toBe(false);
    expect(readBuffer(memStorage({ [BUFFER_KEY]: "{no json" }), 0)).toEqual([]);
    expect(readBuffer(memStorage({ [BUFFER_KEY]: JSON.stringify([{ sale_id: 1 }]) }), 0)).toEqual([]);
    const broken = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => {} };
    expect(readBuffer(broken, 0)).toEqual([]);
    expect(() => writeBuffer(broken, rows)).not.toThrow();
  });

  it("no duplica la misma venta", () => {
    const rows = enqueue(enqueue([], row("s1"), 1), row("s1"), 2);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.at).toBe(2);
  });

  it("envía en un solo lote las del negocio actual; reintenta por red y descarta lo demás", async () => {
    const rows = [enqueue([], row("a", "t1"), 1)[0]!, enqueue([], row("b", "t2"), 1)[0]!, enqueue([], row("c", "t1"), 1)[0]!];
    const batches: SaleTimingRow[][] = [];
    const ok = await flushBuffer(rows, "t1", async (r) => {
      batches.push(r);
      return "ok";
    });
    expect(batches).toHaveLength(1);
    expect(batches[0]!.map((r) => r.sale_id)).toEqual(["a", "c"]);
    expect(batches[0]!.every((r) => !("at" in r))).toBe(true);
    expect(ok.map((r) => r.sale_id)).toEqual(["b"]);

    expect(await flushBuffer(rows, "t1", async () => "retry")).toEqual(rows);
    expect(await flushBuffer(rows, "t1", async () => { throw new Error("offline"); })).toEqual(rows);
    expect((await flushBuffer(rows, "t1", async () => "drop")).map((r) => r.sale_id)).toEqual(["b"]);
    expect(await flushBuffer(rows, null, async () => "ok")).toEqual(rows);
  });
});

describe("activación · resumen de la medición", () => {
  const base = { tenant_created_at: "2026-11-01T00:00:00Z" };
  it("sin ventas medidas no muestra nada", () => {
    expect(saleTimingSummary(parseActivation(base)!)).toBeNull();
  });
  it("muestra mediana de segundos y toques de las últimas ventas", () => {
    const a = parseActivation({ ...base, sale_timing_count: 50, sale_timing_median_seconds: 8.5, sale_timing_median_taps: 6 })!;
    expect(saleTimingSummary(a)).toBe("Mediana de 8,5 s y 6 toques por venta · últimas 50 ventas");
  });
});
