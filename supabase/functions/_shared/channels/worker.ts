// =============================================================================
// _shared/channels/worker.ts (PLT-56 · H170 · ADR-255). PURO (base y
// conectores inyectados).
//
// Worker genérico de la cola `channel_jobs`: toma un lote con lease
// (channel_jobs_claim), despacha cada trabajo al conector de su provider y lo
// cierra (channel_job_finish). La Edge `channel_worker` sólo arma las
// dependencias reales; los tests usan un conector falso.
//
//   stock_push / price_push  snapshot ABSOLUTO del vínculo al enviar
//                            (channel_link_snapshot) -> pushStock / pushPrice
//                            -> channel_link_pushed. Pasan por writeGate: con
//                            la cuenta en sólo lectura terminan `done` con
//                            `writes_disabled` sin llamar al canal.
//   orders_fetch             fetchOrders -> ingestOrder (lo provee cada
//                            provider, PLT-57) -> encola un order_ack por
//                            orden ingresada. Sin ingestOrder: error con
//                            espera larga (nunca se dan por leídas).
//   order_ack                ackOrder(ref).
// =============================================================================
import { CHANNEL_WRITE_KINDS, writeGate } from "./writeGate.ts";
import { ChannelApiError, type ChannelConnector, type ChannelOrder, type ConnectorContext } from "./types.ts";

// deno-lint-ignore no-explicit-any
export type Rpc = (fn: string, args: Record<string, unknown>) => Promise<any>;

export interface ChannelJobRow {
  id: string;
  tenant_id: string;
  account_id: string;
  provider: string;
  kind: string;
  ref: string | null;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

export interface IngestResult {
  ok: boolean;
  note?: string;
}

export interface ChannelWorkerDeps {
  rpc: Rpc;
  connector(provider: string): ChannelConnector | null;
  context(job: ChannelJobRow): ConnectorContext;
  /** Orden del canal -> pedido del POS (idempotente). Lo suma cada provider (PLT-57). */
  ingestOrder?(ctx: ConnectorContext, order: ChannelOrder): Promise<IngestResult>;
  now?: () => number;
  rand?: () => number;
}

export type Outcome =
  | { status: "done" | "ignored"; note?: string }
  | { status: "error" | "retry"; error: string; retryMs: number };

const LONG_WAIT_MS = 6 * 3600_000;

/** Backoff exponencial con jitter: 30 s, 1 min, 2 min… hasta 6 h. */
export function channelBackoffMs(attempt: number, rand: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempt));
  const base = Math.min(30_000 * 2 ** (n - 1), LONG_WAIT_MS);
  return Math.round(base * (0.75 + rand() * 0.5));
}

/** Error del canal o de la red -> resultado de la cola. */
export function channelOutcomeOf(e: unknown, attempt: number, rand?: () => number): Outcome {
  if (e instanceof ChannelApiError) {
    if (e.code === "rate_limited") return { status: "retry", error: e.message.slice(0, 480), retryMs: e.retryAfterMs ?? 10_000 };
    if (e.retryable) return { status: "error", error: e.message.slice(0, 480), retryMs: channelBackoffMs(attempt, rand) };
    // Credenciales, validación, no encontrado: reintentar pronto no cambia nada.
    return { status: "error", error: `${e.code}: ${e.message}`.slice(0, 480), retryMs: LONG_WAIT_MS };
  }
  const msg = e instanceof Error ? e.message : String(e);
  return { status: "error", error: msg.slice(0, 480), retryMs: channelBackoffMs(attempt, rand) };
}

interface LinkSnapshot {
  push_enabled: boolean;
  reason?: string;
  external_product_id?: string;
  external_variant_id?: string | null;
  qty?: number | null;
  price?: number | string | null;
}

async function snapshotOf(deps: ChannelWorkerDeps, job: ChannelJobRow): Promise<LinkSnapshot | null> {
  const link = String(job.payload?.link_id ?? "");
  if (!link) return null;
  return ((await deps.rpc("channel_link_snapshot", { p_link: link, p_kind: job.kind })) ?? null) as LinkSnapshot | null;
}

async function runStockPush(deps: ChannelWorkerDeps, conn: ChannelConnector, job: ChannelJobRow): Promise<Outcome> {
  const s = await snapshotOf(deps, job);
  if (!s) return { status: "done", note: "invalid_payload" };
  if (!s.push_enabled) return { status: "done", note: s.reason ?? "push_disabled" };
  if (s.qty === null || s.qty === undefined || !s.external_product_id) return { status: "done", note: "no_stock_tracking" };
  const qty = Math.max(0, Math.floor(Number(s.qty)));
  await conn.pushStock(deps.context(job), {
    externalProductId: s.external_product_id,
    externalVariantId: s.external_variant_id ?? null,
    qty,
  });
  await deps.rpc("channel_link_pushed", { p_link: job.payload.link_id, p: { stock: qty } });
  return { status: "done" };
}

