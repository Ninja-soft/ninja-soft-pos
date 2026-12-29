// =============================================================================
// PAY-21 · Pata de reintegro de una devolución por Payway (ADR-067, adenda 2).
//
// La Edge `payway` (action 'refund' con return_refund_id) toma la pata con
// runReturnLeg (_mp_refund_claim('payway') → ejecutar → _mp_refund_finish) y
// este módulo es el "ejecutar": mira lo ya pedido para la pata, re-consulta el
// pago, deja la fila en payway_refunds, pide la devolución y registra el
// resultado (fila + audit_logs, ambos chequeados). La base y la red entran por
// interfaces, así corre igual en Deno y en Vitest
// (tests/unit/paywayRefundLeg.test.ts). El dialecto de Payway vive en
// _shared/payway.ts (buildRefund / parseRefund / checkRefundTarget).
//
// Payway no documenta clave de idempotencia: un segundo POST podría devolver
// dos veces. Por eso nunca se manda si ya hay una fila de la pata que pudo
// salir (priorAttempt) y el claim pasa una pata trabada a 'error'.
// =============================================================================
import { buildRefund, checkRefundTarget, parseRefund, paywayPaymentId, paywayRefundPath } from "./payway.ts";
import { afterProviderWrites, priorAttempt, type LegClaim, type LegOutcome, type PriorLedgerRow } from "./returnRefundLeg.ts";

type DbErr = { message?: string; code?: string } | null;

/** Acceso a payway_refunds y audit_logs (service_role, siempre con tenant). */
export interface PaywayLegStore {
  priorRows(legId: string): Promise<{ data: PriorLedgerRow[] | null; error: DbErr }>;
  /** Todas las filas del cobro (cualquier pata o sin pata), para el tope. */
  intentRows(intentId: string): Promise<{ data: { amount: number | string; status: string; error_code?: string | null }[] | null; error: DbErr }>;
  insertRow(row: Record<string, unknown>): Promise<{ id: string | null; error: DbErr }>;
  /** Cierra la fila (sólo si sigue 'requested'). */
  updateRow(id: string, patch: Record<string, unknown>): Promise<{ error: DbErr }>;
  audit(entry: { entity_id: string; action: string; after_data: Record<string, unknown> }): Promise<{ error: DbErr }>;
}

/** Pedido HTTP a la API v2 de Payway (con la apikey privada). Tira si no hay red. */
export type PaywayHttp = (method: "GET" | "POST", path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

export interface PaywayIntent {
  id: string;
  /** Lo cobrado (pesos, con recargo de cuotas si lo hubo). */
  amount: number | string;
  status: string;
  mp_payment_id: unknown;
}

export async function executePaywayLeg(io: {
  store: PaywayLegStore;
  http: PaywayHttp;
  tenantId: string;
  userId: string;
  intent: PaywayIntent;
  leg: LegClaim;
  sandbox: boolean;
}): Promise<LegOutcome> {
  const { store, http, intent, leg } = io;
  const paymentId = paywayPaymentId(intent.mp_payment_id);
  if (intent.status !== "approved" || !paymentId) return { state: "failed", code: "not_refundable" };
  const body = buildRefund(leg.amount);
  if (!body) return { state: "failed", code: "invalid_amount" };

  // Lo que ya se pidió para ESTA pata: no se vuelve a mandar si pudo salir.
  const prior = await store.priorRows(leg.id);
  if (prior.error) return { state: "failed", code: "needs_review:prior_read" };
  const again = priorAttempt(prior.data ?? []);
  if (again) return again;

  // Tope local (paid - refunded, nunca más): lo que salió o pudo salir del
  // cobro por Payway (filas vivas, hechas o con respuesta dudosa) + esta pata
  // no puede pasar lo cobrado. Cubre el reintento de una pata que falló firme
  // después de que otra usó ese margen. Si se pasa: exceed_amount (sin respaldo).
  const all = await store.intentRows(intent.id);
  if (all.error || !all.data) return { state: "failed", code: "needs_review:cap_read" };
  const out = all.data.reduce((acc, r) => {
    const code = r.error_code ?? "";
    const maybe =
      r.status === "requested" || r.status === "initiated" || r.status === "refunded" ||
      (r.status === "failed" && (code === "" || code.startsWith("retry_") || code.startsWith("needs_review")));
    return maybe ? acc + Math.round(Number(r.amount) * 100) : acc;
  }, 0);
  const paidCents = Math.round(Number(intent.amount) * 100);
  if (!Number.isFinite(paidCents) || out + body.amount > paidCents) return { state: "failed", code: "exceed_amount" };

  // El pago RE-CONSULTADO tiene que ser el del intent y cubrir el monto.
  let pay: { status: number; body: unknown };
  try {
    pay = await http("GET", `/payments/${paymentId}`);
  } catch {
    return { state: "failed", code: "retry_network" };
  }
  if (pay.status === 404) return { state: "failed", code: "payment_not_found" };
  if (pay.status === 401 || pay.status === 403) return { state: "failed", code: "not_connected" };
  if (pay.status < 200 || pay.status >= 300) return { state: "failed", code: `retry_${pay.status || "network"}` };
  const bad = checkRefundTarget(pay.body, intent.id, body.amount);
  if (bad) return { state: "failed", code: bad };

  const ins = await store.insertRow({
    tenant_id: io.tenantId,
    intent_id: intent.id,
    return_refund_id: leg.id,
    payment_id: paymentId,
    amount: body.amount / 100,
    status: "requested",
    requested_by: io.userId,
  });
  if (ins.error || !ins.id) {
    // Nada salió todavía: otra devolución en curso del mismo cobro, o falla al grabar.
    return { state: "failed", code: ins.error?.code === "23505" ? "refund_in_progress" : "retry_insert" };
  }
  const rowId = ins.id;

  let res: { status: number; body: unknown };
  try {
    res = await http("POST", paywayRefundPath(paymentId), body);
  } catch {
    res = { status: 0, body: null };
  }
  const o = parseRefund(res.status, res.body, body.amount);

  const ledger = await store.updateRow(rowId, { status: o.state, error_code: o.code, refund_ref: o.ref });
  const audit = await store.audit({
    entity_id: rowId,
    action: `payway_refund_${o.state}`,
    after_data: {
      intent_id: intent.id,
      payment_id: paymentId,
      amount: body.amount / 100,
      amount_cents: body.amount,
      http_status: res.status,
      code: o.code,
      refund_ref: o.ref,
      sandbox: io.sandbox,
      return_refund_id: leg.id,
      sale_id: leg.sale_id,
    },
  });
  return afterProviderWrites({ state: o.state, code: o.code, ref: o.ref ?? rowId }, { ledger, audit }, rowId);
}
