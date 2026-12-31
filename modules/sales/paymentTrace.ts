"use client";

// Trazabilidad por transacción (PAY-16, ADR-292): lee la vista de PAY-15
// (payment_transactions_v) y los eventos de cada cobro (intents, webhook_events
// por payload_ref, audit_logs del intent, reintegros y disputas) y arma la
// línea de tiempo con lib/payments/txTimeline.ts.
//
// Sólo lectura y con la RLS de quien consulta: la vista y webhook_events
// devuelven filas sólo a dueño / encargado (o internal_scope()). A un cajero
// la vista le devuelve 0 filas y el hook queda vacío (la UI muestra lo de
// siempre). Cada select pide columnas nombradas: nunca payload, before_data /
// after_data, card_voucher ni secretos.
import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import { formatCurrency } from "@/lib/utils/format";
import {
  buildTxTimeline,
  txRefs,
  type TxAuditEvent,
  type TxDispute,
  type TxEvent,
  type TxIntentRefs,
  type TxRefund,
  type TxRow,
  type TxWebhookEvent,
} from "@/lib/payments/txTimeline";

export type TxTrace = { tx: TxRow; events: TxEvent[] };

const TX_COLS =
  "source, id, intent_id, payment_id, sale_id, provider_key, method, amount, refunded, state, intent_status, in_dispute, settled_at, created_at, updated_at";

type Rows<T> = { data: T[] | null; error: { message: string } | null };
// Vista y tablas fuera de types/database.ts: se castea el builder.
type Loose = {
  from: (t: string) => {
    select: (cols: string) => LooseQuery;
  };
};
type LooseQuery = PromiseLike<Rows<Record<string, unknown>>> & {
  eq: (c: string, v: unknown) => LooseQuery;
  in: (c: string, v: unknown[]) => LooseQuery;
  gte: (c: string, v: unknown) => LooseQuery;
  or: (f: string) => LooseQuery;
  order: (c: string, o: { ascending: boolean }) => LooseQuery;
  limit: (n: number) => LooseQuery;
};

const num = (v: unknown) => Number(v ?? 0) || 0;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function rows<T>(q: PromiseLike<Rows<Record<string, unknown>>>): Promise<T[]> {
  const { data, error } = await q;
  // Sin permiso o sin la migración: se muestra lo que haya.
  if (error) return [];
  return (data ?? []) as unknown as T[];
}

export async function fetchSalePaymentTrace(saleId: string, saleCreatedAt: string | null): Promise<TxTrace[]> {
  const db = createClient() as unknown as Loose;
  if (!UUID_RE.test(saleId)) return [];
  const tenantId = await getCurrentTenantId();
  if (!tenantId) return [];

  let txq = db.from("payment_transactions_v").select(TX_COLS).eq("sale_id", saleId).eq("tenant_id", tenantId);
  txq = txq.order("created_at", { ascending: true }).limit(50);
  const txs = (await rows<TxRow>(txq)).map((t) => ({
    ...t,
    amount: num(t.amount),
    refunded: num(t.refunded),
    in_dispute: Boolean(t.in_dispute),
  }));
  if (txs.length === 0) return [];

  const intentIds = [...new Set(txs.map((t) => t.intent_id).filter((v): v is string => !!v && UUID_RE.test(v)))];
  const intents = intentIds.length
    ? await rows<TxIntentRefs>(
        db.from("mp_payment_intents").select("id, mp_payment_id, mp_order_id, preference_id").eq("tenant_id", tenantId).in("id", intentIds),
      )
    : [];
  const intentOf = new Map(intents.map((i) => [i.id, i]));
  const refs = [...new Set(txs.flatMap((t) => txRefs(t, t.intent_id ? (intentOf.get(t.intent_id) ?? null) : null)))];
  const since = new Date(Math.min(...txs.map((t) => Date.parse(t.created_at))) - 86_400_000).toISOString();

  const [webhooks, audits, refunds, disputes] = await Promise.all([
    refs.length
      ? rows<TxWebhookEvent>(
          db
            .from("webhook_events")
            .select("id, status, http_status, error, payload_ref, created_at")
            .eq("tenant_id", tenantId)
            .gte("created_at", since)
            .in("payload_ref", refs)
            .order("created_at", { ascending: true })
            .limit(200),
        )
      : Promise.resolve([]),
    intentIds.length
      ? rows<TxAuditEvent>(
          db
            .from("audit_logs")
            .select("id, action, entity_id, created_at")
            .eq("tenant_id", tenantId)
            .eq("entity_type", "mp_payment_intents")
            .in("entity_id", intentIds)
            .order("created_at", { ascending: true })
            .limit(200),
        )
      : Promise.resolve([]),
    rows<TxRefund>(
      db
        .from("mp_refunds")
        .select("id, intent_id, payment_id, amount, status, created_at, completed_at")
        .eq("tenant_id", tenantId)
        .eq("sale_id", saleId)
        .limit(100),
    ),
    rows<TxDispute>(
      db
        .from("payment_disputes")
        .select("id, kind, status, amount, intent_id, payment_id, occurred_at, resolved_at")
        .eq("tenant_id", tenantId)
        .or(intentIds.length ? `sale_id.eq.${saleId},intent_id.in.(${intentIds.join(",")})` : `sale_id.eq.${saleId}`)
        .limit(100),
    ),
  ]);

  return txs.map((tx) => ({
    tx,
    events: buildTxTimeline({
      tx,
      intent: tx.intent_id ? (intentOf.get(tx.intent_id) ?? null) : null,
      saleCreatedAt,
      webhooks,
      audits,
      refunds: refunds.map((r) => ({ ...r, amount: num(r.amount) })),
      disputes: disputes.map((d) => ({ ...d, amount: num(d.amount) })),
      formatMoney: formatCurrency,
    }),
  }));
}

/** Transacciones de la venta con su línea de tiempo (vacío para el cajero). */
export function useSalePaymentTrace(
  saleId: string | null,
  saleCreatedAt: string | null,
  opts: { enabled: boolean; live?: boolean },
) {
  return useQuery({
    queryKey: ["sales", "payment-trace", saleId],
    enabled: opts.enabled && Boolean(saleId),
    staleTime: 15_000,
    refetchInterval: opts.live ? 30_000 : false,
    retry: false,
    queryFn: () => fetchSalePaymentTrace(saleId!, saleCreatedAt),
  });
}
