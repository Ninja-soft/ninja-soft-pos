import { describe, expect, it } from "vitest";
import {
  assertLocalStack,
  checkNumbering,
  classifyError,
  diffStock,
  expectedStock,
  parseArgs,
  percentile,
  reconcileSales,
  renderMarkdown,
  summarizeLatencies,
} from "@/scripts/load-3-sucursales.mjs";

describe("load-3-sucursales (OPS-43): helpers", () => {
  it("percentil por rango más cercano", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 50)).toBe(50);
    expect(percentile(xs, 95)).toBe(95);
    expect(percentile(xs, 99)).toBe(99);
    expect(percentile(xs, 100)).toBe(100);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBeNull();
  });

  it("resume latencias sin depender del orden de entrada", () => {
    const s = summarizeLatencies([30, 10, 20, 40]);
    expect(s).toEqual({ count: 4, p50: 20, p95: 40, p99: 40, max: 40, mean: 25 });
    expect(summarizeLatencies([])).toMatchObject({ count: 0, p50: null, p95: null });
  });

  it("clasifica deadlocks, serialización, duplicados y timeouts", () => {
    expect(classifyError({ code: "40P01", message: "deadlock detected" })).toBe("deadlock");
    expect(classifyError({ code: "40001", message: "could not serialize access" })).toBe("serialization_failure");
    expect(classifyError({ code: "23505", message: 'duplicate key value violates unique constraint "sales_tenant_id_number_key"' })).toBe("unique_violation");
    expect(classifyError({ code: "57014", message: "canceling statement due to statement timeout" })).toBe("statement_timeout");
    expect(classifyError({ name: "TimeoutError", message: "The operation was aborted due to timeout" })).toBe("client_timeout");
    expect(classifyError({ message: "TypeError: fetch failed" })).toBe("network");
    expect(classifyError({ code: "P0001", message: "insufficient_stock_branch" })).toBe("raise:insufficient_stock_branch");
    expect(classifyError({ code: "42501", message: "forbidden" })).toBe("sqlstate:42501");
  });

  it("stock esperado = inicial − vendido; lo anulado vuelve", () => {
    const initial = { "s1:p1": 100, "s1:p2": 50, "s2:p1": 100 };
    const sales = [
      { storeId: "s1", items: [{ product_id: "p1", quantity: 2 }, { product_id: "p2", quantity: 1 }] },
      { storeId: "s2", items: [{ product_id: "p1", quantity: 3 }] },
      { storeId: "s1", voided: true, items: [{ product_id: "p1", quantity: 5 }] },
    ];
    const exp = expectedStock(initial, sales);
    expect(exp).toEqual({ "s1:p1": 98, "s1:p2": 49, "s2:p1": 97 });
    expect(diffStock(exp, { "s1:p1": 98, "s1:p2": 49, "s2:p1": 97 })).toEqual([]);
    // Una actualización perdida en la sucursal 2 aparece como diferencia.
    expect(diffStock(exp, { "s1:p1": 98, "s1:p2": 49, "s2:p1": 99 })).toEqual([
      { key: "s2:p1", expected: 97, actual: 99, diff: 2 },
    ]);
    // Un saldo que aparece de la nada también.
    expect(diffStock({}, { "s3:p9": 1 })).toHaveLength(1);
  });

  it("numeración: duplicados y huecos", () => {
    expect(checkNumbering([1, 2, 3, 4], { start: 1 })).toMatchObject({ ok: true, count: 4, max: 4 });
    const bad = checkNumbering([1, 2, 2, 5], { start: 1 });
    expect(bad.ok).toBe(false);
    expect(bad.duplicates).toEqual([2]);
    expect(bad.gaps).toEqual([3, 4]);
    // Sin start, la serie arranca en el mínimo (no cuenta como hueco).
    expect(checkNumbering([10, 11, 12]).ok).toBe(true);
    expect(checkNumbering([2, 3], { start: 1 }).gaps).toEqual([1]);
    expect(checkNumbering([]).ok).toBe(true);
  });

  it("concilia ventas del cliente con las de la base", () => {
    const clientOk = [
      { requestId: "r1", saleId: "a", number: 1 },
      { requestId: "r2", saleId: "b", number: 2 },
    ];
    const db = [
      { id: "a", number: 1, client_request_id: "r1" },
      { id: "b", number: 2, client_request_id: "r2" },
      { id: "c", number: 3, client_request_id: "r3" },
    ];
    const r = reconcileSales(clientOk, ["r3"], db);
    expect(r).toMatchObject({ missing: [], numberMismatch: [], phantom: ["c"], unknown: [], ok: true });
    const r2 = reconcileSales([...clientOk, { requestId: "r4", saleId: "d", number: 9 }], [], [{ ...db[0]!, number: 7 }, db[1]!]);
    expect(r2.ok).toBe(false);
    expect(r2.missing).toEqual(["d"]);
    expect(r2.numberMismatch).toEqual([{ saleId: "a", client: 1, db: 7 }]);
  });

  it("argumentos y guardarraíl local", () => {
    expect(parseArgs([])).toMatchObject({ duration: 300, voidEvery: 20, thinkMs: 0, skipSeed: false });
    expect(parseArgs(["--duration=60", "--void-every=10", "--skip-seed"])).toMatchObject({ duration: 60, voidEvery: 10, skipSeed: true });
    expect(() => parseArgs(["--duration=0"])).toThrow();
    expect(() => parseArgs(["--foo=1"])).toThrow();
    const keys = { anonKey: "a", serviceKey: "s", dbUrl: "" };
    expect(assertLocalStack({ ...keys, apiUrl: "http://127.0.0.1:54321/" }).apiUrl).toBe("http://127.0.0.1:54321");
    expect(() => assertLocalStack({ ...keys, apiUrl: "https://abc.supabase.co" })).toThrow(/no es local/);
    expect(() => assertLocalStack({ ...keys, apiUrl: "http://localhost:54321", dbUrl: "postgresql://x@db.abc.supabase.co:5432/postgres" })).toThrow(/DB_URL/);
    expect(() => assertLocalStack({ ...keys, apiUrl: "" })).toThrow();
  });

  it("markdown con presupuesto, tabla e integridad", () => {
    const md = renderMarkdown({
      config: { duration: 60, workers: 6, voidEvery: 20, thinkMs: 0 },
      totals: { salesOk: 100, voidsOk: 5, salesPerMinute: 100, deadlocks: 0, serializationFailures: 0, uniqueViolations: 0 },
      latency: { create_sale: { count: 100, p50: 120, p95: 450, p99: 900, max: 1000, mean: 150 } },
      errors: { create_sale: { byClass: { deadlock: 1 }, samples: [] } },
      integrity: { ok: true, checks: [{ name: "stock", ok: true, detail: "90 saldos" }] },
    });
    expect(md).toContain("**cumple**");
    expect(md).toContain("| create_sale | 100 | 120 | 450 | 900 | 1000 | 1 |");
    expect(md).toContain("deadlock × 1");
    expect(md).toContain("OK · stock: 90 saldos");
  });
});
