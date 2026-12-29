// =============================================================================
// _shared/channels/types.ts (PLT-56 · H170 · ADR-255). PURO (sin Deno).
//
// Contrato de la capa genérica de conectores de ecommerce. Cada provider
// (Tienda Nube en PLT-57, WooCommerce después) implementa `ChannelConnector`
// y se registra en ./registry.ts; el worker genérico (./worker.ts, Edge
// `channel_worker`) toma la cola `channel_jobs` y despacha por provider.
//
// Reglas de la capa (no del conector):
//   - Sólo lectura por defecto: una cuenta nueva tiene
//     `channel_accounts.writes_enabled = false` y el worker no llama a
//     pushStock / pushPrice hasta que el dueño la habilita (./writeGate.ts).
//   - El stock y el precio que se mandan son ABSOLUTOS y se calculan al enviar
//     (channel_link_snapshot), nunca deltas: un reintento no duplica.
//   - El conector no toca la base: recibe lo que tiene que mandar y devuelve lo
//     que leyó. Los errores del canal se lanzan como ChannelApiError.
// =============================================================================

/** Tipos de trabajo de la cola (check de channel_jobs.kind). */
export type ChannelJobKind = "stock_push" | "price_push" | "orders_fetch" | "order_ack";

export interface ChannelAccountRef {
  id: string;
  tenant_id: string;
  provider: string;
}

/** Lo que el worker le da al conector para hablar con el canal. */
export interface ConnectorContext {
  account: ChannelAccountRef;
  /** Token de acceso ya abierto (secretBox). Lanza si la cuenta no tiene credenciales. */
  token(): Promise<string>;
}

export interface StockPush {
  externalProductId: string;
  externalVariantId: string | null;
  /** Stock publicable absoluto, entero >= 0. */
  qty: number;
}

export interface PricePush {
  externalProductId: string;
  externalVariantId: string | null;
  /** Precio absoluto con 2 decimales. */
  price: number;
}

/** Orden del canal normalizada (el mapeo a `sale_orders` lo hace cada provider, PLT-57). */
export interface ChannelOrder {
  externalId: string;
  status: string;
  updatedAt: string | null;
  payload: Record<string, unknown>;
}

export interface FetchOrdersQuery {
  /** ISO-8601: órdenes actualizadas desde (null = lo que el conector considere reciente). */
  since: string | null;
  cursor: string | null;
}

export interface FetchOrdersResult {
  orders: ChannelOrder[];
  /** Próxima página (null = no hay más). */
  cursor: string | null;
}

export interface ChannelConnector {
  /** Igual a channel_accounts.provider y a la key de la feature del plan. */
  readonly provider: string;
  pushStock(ctx: ConnectorContext, p: StockPush): Promise<void>;
  pushPrice(ctx: ConnectorContext, p: PricePush): Promise<void>;
  fetchOrders(ctx: ConnectorContext, q: FetchOrdersQuery): Promise<FetchOrdersResult>;
  /** Confirma al canal que la orden quedó en el POS (puede ser un no-op si el canal no lo pide). */
  ackOrder(ctx: ConnectorContext, externalOrderId: string): Promise<void>;
}

export type ChannelErrorCode =
  | "rate_limited"
  | "unauthorized"
  | "not_found"
  | "validation"
  | "server_error"
  | "network";

/** Error del canal: el worker decide reintento, espera o definitivo con esto. */
export class ChannelApiError extends Error {
  constructor(
    readonly code: ChannelErrorCode,
    message: string,
    readonly status: number | null = null,
    readonly retryable: boolean = code === "server_error" || code === "network",
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "ChannelApiError";
  }
}
