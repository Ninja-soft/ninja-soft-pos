import { describe, expect, it } from "vitest";
import {
  argentinaHour,
  batchHealth,
  chunkByRows,
  closeBatchLimit,
  inWindow,
  isOverloadError,
  leaseSafe,
  THROTTLE_DEFAULTS,
  throttleConfig,
  waitsForWindow,
  writtenRows,
} from "@/supabase/functions/_shared/catalogSyncThrottle";
import { partialPageResult, type UpsertResult } from "@/supabase/functions/_shared/catalogSync";

const MIGRATED_ROW = {
  batch_rows: 500,
  batch_pause_ms: 2000,
  max_rows_per_invocation: 10000,
  slow_batch_seconds: 20,
  full_window_enabled: true,
  full_window_start: 2,
  full_window_end: 7,
};
const cfg = throttleConfig(MIGRATED_ROW);

const item = (ofertas: number) => ({ ofertas: Array.from({ length: ofertas }, (_, i) => i) });

describe("OPS-57 · configuración del freno", () => {
  it("sin la migración usa los valores por defecto y no aplica la ventana", () => {
    const c = throttleConfig({ id: true, enabled: true });
    expect(c.migrated).toBe(false);
    expect(c.batchRows).toBe(THROTTLE_DEFAULTS.batchRows);
    expect(c.window.enabled).toBe(false);
    expect(throttleConfig(null).migrated).toBe(false);
  });

  it("lee la fila y acota a los rangos de la migración", () => {
    expect(cfg).toMatchObject({ batchRows: 500, pauseMs: 2000, maxRowsPerInvocation: 10000, slowBatchMs: 20000, migrated: true });
    expect(cfg.window).toEqual({ enabled: true, start: 2, end: 7 });
    const wild = throttleConfig({ ...MIGRATED_ROW, batch_rows: 999999, batch_pause_ms: -5, slow_batch_seconds: "x", full_window_end: 99 });
    expect(wild.batchRows).toBe(5000);
    expect(wild.pauseMs).toBe(0);
    expect(wild.slowBatchMs).toBe(20000);
    expect(wild.window.end).toBe(23);
    expect(throttleConfig({ ...MIGRATED_ROW, full_window_enabled: false }).window.enabled).toBe(false);
  });
});

describe("OPS-57 · armado de lotes", () => {
  it("corta por filas (producto + ofertas) y por productos", () => {
    const rows = [item(200), item(200), item(200), item(10)];
    const chunks = chunkByRows(rows, 500);
    // 201 + 201 = 402; la tercera (201) pasaría de 500 → lote nuevo.
    expect(chunks.map((c) => c.length)).toEqual([2, 2]);
    expect(chunkByRows(Array.from({ length: 120 }, () => item(0)), 500).map((c) => c.length)).toEqual([50, 50, 20]);
  });

  it("un producto con más ofertas que el tope va solo, sin partirse", () => {
    const chunks = chunkByRows([item(1), item(900), item(1)], 500);
    expect(chunks.map((c) => c.length)).toEqual([1, 1, 1]);
    expect(chunks.flat()).toHaveLength(3);
  });

  it("sin filas no hay lotes", () => {
    expect(chunkByRows([], 500)).toEqual([]);
  });

  it("el cierre usa lotes acotados", () => {
    expect(closeBatchLimit(cfg)).toBe(5000);
    expect(closeBatchLimit(throttleConfig({ ...MIGRATED_ROW, batch_rows: 50 }))).toBe(1000);
    expect(closeBatchLimit(throttleConfig({ ...MIGRATED_ROW, batch_rows: 5000 }))).toBe(20000);
  });
});

