// PAY-10 · Checklist de "primer cobro" de un intent.
//
// Lógica pura (sin red ni base): recibe las filas que leyó
// first-charge-check.ts y arma el checklist ✓/✗. Así se testea sin Supabase.
//
// Qué mira, en orden:
//   1. intent   — `approved` y con monto.
//   2. venta    — el intent quedó en una venta (`sale_id` o payments.reference)
//                 y el pago de esa venta, con su `payments.method`.
//   3. aviso    — webhook recibido (`webhook_events` ok) o, si no hubo, polling.
//   4. concil.  — aparece en Cobros QR con su venta o en una línea de liquidación.
//   5. audit    — hay filas en `audit_logs` del intent o de la venta.
//   6. reinteg. — si hubo devoluciones, en qué estado quedaron.
//
// Nunca recibe ni imprime secretos: sólo ids, montos, estados y fechas.
// readOnlyFetch (abajo) es el fetch del cliente de Supabase del script.

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface CheckItem {
  key: "intent" | "sale" | "notice" | "reconciliation" | "audit" | "refund";
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface IntentRow {
  id: string;
  tenant_id: string;
  provider_key: string;
  status: string;
  amount: number | string | null;
  paid_amount?: number | string | null;
  mp_payment_id?: string | null;
  mp_order_id?: string | null;
  preference_id?: string | null;
  mp_env?: string | null;
  sale_id: string | null;
  created_at: string;
  updated_at?: string | null;
}

export interface PaymentRow {
  id: string;
  sale_id: string;
  method: string;
  amount: number | string;
  reference: string | null;
  reconciled_at?: string | null;
}

export interface SaleRow {
  id: string;
  number: number | null;
  status: string;
  total: number | string | null;
}

export interface WebhookEventRow {
  provider: string;
  function_name: string;
  status: string; // ok | error | ignored
  http_status: number | null;
  payload_ref: string | null;
  created_at: string;
}

export interface SettlementLineRow {
  id: string;
  provider_key: string;
  kind: string;
  match_status: string;
  gross: number | string;
  net: number | string;
  payment_id: string | null;
  intent_id: string | null;
}

export interface AuditRow {
  entity_type: string;
  entity_id: string | null;
  action: string;
  created_at: string;
}

export interface RefundRow {
  table: string; // mp_refunds | talo_refunds | ualabis_refunds | dlocalgo_refunds | payway_refunds
  status: string;
  amount: number | string;
}

export interface FirstChargeRows {
  intent: IntentRow | null;
  payments: PaymentRow[];
  sale: SaleRow | null;
  webhookEvents: WebhookEventRow[];
  settlementLines: SettlementLineRow[];
  auditLogs: AuditRow[];
  refunds: RefundRow[];
  /** Tablas que no se pudieron leer (no existen en ese entorno, permisos). */
  unreadable?: string[];
}

/** fetch que sólo deja pasar lecturas (GET/HEAD). */
export const readOnlyFetch: typeof fetch = (input, init) => {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return Promise.reject(new Error(`first-charge-check es de sólo lectura: se bloqueó un ${method}`));
  }
  return fetch(input, init);
};

const REFUND_OK = new Set(["approved", "refunded", "fallback"]);
const REFUND_PENDING = new Set(["pending", "processing", "in_process", "requested", "initiated"]);

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function num(v: number | string | null | undefined): number {
  const n = typeof v === "string" ? Number(v) : v ?? 0;
  return Number.isFinite(n) ? (n as number) : 0;
}

function money(v: number): string {
  return `$${v.toFixed(2)}`;
}

/** Ids externos con los que las Edge *_webhook registran `payload_ref`. */
export function webhookRefs(intent: IntentRow): string[] {
  const refs = [intent.id, intent.mp_payment_id, intent.mp_order_id, intent.preference_id];
  return Array.from(new Set(refs.filter((r): r is string => typeof r === "string" && r.trim() !== "")));
}

