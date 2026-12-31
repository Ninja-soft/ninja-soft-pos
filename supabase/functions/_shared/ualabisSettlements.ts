// =============================================================================
// PAY-19 · Liquidaciones de Ualá Bis por API para la conciliación de
// procesadores (ADR-061, ADR-295). Lógica pura (sin Supabase ni Deno): trae las
// órdenes del período con GET /orders paginado por last_search_key
// (./ualabis.ts listOrders) y las convierte en líneas de settlement_lines
// (./processorData.ts ualaSettlementLine). La Edge `settlements` guarda las
// líneas (upsert por tenant_id, provider_key, line_key) y cruza. Testeado en
// tests/unit/ualabisSettlements.test.ts con fixtures sintéticos.
// =============================================================================
import { argDate, listOrders, type FindOrdersParams, type OrdersPage, type ApiResult } from "./ualabis.ts";
import { type SettlementLineInput, ualaSettlementLine } from "./processorData.ts";

export type UalaCollectResult = {
  lines: SettlementLineInput[];
  fetched: number;
  pages: number;
  truncated: boolean;
  /** Ualá rechazó la credencial (401/403): se marca la conexión y no se reintenta. */
  unauthorized: boolean;
  error?: string;
};

export async function collectUalaSettlementLines(
  client: { findOrders(p: FindOrdersParams): Promise<ApiResult<OrdersPage>> },
  from: Date,
  to: Date,
  opts: { maxOrders?: number } = {},
): Promise<UalaCollectResult> {
  const res = await listOrders(client, { fromDate: argDate(from), toDate: argDate(to), maxOrders: opts.maxOrders });
  const byKey = new Map<string, SettlementLineInput>();
  for (const raw of res.orders) {
    const line = ualaSettlementLine(raw);
    if (line) byKey.set(line.line_key, line);
  }
  const unauthorized = res.error?.httpStatus === 401 || res.error?.httpStatus === 403;
  return {
    lines: [...byKey.values()],
    fetched: res.orders.length,
    pages: res.pages,
    truncated: res.truncated,
    unauthorized,
    ...(res.error
      ? { error: unauthorized ? "ualabis_unauthorized" : `ualabis_orders_${res.error.httpStatus}: ${res.error.detail}` }
      : {}),
  };
}
