// Cobro contra entrega en el reparto (PLT-60 · H171). Lógica pura: normaliza
// lo que devuelve route_collections, le suma los cobros que siguen en la cola
// del teléfono (sin señal) y arma lo que se muestra: total, cobrado y
// pendiente por hoja y por parada.

import type { QueuedAction } from "./offline";

export type CollectMethod = "cash" | "transfer" | "debit" | "credit" | "qr";

export const COLLECT_METHODS: CollectMethod[] = [
  "cash",
  "transfer",
  "debit",
  "credit",
  "qr",
];

export const COLLECT_METHOD_LABEL: Record<CollectMethod, string> = {
  cash: "Efectivo",
  transfer: "Transferencia",
  debit: "Débito",
  credit: "Crédito",
  qr: "QR",
};

export interface StopCollection {
  stop_id: string;
  seq: number;
  due: number;
  collected: number;
  pending: number;
}

export interface CollectionRow {
  id: string;
  event_id: string;
  stop_id: string;
  amount: number;
  method: CollectMethod;
  status: "a_rendir" | "rendido";
  collected_at: string;
}

export interface RouteSettlement {
  total: number;
  cash: number;
  cash_to: "tesoreria" | "caja" | null;
  treasury_account_id: string | null;
  treasury_account_name: string | null;
  receipts: {
    customer_id: string;
    receipt_id: string | null;
    receipt_no: string | null;
    amount: number;
  }[];
}

export interface RouteCollections {
  route_id: string;
  status: string;
  settled_at: string | null;
  settlement: RouteSettlement | null;
  total: number;
  collected: number;
  pending: number;
  to_settle: number;
  by_method: Partial<Record<CollectMethod, number>>;
  stops: StopCollection[];
  collections: CollectionRow[];
}

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round(n * 100) / 100;

export function normalizeRouteCollections(raw: unknown): RouteCollections {
  const r = (raw ?? {}) as Record<string, unknown>;
  const stops = Array.isArray(r.stops)
    ? (r.stops as Record<string, unknown>[])
    : [];
  const rows = Array.isArray(r.collections)
    ? (r.collections as Record<string, unknown>[])
    : [];
  const byMethod: Partial<Record<CollectMethod, number>> = {};
  for (const [k, v] of Object.entries(
    (r.by_method ?? {}) as Record<string, unknown>,
  )) {
    if ((COLLECT_METHODS as string[]).includes(k))
      byMethod[k as CollectMethod] = num(v);
  }
  return {
    route_id: String(r.route_id ?? ""),
    status: String(r.status ?? ""),
    settled_at: (r.settled_at as string | null) ?? null,
    settlement: (r.settlement as RouteSettlement | null) ?? null,
    total: num(r.total),
    collected: num(r.collected),
    pending: num(r.pending),
    to_settle: num(r.to_settle),
    by_method: byMethod,
    stops: stops.map((s) => ({
      stop_id: String(s.stop_id),
      seq: num(s.seq),
      due: num(s.due),
      collected: num(s.collected),
      pending: num(s.pending),
    })),
    collections: rows.map((c) => ({
      id: String(c.id),
      event_id: String(c.event_id),
      stop_id: String(c.stop_id),
      amount: num(c.amount),
      method: (COLLECT_METHODS as string[]).includes(String(c.method))
        ? (c.method as CollectMethod)
        : "cash",
      status: c.status === "rendido" ? "rendido" : "a_rendir",
      collected_at: String(c.collected_at ?? ""),
    })),
  };
}

export interface CollectPayload {
  event_id: string;
  stop_id: string;
  amount: number;
  method: CollectMethod;
  occurred_at?: string;
}

/**
 * Suma los cobros que siguen en la cola (no mandados, no fallidos) a lo que
 * devolvió el servidor. Un cobro ya guardado (mismo event_id) no se cuenta dos
 * veces: la cola puede tener uno que el servidor ya recibió y cuya respuesta
 * se perdió.
 */
export function applyPendingCollections(
  summary: RouteCollections,
  queue: readonly QueuedAction[],
): RouteCollections {
  const known = new Set(summary.collections.map((c) => c.event_id));
  const extra = queue.filter(
    (a) =>
      a.kind === "collect" &&
      !a.failed &&
      a.routeId === summary.route_id &&
      !known.has(
        String((a.payload as Partial<CollectPayload>).event_id ?? a.id),
      ),
  );
  if (!extra.length) return summary;
  const add = new Map<string, number>();
  const byMethod = { ...summary.by_method };
  for (const a of extra) {
    const p = a.payload as Partial<CollectPayload>;
    const amt = num(p.amount);
    if (amt <= 0 || !p.stop_id) continue;
    add.set(p.stop_id, round2((add.get(p.stop_id) ?? 0) + amt));
    const m = (COLLECT_METHODS as string[]).includes(String(p.method))
      ? (p.method as CollectMethod)
      : "cash";
    byMethod[m] = round2((byMethod[m] ?? 0) + amt);
  }
  const stops = summary.stops.map((s) => {
    const plus = add.get(s.stop_id) ?? 0;
    if (!plus) return s;
    const collected = round2(s.collected + plus);
    return { ...s, collected, pending: round2(Math.max(s.due - collected, 0)) };
  });
  const collected = round2(stops.reduce((t, s) => t + s.collected, 0));
  const pending = round2(stops.reduce((t, s) => t + s.pending, 0));
  const queued = round2([...add.values()].reduce((t, v) => t + v, 0));
  return {
    ...summary,
    stops,
    collected,
    pending,
    to_settle: round2(summary.to_settle + queued),
    by_method: byMethod,
  };
}

/** Pendiente de una parada (0 si no hay nada que cobrar). */
export function stopPending(
  summary: RouteCollections | null | undefined,
  stopId: string,
): number {
  return summary?.stops.find((s) => s.stop_id === stopId)?.pending ?? 0;
}

/** Valida el monto que tipea el repartidor contra lo pendiente. null = ok. */
export function collectAmountError(
  amount: number,
  pending: number,
): string | null {
  if (!Number.isFinite(amount) || amount <= 0)
    return "Ingresá el monto cobrado.";
  if (round2(amount) > round2(pending))
    return "No podés cobrar más de lo pendiente.";
  return null;
}

/** "$ 12.345,50" sin depender de Intl del teléfono para el símbolo. */
export function moneyLabel(n: number): string {
  return `$ ${round2(n).toLocaleString("es-AR", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

/** Argumentos de route_stop_collect para una acción de la cola. */
export function collectArgs(a: Pick<QueuedAction, "id" | "payload">): {
  p_event_id: string;
  p_stop: string;
  p_amount: number;
  p_method: string;
  p_occurred_at: string | null;
} {
  const p = a.payload as Partial<CollectPayload>;
  return {
    p_event_id: String(p.event_id ?? a.id),
    p_stop: String(p.stop_id ?? ""),
    p_amount: round2(num(p.amount)),
    p_method: String(p.method ?? "cash"),
    p_occurred_at: p.occurred_at ?? null,
  };
}
