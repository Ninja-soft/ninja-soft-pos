// PRD-25 (ADR-335): reparto de la propina de una venta al centavo.
import { describe, it, expect } from "vitest";
import { splitCentsEvenly, splitTips } from "@/lib/gastro/tips";
import {
  checkTipSplit,
  draftFromParts,
  draftToParts,
  equalTipSplit,
  parseTipAmount,
  tipSplitErrorCopy,
  tipsByProfessional,
} from "@/lib/tips/saleTipSplit";

const sumCents = (xs: { amount: number }[]) => xs.reduce((a, x) => a + Math.round(x.amount * 100), 0);

describe("splitCentsEvenly", () => {
  it("el resto va de a un centavo a las primeras partes", () => {
    expect(splitCentsEvenly(100000, 3)).toEqual([33334, 33333, 33333]);
    expect(splitCentsEvenly(100001, 3)).toEqual([33334, 33334, 33333]);
    expect(splitCentsEvenly(2, 3)).toEqual([1, 1, 0]);
    expect(splitCentsEvenly(500, 1)).toEqual([500]);
    expect(splitCentsEvenly(500, 0)).toEqual([]);
  });

  it("la suma es siempre el total", () => {
    for (let total = 0; total < 2000; total += 37) {
      for (let n = 1; n <= 7; n++) {
        const parts = splitCentsEvenly(total, n);
        expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
        expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
      }
    }
  });

  it("el pozo de los mozos sigue igual (misma regla)", () => {
    const r = splitTips(
      [
        { waiter: "A", tips: 600, orders: 2 },
        { waiter: "B", tips: 400, orders: 1 },
        { waiter: "C", tips: 0, orders: 1 },
      ],
      "pozo",
    );
    expect(r.map((x) => x.share)).toEqual([333.34, 333.33, 333.33]);
  });
});

describe("equalTipSplit", () => {
  it("$1.000 en 3 da 333,34 · 333,33 · 333,33", () => {
    const parts = equalTipSplit(1000, ["a", "b", "c"]);
    expect(parts).toEqual([
      { professional_id: "a", amount: 333.34 },
      { professional_id: "b", amount: 333.33 },
      { professional_id: "c", amount: 333.33 },
    ]);
    expect(sumCents(parts)).toBe(100000);
    expect(checkTipSplit(1000, parts).ok).toBe(true);
  });

  it("no repite profesionales y tolera decimales flotantes", () => {
    const parts = equalTipSplit(0.1 + 0.2, ["a", "a", "b"]);
    expect(parts.map((p) => p.professional_id)).toEqual(["a", "b"]);
    expect(sumCents(parts)).toBe(30);
  });
});

describe("checkTipSplit", () => {
  it("detecta lo que falta o sobra en centavos", () => {
    expect(checkTipSplit(1000, [{ professional_id: "a", amount: 999.99 }])).toEqual({
      ok: false,
      issue: "sum_mismatch",
      diffCents: 1,
    });
    expect(checkTipSplit(1000, [{ professional_id: "a", amount: 1000.5 }]).diffCents).toBe(-50);
  });

  it("rechaza vacío, repetidos, cero, negativos y más de 2 decimales", () => {
    expect(checkTipSplit(10, []).issue).toBe("empty");
    expect(
      checkTipSplit(10, [
        { professional_id: "a", amount: 5 },
        { professional_id: "a", amount: 5 },
      ]).issue,
    ).toBe("duplicate");
    expect(checkTipSplit(10, [{ professional_id: "a", amount: 0 }]).issue).toBe("invalid_amount");
    expect(checkTipSplit(10, [{ professional_id: "a", amount: -10 }]).issue).toBe("invalid_amount");
    expect(checkTipSplit(10, [{ professional_id: "a", amount: 9.999 }]).issue).toBe("invalid_amount");
    expect(checkTipSplit(10, [{ professional_id: "a", amount: Number.NaN }]).issue).toBe("invalid_amount");
  });
});

describe("parseTipAmount", () => {
  it("acepta coma o punto decimal y miles con punto", () => {
    expect(parseTipAmount("333,34")).toBe(333.34);
    expect(parseTipAmount("333.34")).toBe(333.34);
    expect(parseTipAmount("1.000,5")).toBe(1000.5);
    expect(parseTipAmount(" 12 ")).toBe(12);
  });
  it("rechaza lo que no es un importe", () => {
    expect(parseTipAmount("")).toBeNull();
    expect(parseTipAmount("1,234")).toBeNull();
    expect(parseTipAmount("abc")).toBeNull();
    expect(parseTipAmount("-5")).toBeNull();
  });
});

describe("borrador del editor", () => {
  it("partes iguales se recalculan sobre la propina final", () => {
    const d = { mode: "equal" as const, ids: ["a", "b"], amounts: {} };
    expect(draftToParts(101, d)).toEqual([
      { professional_id: "a", amount: 50.5 },
      { professional_id: "b", amount: 50.5 },
    ]);
    expect(sumCents(draftToParts(100.01, d))).toBe(10001);
  });

  it("montos: ida y vuelta desde el reparto guardado", () => {
    const saved = [
      { professional_id: "a", amount: 700 },
      { professional_id: "b", amount: 300.25 },
    ];
    const d = draftFromParts(saved);
    expect(d.amounts).toEqual({ a: "700,00", b: "300,25" });
    expect(draftToParts(1000.25, d)).toEqual(saved);
    expect(checkTipSplit(1000.25, draftToParts(1000.25, d)).ok).toBe(true);
  });
});

describe("tipsByProfessional (espejo de staff_productivity)", () => {
  it("con reparto usa las partes; sin reparto, la propina entera al de la venta; el total cuadra", () => {
    const sales = [
      { tip: 1000, professionalId: "a", splits: equalTipSplit(1000, ["a", "b", "c"]) },
      { tip: 200, professionalId: "b", splits: null },
      { tip: 0, professionalId: "c", splits: null },
      { tip: 50, professionalId: null, splits: null },
    ];
    const m = tipsByProfessional(sales);
    expect(Object.fromEntries(m)).toEqual({ a: 333.34, b: 533.33, c: 333.33 });
    const reported = [...m.values()].reduce((a, v) => a + Math.round(v * 100), 0);
    // Σ reporte = Σ propinas de ventas atribuidas (la de $50 no tiene profesional).
    expect(reported).toBe(120000);
  });
});

describe("tipSplitErrorCopy", () => {
  it("traduce los errores del servidor", () => {
    expect(tipSplitErrorCopy("tip_split_day_closed")).toMatch(/día de la venta/);
    expect(tipSplitErrorCopy("tip_split_sum_mismatch")).toMatch(/no suman/);
    expect(tipSplitErrorCopy("otra cosa")).toMatch(/No se pudo/);
  });
});

describe("el reparto no viaja a create_sale", () => {
  it("buildSaleItemsAndExtras descarta el extra tip_split", async () => {
    const { buildSaleItemsAndExtras } = await import("@/modules/pending-charges/logic");
    const { items, extras } = buildSaleItemsAndExtras(
      [{ productId: "p1", name: "Corte", quantity: 1, unitPrice: 5000, discount: 0 } as never],
      [
        { kind: "tip", amount: 1000, method: "cash" },
        { kind: "tip_split", splits: equalTipSplit(1000, ["a", "b", "c"]) },
      ],
    );
    expect(items).toHaveLength(1);
    expect(extras).toEqual([{ kind: "tip", amount: 1000, method: "cash" }]);
  });
});
