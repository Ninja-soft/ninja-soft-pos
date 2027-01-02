// PRD-20 (ADR-333): segundos y toques por venta en el POS. Lógica pura del
// cronómetro y de la cola local de filas a enviar a `pos_sale_timings`.
//
// Garantías (el cobro nunca depende de esto):
//   · nada personal: sólo venta, ms, toques, ítems y si hubo toque táctil;
//   · el envío es diferido y en lote; si falla por red la fila queda en
//     localStorage (tope MAX_BUFFER, vence a BUFFER_TTL_MS) y se reintenta al
//     volver la conexión; cualquier otro error la descarta;
//   · ninguna función tira: errores de storage o de red se tragan.
//
// No usa la cola offline de ventas (ADR-077): una venta sin conexión no tiene
// sale_id todavía y no se mide.

export interface SaleTimingRow {
  tenant_id: string;
  sale_id: string;
  ms: number;
  taps: number;
  items: number;
  is_touch: boolean;
}

export interface BufferedTiming extends SaleTimingRow {
  /** Epoch ms en que se encoló (para vencerla). */
  at: number;
}

export interface TimerState {
  /** performance.now() del primer ítem; null = carrito vacío / sin medir. */
  startedAt: number | null;
  taps: number;
  touched: boolean;
}

export const BUFFER_KEY = "ninja:pos-sale-timings:v1";
export const MAX_BUFFER = 50;
export const BUFFER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Tope de la columna (check ms <= 86400000): más de un día no es un cobro. */
export const MAX_MS = 86_400_000;

export const idleTimer = (): TimerState => ({ startedAt: null, taps: 0, touched: false });

/** El carrito pasó de vacío a tener ítems: arranca la medición. */
export function onCartSize(state: TimerState, size: number, now: number): TimerState {
  if (size <= 0) return idleTimer();
  if (state.startedAt == null) return { startedAt: now, taps: 0, touched: false };
  return state;
}

/** Un pointerdown en la pantalla del POS mientras se arma la venta. */
export function onTap(state: TimerState, pointerType: string | null | undefined): TimerState {
  if (state.startedAt == null) return state;
  return {
    ...state,
    taps: state.taps + 1,
    touched: state.touched || pointerType === "touch" || pointerType === "pen",
  };
}

/** Fila de la venta confirmada; null si no se estaba midiendo. */
export function buildRow(
  state: TimerState,
  input: { tenantId: string | null; saleId: string | null | undefined; items: number; now: number; coarsePointer: boolean },
): SaleTimingRow | null {
  if (state.startedAt == null || !input.tenantId || !input.saleId) return null;
  const ms = Math.round(input.now - state.startedAt);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_MS) return null;
  return {
    tenant_id: input.tenantId,
    sale_id: input.saleId,
    ms,
    taps: Math.max(0, Math.min(100_000, Math.floor(state.taps))),
    items: Math.max(0, Math.min(100_000, Math.floor(input.items))),
    is_touch: state.touched || input.coarsePointer,
  };
}

// ---------------------------------------------------------------------------
// Cola local
// ---------------------------------------------------------------------------

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function isRow(x: unknown): x is BufferedTiming {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.tenant_id === "string" &&
    typeof r.sale_id === "string" &&
    typeof r.ms === "number" &&
    typeof r.taps === "number" &&
    typeof r.items === "number" &&
    typeof r.is_touch === "boolean" &&
    typeof r.at === "number"
  );
}

export function readBuffer(storage: StorageLike | null | undefined, now: number): BufferedTiming[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(BUFFER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRow).filter((r) => now - r.at <= BUFFER_TTL_MS);
  } catch {
    return [];
  }
}

export function writeBuffer(storage: StorageLike | null | undefined, rows: BufferedTiming[]): void {
  if (!storage) return;
  try {
    if (rows.length === 0) storage.removeItem(BUFFER_KEY);
    else storage.setItem(BUFFER_KEY, JSON.stringify(rows.slice(-MAX_BUFFER)));
  } catch {
    // Storage lleno o bloqueado: la métrica se pierde, la venta no.
  }
}

/** Suma una fila (sin duplicar la venta) respetando el tope. */
export function enqueue(rows: BufferedTiming[], row: SaleTimingRow, now: number): BufferedTiming[] {
  const rest = rows.filter((r) => r.sale_id !== row.sale_id);
  return [...rest, { ...row, at: now }].slice(-MAX_BUFFER);
}

export type SendResult = "ok" | "retry" | "drop";

/**
 * Envía en un solo lote las filas del negocio actual. Devuelve la cola que
 * queda: sin las enviadas (ok) ni las descartadas (drop); con ellas si hay que
 * reintentar (retry). Las filas de otro negocio quedan hasta vencer.
 */
export async function flushBuffer(
  rows: BufferedTiming[],
  tenantId: string | null,
  send: (rows: SaleTimingRow[]) => Promise<SendResult>,
): Promise<BufferedTiming[]> {
  if (!tenantId) return rows;
  const mine = rows.filter((r) => r.tenant_id === tenantId);
  if (mine.length === 0) return rows;
  let res: SendResult;
  try {
    res = await send(mine.map(({ at: _at, ...r }) => r));
  } catch {
    res = "retry";
  }
  if (res === "retry") return rows;
  return rows.filter((r) => r.tenant_id !== tenantId);
}

