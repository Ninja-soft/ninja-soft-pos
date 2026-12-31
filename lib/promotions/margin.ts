// F9 · H56 · PRD-03 (ADR-284) — Margen de una promoción.
//
// Espejo puro del cálculo de `promotion_performance`
// (supabase/migrations/20270210120000_prd03_margen_promocion.sql):
//   - cost: Σ peso × cantidad × costo unitario de las líneas con costo.
//   - margin: neto de las líneas con costo − cost (las líneas sin costo no
//     entran, para no inflar el margen).
//   - marginPct: margin / neto con costo × 100 (null si no hay neto con costo:
//     por ejemplo, una promo de regalo).
//   - coverage: % de líneas con costo (null sin líneas).
//   - approx: alguna línea usa el costo aproximado de H161 (cost_source
//     'backfill', ADR-174).
// Un regalo es una línea con `net` 0: su costo baja el margen.

export interface PromoMarginLine {
  /** Neto de la línea (sin IVA, con los descuentos). 0 en un regalo. */
  net: number;
  quantity: number;
  /** Costo unitario guardado en la venta (sale_items.unit_cost); null si no hay. */
  unitCost: number | null;
  costSource?: "sale" | "backfill" | null;
  /** Parte de la línea que le toca a la promo (promos apiladas). Default 1. */
  weight?: number;
}

export interface PromoMarginResult {
  cost: number;
  revenue: number;
  margin: number;
  marginPct: number | null;
  coverage: number | null;
  approx: boolean;
}

const round = (n: number, d: number) => {
  const f = 10 ** d;
  return Math.round((n + Number.EPSILON) * f) / f;
};

export function promoMargin(lines: readonly PromoMarginLine[]): PromoMarginResult {
  let cost = 0;
  let revenue = 0;
  let covered = 0;
  let approx = false;
  for (const l of lines) {
    if (l.costSource === "backfill") approx = true;
    if (l.unitCost == null || !Number.isFinite(l.unitCost)) continue;
    const w = l.weight ?? 1;
    covered += 1;
    cost += w * l.quantity * l.unitCost;
    revenue += w * l.net;
  }
  const margin = round(revenue - cost, 2);
  return {
    cost: round(cost, 2),
    revenue: round(revenue, 2),
    margin,
    marginPct: revenue > 0 ? round((margin / revenue) * 100, 1) : null,
    coverage: lines.length > 0 ? round((covered / lines.length) * 100, 1) : null,
    approx,
  };
}