function checkIntent(intent: IntentRow): CheckItem {
  const amount = num(intent.amount);
  const env = intent.mp_env ? ` · ${intent.mp_env}` : "";
  const paid = intent.paid_amount == null ? null : num(intent.paid_amount);
  const paidTxt = paid == null ? "" : ` · pagado ${money(paid)}`;
  const base = `${intent.provider_key}${env} · ${intent.status} · ${money(amount)}${paidTxt}`;
  if (intent.status !== "approved") {
    return { key: "intent", label: "Intent aprobado con monto", status: "fail", detail: base };
  }
  if (amount <= 0) {
    return { key: "intent", label: "Intent aprobado con monto", status: "fail", detail: `${base} (monto inválido)` };
  }
  if (paid != null && Math.abs(paid - amount) > 0.01) {
    return {
      key: "intent",
      label: "Intent aprobado con monto",
      status: "warn",
      detail: `${base} (lo pagado no coincide con el monto)`,
    };
  }
  return { key: "intent", label: "Intent aprobado con monto", status: "ok", detail: base };
}

function checkSale(rows: FirstChargeRows, intent: IntentRow): CheckItem {
  const label = "Venta con el pago del intent";
  const pays = rows.payments.filter((p) => p.reference === intent.id);
  const saleId = intent.sale_id ?? pays[0]?.sale_id ?? null;
  if (!saleId) {
    const status: CheckStatus = intent.status === "approved" ? "fail" : "skip";
    return {
      key: "sale",
      label,
      status,
      detail: intent.status === "approved" ? "cobro aprobado sin venta (revisar en Cobros QR)" : "sin venta",
    };
  }
  if (!rows.sale) {
    return { key: "sale", label, status: "fail", detail: `sale_id ${saleId} no encontrada` };
  }
  const saleTxt = `venta #${rows.sale.number ?? "?"} (${rows.sale.status})`;
  if (pays.length === 0) {
    return { key: "sale", label, status: "fail", detail: `${saleTxt} sin pago con reference = intent` };
  }
  const methods = Array.from(new Set(pays.map((p) => p.method))).join(", ");
  const paid = pays.reduce((s, p) => s + num(p.amount), 0);
  const detail = `${saleTxt} · payments.method ${methods} · ${money(paid)}`;
  if (rows.sale.status !== "completed") {
    return { key: "sale", label, status: "warn", detail: `${detail} (la venta no está completada)` };
  }
  if (Math.abs(paid - num(intent.amount)) > 0.01) {
    return { key: "sale", label, status: "warn", detail: `${detail} (difiere del intent ${money(num(intent.amount))})` };
  }
  return { key: "sale", label, status: "ok", detail };
}

function checkNotice(rows: FirstChargeRows): CheckItem {
  const label = "Aviso del proveedor (webhook o polling)";
  const ev = rows.webhookEvents;
  const ok = ev.filter((e) => e.status === "ok");
  const errors = ev.filter((e) => e.status === "error");
  if (ok.length > 0) {
    const fns = Array.from(new Set(ok.map((e) => e.function_name))).join(", ");
    const errTxt = errors.length > 0 ? ` · ${errors.length} con error` : "";
    return { key: "notice", label, status: "ok", detail: `webhook ok ×${ok.length} (${fns})${errTxt}` };
  }
  if (errors.length > 0) {
    const last = errors[errors.length - 1]!;
    return {
      key: "notice",
      label,
      status: "fail",
      detail: `sólo webhooks con error ×${errors.length} (último HTTP ${last.http_status ?? "?"} en ${last.function_name})`,
    };
  }
  const ignored = ev.length > 0 ? ` · ${ev.length} ignorado(s)` : "";
  return {
    key: "notice",
    label,
    status: "warn",
    detail: `sin webhook registrado: se acreditó por polling${ignored}`,
  };
}