describe("OPS-57 · freno por salud", () => {
  it("un lote rápido y sin error sigue", () => {
    expect(batchHealth({ ms: 1500 }, cfg)).toEqual({ pause: false });
  });

  it("un lote más lento que el umbral pausa", () => {
    const v = batchHealth({ ms: 25_000 }, cfg);
    expect(v.pause).toBe(true);
    if (v.pause) expect(v.reason).toContain("25 s");
  });

  it("timeout o 503 pausan aunque haya sido rápido", () => {
    expect(batchHealth({ ms: 100, error: "canceling statement due to statement timeout" }, cfg).pause).toBe(true);
    expect(batchHealth({ ms: 100, error: "503 Service Unavailable" }, cfg).pause).toBe(true);
    expect(batchHealth({ ms: 100, error: "TypeError: fetch failed" }, cfg).pause).toBe(true);
  });

  it("un error de datos no es sobrecarga (sigue el camino de reintentos de siempre)", () => {
    expect(isOverloadError('duplicate key value violates unique constraint "x"')).toBe(false);
    expect(batchHealth({ ms: 100, error: "invalid input syntax for type numeric" }, cfg).pause).toBe(false);
  });

  it("no arranca un lote sin lease por delante", () => {
    expect(leaseSafe(0, 100_000, 170)).toBe(true);
    expect(leaseSafe(0, 141_000, 170)).toBe(false);
  });
});

describe("OPS-57 · ventana horaria", () => {
  it("inicio inclusive, fin exclusivo, cruce de medianoche y día entero", () => {
    expect(inWindow(2, 2, 7)).toBe(true);
    expect(inWindow(6, 2, 7)).toBe(true);
    expect(inWindow(7, 2, 7)).toBe(false);
    expect(inWindow(1, 2, 7)).toBe(false);
    expect(inWindow(23, 22, 6)).toBe(true);
    expect(inWindow(3, 22, 6)).toBe(true);
    expect(inWindow(12, 22, 6)).toBe(false);
    expect(inWindow(15, 4, 4)).toBe(true);
  });

  it("hora Argentina (UTC-3)", () => {
    expect(argentinaHour(new Date("2026-12-27T05:30:00Z"))).toBe(2);
    expect(argentinaHour(new Date("2026-12-27T02:59:00Z"))).toBe(23);
  });

  const noon = new Date("2026-12-27T15:00:00Z"); // 12 h AR
  const night = new Date("2026-12-27T06:00:00Z"); // 03 h AR

  it("una completa automática espera fuera de la ventana", () => {
    expect(waitsForWindow({ trigger: "cron", force_full: true }, cfg, noon)).toBe(true);
    expect(waitsForWindow({ trigger: "cron", force_full: false, feed: { full: true } }, cfg, noon)).toBe(true);
    expect(waitsForWindow({ trigger: "cron", force_full: true }, cfg, night)).toBe(false);
  });

  it("manuales, incrementales y reanudadas por el staff no esperan", () => {
    expect(waitsForWindow({ trigger: "manual", force_full: true }, cfg, noon)).toBe(false);
    expect(waitsForWindow({ trigger: "cron", force_full: false, feed: { full: false } }, cfg, noon)).toBe(false);
    expect(waitsForWindow({ trigger: "cron", force_full: true, pause_reason: "staff_resume" }, cfg, noon)).toBe(false);
    expect(waitsForWindow({ trigger: "cron", force_full: true }, throttleConfig({ ...MIGRATED_ROW, full_window_enabled: false }), noon)).toBe(false);
  });
});

describe("OPS-57 · filas escritas y páginas a medias", () => {
  it("usa filas_escritas de la RPC nueva y estima con la vieja", () => {
    expect(writtenRows({ filas_escritas: 7, nuevos: 1 })).toBe(7);
    expect(writtenRows({ nuevos: 1, actualizados: 2, ofertas_nuevas: 3, ofertas_actualizadas: 4 })).toBe(10);
    expect(writtenRows(null)).toBe(0);
  });

  it("lo guardado de una página cortada no cuenta recibidos ni faltantes (se cuentan al completarla)", () => {
    const r: UpsertResult = {
      recibidos: 50,
      nuevos: 3,
      actualizados: 2,
      ofertas: 200,
      ofertas_nuevas: 5,
      ofertas_actualizadas: 1,
      faltantes: 4,
      por_tienda: { COTO: { nuevas: 5, actualizadas: 1, faltantes: 4 } },
    };
    expect(partialPageResult(r)).toEqual({
      ...r,
      recibidos: 0,
      ofertas: 0,
      faltantes: 0,
      por_tienda: { COTO: { nuevas: 5, actualizadas: 1, faltantes: 0 } },
    });
  });
});