async function runPricePush(deps: ChannelWorkerDeps, conn: ChannelConnector, job: ChannelJobRow): Promise<Outcome> {
  const s = await snapshotOf(deps, job);
  if (!s) return { status: "done", note: "invalid_payload" };
  if (!s.push_enabled) return { status: "done", note: s.reason ?? "push_disabled" };
  const price = s.price === null || s.price === undefined ? NaN : Number(s.price);
  if (!Number.isFinite(price) || price < 0 || !s.external_product_id) return { status: "done", note: "no_price" };
  const rounded = Math.round(price * 100) / 100;
  await conn.pushPrice(deps.context(job), {
    externalProductId: s.external_product_id,
    externalVariantId: s.external_variant_id ?? null,
    price: rounded,
  });
  await deps.rpc("channel_link_pushed", { p_link: job.payload.link_id, p: { price: rounded } });
  return { status: "done" };
}

async function runOrdersFetch(deps: ChannelWorkerDeps, conn: ChannelConnector, job: ChannelJobRow): Promise<Outcome> {
  if (!deps.ingestOrder) return { status: "error", error: "orders_not_supported", retryMs: LONG_WAIT_MS };
  const ctx = deps.context(job);
  const since = typeof job.payload?.since === "string" ? job.payload.since : null;
  const cursor = typeof job.payload?.cursor === "string" ? job.payload.cursor : null;
  const res = await conn.fetchOrders(ctx, { since, cursor });
  let ingested = 0;
  for (const o of res.orders ?? []) {
    const r = await deps.ingestOrder(ctx, o);
    // Una orden que no entró corta la página: el trabajo se reintenta entero
    // (el ingreso es idempotente) y no se avanza el cursor ni se da por hecho.
    if (!r.ok) {
      return { status: "error", error: `ingest_failed:${o.externalId}:${r.note ?? ""}`.slice(0, 480), retryMs: channelBackoffMs(job.attempts, deps.rand) };
    }
    ingested++;
    await deps.rpc("_channel_enqueue", {
      p_account: job.account_id,
      p_kind: "order_ack",
      p_dedupe: `order_ack:${job.account_id}:${o.externalId}`.slice(0, 300),
      p_ref: o.externalId.slice(0, 120),
      p_payload: {},
      p_delay_seconds: 0,
      p_user: null,
    });
  }
  if (res.cursor) {
    // Página siguiente: otro trabajo (coalescido por cuenta).
    await deps.rpc("_channel_enqueue", {
      p_account: job.account_id,
      p_kind: "orders_fetch",
      // Clave propia de la paginación: el orders_fetch periódico (`orders_fetch:<cuenta>`) no pisa el cursor.
      p_dedupe: `orders_fetch:${job.account_id}:page`,
      p_ref: null,
      p_payload: { since, cursor: res.cursor },
      p_delay_seconds: 0,
      p_user: null,
    });
  }
  return { status: "done", note: `ingested:${ingested}` };
}

/** Un trabajo de la cola. Nunca lanza: todo error es un Outcome. */
export async function processChannelJob(deps: ChannelWorkerDeps, job: ChannelJobRow): Promise<Outcome> {
  try {
    const conn = deps.connector(job.provider);
    if (!conn) return { status: "error", error: "provider_not_supported", retryMs: LONG_WAIT_MS };
    const blocked = await writeGate(job.kind, CHANNEL_WRITE_KINDS, () =>
      deps.rpc("channel_account_writes_enabled", { p_account: job.account_id }),
    );
    if (blocked) return blocked;
    switch (job.kind) {
      case "stock_push":
        return await runStockPush(deps, conn, job);
      case "price_push":
        return await runPricePush(deps, conn, job);
      case "orders_fetch":
        return await runOrdersFetch(deps, conn, job);
      case "order_ack":
        if (!job.ref) return { status: "done", note: "invalid_payload" };
        await conn.ackOrder(deps.context(job), job.ref);
        return { status: "done" };
      default:
        return { status: "done", note: "kind_not_supported" };
    }
  } catch (e) {
    return channelOutcomeOf(e, job.attempts, deps.rand);
  }
}

/** Argumentos de channel_job_finish para un resultado (mismo mapeo que ml_worker). */
export function finishArgs(job: ChannelJobRow, o: Outcome): Record<string, unknown> {
  return {
    p_id: job.id,
    p_status: o.status === "ignored" ? "done" : o.status,
    p_error: "error" in o ? o.error : (o.note ?? null),
    p_result: "note" in o && o.note ? { note: o.note, provider: job.provider } : null,
    p_retry_ms: "retryMs" in o ? o.retryMs : null,
  };
}

/** Vacía la cola dentro del presupuesto. Devuelve cuántos trabajos cerró. */
export async function runChannelQueue(deps: ChannelWorkerDeps, opts: { budgetMs: number; batch?: number }): Promise<number> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  let jobs = 0;
  while (now() - t0 < opts.budgetMs) {
    const batch = ((await deps.rpc("channel_jobs_claim", { p_limit: opts.batch ?? 20 })) ?? []) as ChannelJobRow[];
    if (!batch.length) break;
    for (const j of batch) {
      const o = await processChannelJob(deps, j);
      await deps.rpc("channel_job_finish", finishArgs(j, o));
      jobs++;
    }
  }
  return jobs;
}
