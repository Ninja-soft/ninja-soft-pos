// =============================================================================
// LOG-06 (ADR-326): reporte de costo de envío. Lo cobrado al cliente (renglón
// "Envío" de la venta) contra lo que cobra la logística (costo guardado de la
// cotización), por logística y sucursal. Puro: normaliza lo que devuelve la
// RPC `shipping_cost_report`, calcula totales y diferencia y arma la hoja XLSX.
// =============================================================================
import type { XlsxSheet } from "@/lib/utils/xlsx";

export interface ShippingCostRow {
  provider_key: string | null;
  provider_name: string;
  store_id: string;
  store_name: string;
  shipments: number;
  charged: number;
  carrier_cost: number;
  difference: number;
  without_charge: number;
  without_cost: number;
}

export interface ShippingCostTotals {
  shipments: number;
  charged: number;
  carrier_cost: number;
  difference: number;
  without_charge: number;
  without_cost: number;
  /** Diferencia sobre lo que cobra la logística, en %; null sin costo. */
  recoveryPct: number | null;
}

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};
const int = (v: unknown) => Math.max(0, Math.trunc(num(v)));
const money = (n: number) => Math.round(n * 100) / 100;

/** Filas de la RPC (numeric llega como string o número) a números. */
export function normalizeShippingCostRows(data: unknown): ShippingCostRow[] {
  if (!Array.isArray(data)) return [];
  return data
    .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object")
    .map((r) => {
      const charged = money(num(r.charged));
      const cost = money(num(r.carrier_cost));
      const key = typeof r.provider_key === "string" && r.provider_key ? r.provider_key : null;
      return {
        provider_key: key,
        provider_name: typeof r.provider_name === "string" && r.provider_name ? r.provider_name : (key ?? "Sin logística"),
        store_id: String(r.store_id ?? ""),
        store_name: typeof r.store_name === "string" && r.store_name ? r.store_name : "Sucursal",
        shipments: int(r.shipments),
        charged,
        carrier_cost: cost,
        // Se recalcula acá: la diferencia es siempre cobrado − costo.
        difference: money(charged - cost),
        without_charge: int(r.without_charge),
        without_cost: int(r.without_cost),
      };
    });
}

export function shippingCostTotals(rows: ShippingCostRow[]): ShippingCostTotals {
  const t = rows.reduce(
    (a, r) => ({
      shipments: a.shipments + r.shipments,
      charged: a.charged + r.charged,
      carrier_cost: a.carrier_cost + r.carrier_cost,
      without_charge: a.without_charge + r.without_charge,
      without_cost: a.without_cost + r.without_cost,
    }),
    { shipments: 0, charged: 0, carrier_cost: 0, without_charge: 0, without_cost: 0 },
  );
  const charged = money(t.charged);
  const carrier_cost = money(t.carrier_cost);
  const difference = money(charged - carrier_cost);
  return {
    ...t,
    charged,
    carrier_cost,
    difference,
    recoveryPct: carrier_cost > 0 ? Math.round((charged / carrier_cost) * 1000) / 10 : null,
  };
}

/** Hoja XLSX del reporte (una fila por logística y sucursal, totales al pie). */
export function shippingCostSheet(rows: ShippingCostRow[], subtitle?: string): XlsxSheet {
  const t = shippingCostTotals(rows);
  return {
    name: "Costo de envío",
    title: "Costo de envío: cobrado al cliente vs. logística",
    subtitle,
    columns: [
      { header: "Sucursal", key: "store", width: 22 },
      { header: "Logística", key: "provider", width: 20 },
      { header: "Envíos", key: "shipments", type: "number", width: 10 },
      { header: "Cobrado al cliente", key: "charged", type: "money", width: 18 },
      { header: "Cobró la logística", key: "carrier_cost", type: "money", width: 18 },
      { header: "Diferencia", key: "difference", type: "money", width: 16 },
      { header: "Sin cobro", key: "without_charge", type: "number", width: 11 },
      { header: "Sin costo", key: "without_cost", type: "number", width: 11 },
    ],
    rows: rows.map((r) => ({
      store: r.store_name,
      provider: r.provider_name,
      shipments: r.shipments,
      charged: r.charged,
      carrier_cost: r.carrier_cost,
      difference: r.difference,
      without_charge: r.without_charge,
      without_cost: r.without_cost,
    })),
    totals: {
      shipments: t.shipments,
      charged: t.charged,
      carrier_cost: t.carrier_cost,
      difference: t.difference,
      without_charge: t.without_charge,
      without_cost: t.without_cost,
    },
  };
}
