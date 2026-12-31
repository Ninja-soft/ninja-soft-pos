import { writeFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  evaluatePromotions,
  cardKey,
  r2,
  arPromoClock,
  customerFactsFromRow,
  hasCustomerSegments,
  segmentDays,
  simulatePromotion,
} from "@/lib/promotions/engine";
import { PROMO_CASES, promoSqlArgs, promo, line } from "../fixtures/promoMatrix";

// ADR-074: matriz de paridad. La misma tabla corre contra la base en
// tests/integration/rls-promociones.test.ts (promotion_preview).

describe("motor de promociones · matriz de paridad", () => {
  it.each(PROMO_CASES.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const ev = evaluatePromotions(c.lines, c.promos, c.ctx);
    expect(ev.discount).toBe(c.expected.discount);
    expect(ev.applied.map((a) => ({ id: a.promotionId, discount: a.discount }))).toEqual(c.expected.applied);
    if (c.expected.firstLines) expect(ev.applied[0]?.lines).toEqual(c.expected.firstLines);
    if (c.expected.gifts) expect(ev.gifts.map((g) => g.promotionId)).toEqual(c.expected.gifts);
    // El descuento por línea nunca supera lo que vale la línea y suma el total.
    for (const a of ev.applied) {
      a.lines.forEach((x, i) => expect(x).toBeLessThanOrEqual(c.lines[i]!.lineTotal + 0.001));
      expect(r2(a.lines.reduce((s, x) => s + x, 0))).toBe(a.discount);
    }
  });

  it("la tabla es suficientemente amplia", () => {
    expect(PROMO_CASES.length).toBeGreaterThanOrEqual(50);
    const types = new Set(PROMO_CASES.flatMap((c) => c.promos.map((p) => p.action_type)));
    for (const t of ["percent", "amount", "fixed_price", "nxm", "second_item", "volume_tier", "bundle", "gift"]) {
      expect(types.has(t as never)).toBe(true);
    }
  });

  it("arma los argumentos SQL con todas las claves en cada línea y pago", () => {
    const a = promoSqlArgs(PROMO_CASES.find((c) => c.name.startsWith("banco: crédito"))!);
    expect(Object.keys(a.p_lines[0]!).sort()).toEqual(
      ["brand_id", "category_id", "excluded", "line_total", "product_id", "quantity"].sort(),
    );
    expect(a.p_ctx.payments).toEqual([{ method: "credit", card_brand: "visa", bank: "galicia", ineligible: false }]);
  });
});

describe("utilidades del motor", () => {
  it("r2 redondea mitad hacia arriba como round(numeric, 2)", () => {
    expect(r2(4.9995)).toBe(5);
    expect(r2(1.005)).toBe(1.01);
    expect(r2(0.075)).toBe(0.08);
    expect(r2(206.8965)).toBe(206.9);
    expect(r2(-1.005)).toBe(-1.01);
  });

  it("cardKey acepta clave o etiqueta", () => {
    expect(cardKey("Visa")).toBe("visa");
    expect(cardKey("Mastercard")).toBe("master");
    expect(cardKey(" American Express ")).toBe("amex");
    expect(cardKey("")).toBeNull();
    expect(cardKey(null)).toBeNull();
  });

  it("arPromoClock da día, minutos y fecha de Argentina (UTC-3)", () => {
    // 2026-11-05 01:30 UTC = 2026-11-04 22:30 en Argentina (miércoles).
    expect(arPromoClock(new Date("2026-11-05T01:30:00Z"))).toEqual({ weekday: 3, minutes: 22 * 60 + 30, date: "2026-11-04" });
  });
});

describe("segmentos de cliente (PRD-04)", () => {
  it("la matriz cubre cada segmento y los grupos", () => {
    const segs = new Set(PROMO_CASES.flatMap((c) => c.promos.flatMap((p) => p.customer_segments ?? [])));
    for (const s of ["new", "frequent", "birthday", "registered"]) expect(segs.has(s as never)).toBe(true);
    expect(PROMO_CASES.some((c) => c.promos.some((p) => (p.customer_group_ids ?? []).length > 0))).toBe(true);
  });

  it("los hechos del cliente viajan a SQL en snake_case", () => {
    const c = PROMO_CASES.find((x) => x.name.startsWith("segmento: frecuente con ventana propia"))!;
    expect(promoSqlArgs(c).p_ctx.customer).toEqual({ group_id: null, purchases: 7, birth_month: null, recent: { "90": 7, "30": 5 } });
    expect(promoSqlArgs(PROMO_CASES[0]!).p_ctx.customer).toBeNull();
  });

  it("customerFactsFromRow normaliza el JSON de promotion_customer_facts", () => {
    expect(customerFactsFromRow(null)).toBeNull();
    expect(customerFactsFromRow({ group_id: "g1", purchases: "4", birth_month: 11, recent: { "90": "3" } })).toEqual({
      groupId: "g1",
      purchases: 4,
      birthMonth: 11,
      recent: { "90": 3 },
    });
    expect(customerFactsFromRow({ group_id: null, purchases: 0, birth_month: null, recent: {} })).toEqual({
      groupId: null,
      purchases: 0,
      birthMonth: null,
      recent: {},
    });
  });

  it("hasCustomerSegments y segmentDays (espejo de _promo_has_segments / _promo_segment_days)", () => {
    expect(hasCustomerSegments(promo({ id: "a" }))).toBe(false);
    expect(hasCustomerSegments(promo({ id: "a", customer_segments: [], customer_group_ids: [] }))).toBe(false);
    expect(hasCustomerSegments(promo({ id: "a", customer_group_ids: ["g"] }))).toBe(true);
    expect(
      segmentDays([
        promo({ id: "a", customer_segments: ["frequent"] }),
        promo({ id: "b", customer_segments: ["frequent"], frequent_days: 30 }),
        promo({ id: "c", customer_segments: ["birthday"], frequent_days: 7 }),
        promo({ id: "d", customer_segments: ["frequent"], frequent_days: 90 }),
      ]).sort((x, y) => x - y),
    ).toEqual([30, 90]);
  });

  it("el simulador proyecta la promo con segmento como si todos calificaran", () => {
    const r = simulatePromotion(promo({ id: "a", customer_segments: ["frequent"] }), [
      { weekday: 3, minutes: 600, date: "2026-11-04", lines: [line("p", null, null, 1000, 1)] },
    ]);
    expect(r.ticketsWithPromo).toBe(1);
  });
});

// PRD-02: la misma matriz como JSON para correrla contra _promo_eval_core en
// PGlite a mano (el repo no trae PGlite; ver tests/integration/rls-promociones.test.ts):
//   PROMO_MATRIX_JSON=ruta.json pnpm exec vitest run tests/unit/promo-matrix.test.ts
const out = process.env.PROMO_MATRIX_JSON;
if (out) {
  writeFileSync(
    out,
    JSON.stringify(PROMO_CASES.map((c) => ({ name: c.name, args: promoSqlArgs(c), expected: c.expected }))),
  );
}
