// =============================================================================
// lib/payments/txTimeline.ts (PAY-16, ADR-292)
//
// Línea de tiempo de UNA transacción de cobro (fila de payment_transactions_v,
// PAY-15 / ADR-290) armada con lo que el negocio ya guarda:
//   - el intent (creado, aprobado / rechazado / anulado / vencido),
//   - webhook_events (avisos del procesador: ok, error o ignorado; sólo
//     payload_ref, nunca el payload),
//   - audit_logs de entity_type 'mp_payment_intents' (sólo la acción y la
//     hora, nunca before_data / after_data),
//   - la venta, los reintegros (mp_refunds), las disputas (payment_disputes) y
//     la conciliación (settled_at de la vista).
//
// Lógica pura. LISTA BLANCA: cada evento sale de campos nombrados acá; el resto
// de lo que traiga una fila se ignora. Los textos libres (error del webhook)
// pasan por `safeText`, que corta y enmascara cualquier tira de 6 o más dígitos
// (un PAN, un DNI o un CBU nunca llegan a la pantalla).
// =============================================================================

import type { TxState } from "@/lib/payments/txState";

export type TxTone = "success" | "warning" | "danger" | "info" | "neutral";

export const TX_STATE_META: Record<TxState, { label: string; tone: TxTone; hint: string }> = {
  iniciada: { label: "Iniciada", tone: "warning", hint: "El cobro se creó y todavía no se aprobó." },
  autorizada: { label: "Autorizada", tone: "info", hint: "El procesador aprobó el cobro. Falta conciliarlo con la liquidación." },
  rechazada: { label: "Rechazada", tone: "danger", hint: "El procesador rechazó el cobro." },
  reversada: { label: "Reversada", tone: "neutral", hint: "Se reintegró el total o se perdió un contracargo." },
  anulada: { label: "Anulada", tone: "neutral", hint: "El cobro se canceló o venció sin pagarse." },
  conciliada: { label: "Conciliada", tone: "success", hint: "El cobro aparece en la liquidación del procesador." },
  en_disputa: { label: "En disputa", tone: "danger", hint: "Hay un contracargo o un reclamo abierto." },
};

export function txStateMeta(state: string | null | undefined) {
  return (state && TX_STATE_META[state as TxState]) || null;
}

/** Fila de payment_transactions_v (sólo las columnas que usa la UI). */
export type TxRow = {
  source: "intent" | "payment";
  id: string;
  intent_id: string | null;
  payment_id: string | null;
  sale_id: string | null;
  provider_key: string | null;
  method: string | null;
  amount: number;
  refunded: number;
  state: TxState;
  intent_status: string | null;
  in_dispute: boolean;
  settled_at: string | null;
  created_at: string;
  updated_at: string;
};

export type TxIntentRefs = {
  id: string;
  mp_payment_id?: string | null;
  mp_order_id?: string | null;
  preference_id?: string | null;
};

export type TxWebhookEvent = {
  id: string;
  status: "ok" | "error" | "ignored";
  http_status: number | null;
  error: string | null;
  payload_ref: string | null;
  created_at: string;
};

export type TxAuditEvent = { id: string; action: string; entity_id: string | null; created_at: string };

export type TxRefund = {
  id: string;
  intent_id?: string | null;
  payment_id?: string | null;
  amount: number;
  status: string;
  created_at: string;
  completed_at?: string | null;
};

export type TxDispute = {
  id: string;
  kind: string;
  status: string;
  amount: number;
  intent_id?: string | null;
  payment_id?: string | null;
  occurred_at: string;
  resolved_at?: string | null;
};

export type TxEventKind =
  | "created"
  | "audit"
  | "webhook"
  | "approved"
  | "rejected"
  | "cancelled"
  | "sale"
  | "refund"
  | "dispute"
  | "settled";

/** Evento de la línea de tiempo: SÓLO estos campos llegan a la pantalla. */
export type TxEvent = {
  key: string;
  kind: TxEventKind;
  at: string;
  label: string;
  detail: string | null;
  tone: TxTone;
};

export const TX_EVENT_FIELDS = ["key", "kind", "at", "label", "detail", "tone"] as const satisfies readonly (keyof TxEvent)[];

const MAX_TEXT = 80;

/** Texto libre seguro: una línea, corto y sin tiras largas de dígitos. */
export function safeText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\d[\d\s-]{4,}\d/g, (m) => (m.replace(/\D/g, "").length >= 6 ? "••••" : m));
  if (!t) return null;
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
}

const money = (n: number, fmt: (n: number) => string) => fmt(Math.round(Number(n) * 100) / 100);

function auditLabel(action: string): { label: string; tone: TxTone } {
  const a = action.toLowerCase();
  if (a.endsWith("_created")) return { label: "Cobro enviado al procesador", tone: "neutral" };
  if (a.endsWith("_cancelled")) return { label: "Cobro cancelado desde el POS", tone: "warning" };
  if (a.endsWith("_approved")) return { label: "Aprobación confirmada", tone: "success" };
  if (a.endsWith("_failed")) return { label: "No se pudo enviar el cobro", tone: "danger" };
  if (a.endsWith("_mismatch")) return { label: "El importe no coincide", tone: "danger" };
  return { label: "Acción registrada en la auditoría", tone: "neutral" };
}

const WEBHOOK_META: Record<TxWebhookEvent["status"], { label: string; tone: TxTone }> = {
  ok: { label: "Aviso del procesador procesado", tone: "success" },
  error: { label: "Aviso del procesador con error", tone: "danger" },
  ignored: { label: "Aviso del procesador sin cambios", tone: "neutral" },
};

const REFUND_DONE = new Set(["approved", "in_process"]);
const REFUND_FAILED = new Set(["failed", "error"]);