function checkReconciliation(rows: FirstChargeRows, intent: IntentRow): CheckItem {
  const label = "Conciliación (Cobros QR o liquidación)";
  const payIds = new Set(rows.payments.filter((p) => p.reference === intent.id).map((p) => p.id));
  const lines = rows.settlementLines.filter(
    (l) => l.intent_id === intent.id || (l.payment_id != null && payIds.has(l.payment_id)),
  );
  const matched = lines.filter((l) => l.match_status === "matched");
  if (matched.length > 0) {
    const l = matched[0]!;
    return {
      key: "reconciliation",
      label,
      status: "ok",
      detail: `línea de liquidación ${l.provider_key} matched · bruto ${money(num(l.gross))} · neto ${money(num(l.net))}`,
    };
  }
  if (lines.length > 0) {
    const states = Array.from(new Set(lines.map((l) => l.match_status))).join(", ");
    return { key: "reconciliation", label, status: "warn", detail: `línea de liquidación sin cerrar (${states})` };
  }
  const hasSale = intent.sale_id != null || payIds.size > 0;
  if (intent.status === "approved" && hasSale) {
    const rec = rows.payments.some((p) => payIds.has(p.id) && p.reconciled_at);
    return {
      key: "reconciliation",
      label,
      status: "ok",
      detail: `en Cobros QR con su venta${rec ? " · payments.reconciled_at marcado" : " · todavía sin línea de liquidación"}`,
    };
  }
  if (intent.status === "approved") {
    return { key: "reconciliation", label, status: "fail", detail: "en Cobros QR como cobro sin venta" };
  }
  return { key: "reconciliation", label, status: "skip", detail: "intent no aprobado" };
}

function checkAudit(rows: FirstChargeRows): CheckItem {
  const label = "Auditoría";
  if (rows.auditLogs.length === 0) {
    return { key: "audit", label, status: "fail", detail: "sin filas en audit_logs del intent ni de la venta" };
  }
  const actions = Array.from(new Set(rows.auditLogs.map((a) => `${a.entity_type}:${a.action}`)));
  const shown = actions.slice(0, 6).join(", ");
  const more = actions.length > 6 ? ` (+${actions.length - 6})` : "";
  return { key: "audit", label, status: "ok", detail: `${rows.auditLogs.length} fila(s) · ${shown}${more}` };
}

function checkRefund(rows: FirstChargeRows): CheckItem {
  const label = "Reintegro (si corresponde)";
  if (rows.refunds.length === 0) {
    return { key: "refund", label, status: "skip", detail: "sin devoluciones" };
  }
  const total = rows.refunds.reduce((s, r) => s + num(r.amount), 0);
  const states = rows.refunds.map((r) => `${r.table}:${r.status}`).join(", ");
  const detail = `${rows.refunds.length} devolución(es) · ${money(total)} · ${states}`;
  if (rows.refunds.some((r) => !REFUND_OK.has(r.status) && !REFUND_PENDING.has(r.status))) {
    return { key: "refund", label, status: "fail", detail };
  }
  if (rows.refunds.some((r) => REFUND_PENDING.has(r.status))) {
    return { key: "refund", label, status: "warn", detail: `${detail} (en curso)` };
  }
  return { key: "refund", label, status: "ok", detail };
}

/** Arma el checklist a partir de las filas leídas. Sin red. */
export function buildFirstChargeChecklist(rows: FirstChargeRows): CheckItem[] {
  const intent = rows.intent;
  if (!intent) {
    return [{ key: "intent", label: "Intent aprobado con monto", status: "fail", detail: "intent no encontrado" }];
  }
  return [
    checkIntent(intent),
    checkSale(rows, intent),
    checkNotice(rows),
    checkReconciliation(rows, intent),
    checkAudit(rows),
    checkRefund(rows),
  ];
}

const ICON: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", skip: "–" };

export function formatChecklist(intentId: string, items: CheckItem[], unreadable: string[] = []): string {
  const lines = [`Primer cobro · intent ${intentId}`, ""];
  for (const it of items) lines.push(`  ${ICON[it.status]} ${it.label}: ${it.detail}`);
  if (unreadable.length > 0) {
    lines.push("", `  (no se pudieron leer: ${unreadable.join(", ")})`);
  }
  const fails = items.filter((i) => i.status === "fail").length;
  const warns = items.filter((i) => i.status === "warn").length;
  lines.push("", fails === 0 ? `Resultado: OK${warns ? ` con ${warns} aviso(s)` : ""}` : `Resultado: ${fails} punto(s) con ✗`);
  return lines.join("\n");
}

/** 0 si no hay ✗; 1 si hay alguno. */
export function checklistExitCode(items: CheckItem[]): number {
  return items.some((i) => i.status === "fail") ? 1 : 0;
}