const DISPUTE_LABEL: Record<string, string> = {
  chargeback: "Contracargo",
  claim: "Reclamo",
  refund: "Devolución desde el procesador",
};
const DISPUTE_RESULT: Record<string, { label: string; tone: TxTone }> = {
  won: { label: "ganado", tone: "success" },
  lost: { label: "perdido", tone: "danger" },
  refunded: { label: "devuelto", tone: "neutral" },
  closed: { label: "cerrado", tone: "neutral" },
};

const TERMINAL: Record<string, { kind: TxEventKind; label: string; tone: TxTone }> = {
  approved: { kind: "approved", label: "Cobro aprobado", tone: "success" },
  rejected: { kind: "rejected", label: "Cobro rechazado", tone: "danger" },
  cancelled: { kind: "cancelled", label: "Cobro anulado", tone: "neutral" },
  expired: { kind: "cancelled", label: "Cobro vencido sin pagar", tone: "neutral" },
};

/** Ids externos con los que un webhook puede referirse a la transacción. */
export function txRefs(tx: Pick<TxRow, "intent_id">, intent: TxIntentRefs | null): string[] {
  const out = new Set<string>();
  for (const v of [tx.intent_id, intent?.mp_payment_id, intent?.mp_order_id, intent?.preference_id]) {
    if (v != null && String(v).trim()) out.add(String(v).trim());
  }
  return [...out];
}

const mine = (tx: TxRow, r: { intent_id?: string | null; payment_id?: string | null }) =>
  Boolean((tx.intent_id && r.intent_id === tx.intent_id) || (tx.payment_id && r.payment_id === tx.payment_id));

export function buildTxTimeline(input: {
  tx: TxRow;
  intent?: TxIntentRefs | null;
  saleCreatedAt?: string | null;
  webhooks?: TxWebhookEvent[];
  audits?: TxAuditEvent[];
  refunds?: TxRefund[];
  disputes?: TxDispute[];
  formatMoney: (n: number) => string;
}): TxEvent[] {
  const { tx, formatMoney } = input;
  const ev: TxEvent[] = [];
  const push = (e: TxEvent) => {
    if (e.at) ev.push({ key: e.key, kind: e.kind, at: e.at, label: e.label, detail: e.detail, tone: e.tone });
  };

  push({
    key: "created",
    kind: "created",
    at: tx.created_at,
    label: tx.source === "intent" ? "Cobro iniciado" : "Cobro registrado en el POS",
    detail: money(tx.amount, formatMoney),
    tone: "neutral",
  });

  if (tx.intent_id) {
    for (const a of input.audits ?? []) {
      if (a.entity_id !== tx.intent_id) continue;
      const m = auditLabel(String(a.action ?? ""));
      push({ key: `audit-${a.id}`, kind: "audit", at: a.created_at, label: m.label, detail: null, tone: m.tone });
    }
    const refs = new Set(txRefs(tx, input.intent ?? null));
    for (const w of input.webhooks ?? []) {
      if (!w.payload_ref || !refs.has(w.payload_ref)) continue;
      const m = WEBHOOK_META[w.status] ?? WEBHOOK_META.ignored;
      const parts = [w.http_status ? `HTTP ${Number(w.http_status)}` : null, w.status === "error" ? safeText(w.error) : null];
      push({
        key: `wh-${w.id}`,
        kind: "webhook",
        at: w.created_at,
        label: m.label,
        detail: parts.filter(Boolean).join(" · ") || null,
        tone: m.tone,
      });
    }
    const t = tx.intent_status ? TERMINAL[tx.intent_status] : undefined;
    if (t) push({ key: "terminal", kind: t.kind, at: tx.updated_at, label: t.label, detail: null, tone: t.tone });
  }

  const charged = !["iniciada", "rechazada", "anulada"].includes(tx.state);
  if (tx.sale_id && input.saleCreatedAt && charged) {
    push({ key: "sale", kind: "sale", at: input.saleCreatedAt, label: "Venta registrada", detail: null, tone: "info" });
  }

  for (const r of input.refunds ?? []) {
    if (!mine(tx, r)) continue;
    const done = REFUND_DONE.has(r.status);
    const failed = REFUND_FAILED.has(r.status);
    push({
      key: `refund-${r.id}`,
      kind: "refund",
      at: (done && r.completed_at) || r.created_at,
      label: done ? "Reintegro hecho" : failed ? "Reintegro fallido" : r.status === "fallback" ? "Reintegro por otro medio" : "Reintegro pedido",
      detail: money(r.amount, formatMoney),
      tone: done ? "info" : failed ? "danger" : "warning",
    });
  }

  for (const d of input.disputes ?? []) {
    if (!mine(tx, d)) continue;
    const name = DISPUTE_LABEL[d.kind] ?? "Disputa";
    push({
      key: `dispute-${d.id}`,
      kind: "dispute",
      at: d.occurred_at,
      label: d.kind === "refund" ? name : `${name} abierto`,
      detail: money(d.amount, formatMoney),
      tone: d.kind === "refund" ? "info" : "danger",
    });
    const res = DISPUTE_RESULT[d.status];
    if (d.resolved_at && res && d.kind !== "refund") {
      push({ key: `dispute-${d.id}-end`, kind: "dispute", at: d.resolved_at, label: `${name} ${res.label}`, detail: null, tone: res.tone });
    }
  }

  if (tx.settled_at) {
    push({ key: "settled", kind: "settled", at: tx.settled_at, label: "Conciliado con la liquidación", detail: null, tone: "success" });
  }

  return ev
    .map((e, i) => ({ e, i }))
    .sort((a, b) => Date.parse(a.e.at) - Date.parse(b.e.at) || a.i - b.i)
    .map(({ e }) => e);
}
