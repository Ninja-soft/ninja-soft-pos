// =============================================================================
// PAY-20 · Pata de reintegro de una devolución por el medio original (Talo,
// Ualá Bis, dLocal Go). ADR-067, adenda.
//
// return_sale_v2 deja la pata en mp_refunds ('pending'). La Edge del medio la
// toma con _mp_refund_claim(p_provider), pide la devolución con SU lógica de
// siempre (tabla talo_refunds / ualabis_refunds / dlocalgo_refunds, cliente
// del medio, clasificación de la respuesta) y la cierra con _mp_refund_finish
// (auditado). Este módulo sólo orquesta: claim → ejecutar → finish, y traduce
// el estado del medio al de mp_refunds. Sin imports: corre igual en Deno y en
// Vitest (tests/unit/returnRefundLeg.test.ts).
// =============================================================================

export type LegProvider = "talo" | "ualabis" | "dlocalgo" | "payway"; // PAY-21: payway
export type LegStatus = "approved" | "in_process" | "failed" | "error";

export interface LegClaim {
  id: string;
  amount: number;
  intent_id: string;
  provider_key: string;
  sale_id: string;
  payment_id: string;
  idempotency_key: string;
}

/** Resultado del pedido al medio: el de su classifyRefundResponse. */
export interface LegOutcome {
  state: string;
  code: string | null;
  ref?: string | null;
}

type RpcRes = { data: unknown; error: { message: string } | null };
export interface RpcClient {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<RpcRes>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Id de la pata que manda el wizard (body.return_refund_id) o null. */
export function returnRefundId(body: Record<string, unknown>): string | null {
  const v = body.return_refund_id;
  return typeof v === "string" && UUID_RE.test(v) ? v : null;
}

/**
 * Estado del medio → estado de mp_refunds.
 *   refunded → approved · initiated → in_process (el medio lo procesa) ·
 *   failed con código dudoso (retry_*, red, 5xx, pedido en curso) → error
 *   (se reintenta, no se pasa a efectivo: la plata pudo haber salido) ·
 *   failed / not_refunded → failed (se puede reintentar o pasar a efectivo o vale).
 */
export function legStatus(o: LegOutcome): LegStatus {
  if (o.state === "refunded") return "approved";
  if (o.state === "initiated") return "in_process";
  const code = o.code ?? "";
  if (code.startsWith("retry_") || code.startsWith("needs_review") || code === "refund_in_progress") return "error";
  return "failed";
}

/** Fila de la tabla del medio enlazada a la pata (return_refund_id). */
export interface PriorLedgerRow {
  id: string;
  status: string;
  error_code?: string | null;
  refund_ref?: string | null;
}

/**
 * Antes de volver a pedir la devolución de una pata (reintento o pata que
 * quedó trabada), se mira lo que ya se pidió para ESA pata en la tabla del
 * medio. Talo, Ualá Bis y dLocal Go no aceptan clave de idempotencia: un
 * segundo pedido podría devolver dos veces.
 *   * hecha (refunded) → approved, sin mandar nada.
 *   * aceptada (initiated) → in_process, sin mandar nada.
 *   * en curso (requested) o fallida con respuesta dudosa (retry_*, needs_review*)
 *     → error 'needs_review:prior_attempt': no se manda; hay que revisar en el medio.
 *   * sólo rechazos firmes (failed / not_refunded con código del medio) o
 *     ninguna fila → null: se puede pedir de nuevo.
 */
export function priorAttempt(rows: readonly PriorLedgerRow[] | null | undefined): LegOutcome | null {
  const list = rows ?? [];
  const done = list.find((r) => r.status === "refunded");
  if (done) return { state: "refunded", code: null, ref: done.refund_ref ?? done.id };
  const live = list.find((r) => r.status === "initiated");
  if (live) return { state: "initiated", code: null, ref: live.refund_ref ?? live.id };
  const doubtful = list.find((r) => {
    if (r.status === "requested") return true;
    const code = r.error_code ?? "";
    return r.status === "failed" && (code === "" || code.startsWith("retry_") || code.startsWith("needs_review"));
  });
  if (doubtful) return { state: "failed", code: "needs_review:prior_attempt", ref: doubtful.id };
  return null;
}

/**
 * Después de que el medio respondió: si no se pudo registrar el estado en la
 * tabla del medio o la auditoría, la pata no pasa en silencio. Queda en
 * 'error' (needs_review:*), sin respaldo en efectivo o vale, con la referencia
 * del medio para revisarla.
 */
export function afterProviderWrites(
  outcome: LegOutcome,
  writes: { ledger: { error: unknown } | null; audit: { error: unknown } | null },
  ledgerId: string,
): LegOutcome {
  const failed = writes.ledger?.error ? "ledger" : writes.audit?.error ? "audit" : null;
  if (!failed) return outcome;
  return { state: "failed", code: `needs_review:${failed}_write_${outcome.state}`, ref: outcome.ref ?? ledgerId };
}

/** Respuesta HTTP de un claim que no se pudo tomar. */
function claimErrorResponse(refundId: string, c: Record<string, unknown>): { http: number; body: Record<string, unknown> } {
  const code = String(c.error);
  if (code === "already_final") {
    return {
      http: 200,
      body: { status: c.status, refund_id: refundId, mp_refund_id: c.mp_refund_id ?? null, unchanged: true },
    };
  }
  // Trabada en 'processing': el claim ya la pasó a 'error' (sólo reintento).
  if (code === "stale_processing") {
    return { http: 409, body: { status: "error", error: code, refund_id: refundId } };
  }
  const http =
    code === "forbidden" || code === "feature_not_in_plan"
      ? 403
      : code === "in_progress" || code === "provider_mismatch" || code === "intent_mismatch"
        ? 409
        : 404;
  return { http, body: { error: code, refund_id: refundId } };
}

/**
 * claim → ejecutar → finish. `execute` recibe la pata tomada y hace el pedido
 * al medio (fila en su tabla + llamada + auditoría propia). Nunca deja la
 * pata en 'processing': si execute tira, se cierra como 'error' (reintentable).
 * Respuesta con la forma de la Edge mp_refund: { status, refund_id, mp_refund_id, error }.
 */
export async function runReturnLeg(
  admin: RpcClient,
  ctx: { refundId: string; tenantId: string; userId: string; provider: LegProvider; intentId: string },
  execute: (claim: LegClaim) => Promise<LegOutcome>,
): Promise<{ http: number; body: Record<string, unknown> }> {
  const { data, error } = await admin.rpc("_mp_refund_claim", {
    p_id: ctx.refundId,
    p_tenant: ctx.tenantId,
    p_user: ctx.userId,
    p_provider: ctx.provider,
    // Se valida en el claim, antes de tocar la pata.
    p_intent: ctx.intentId,
  });
  if (error) return { http: 500, body: { error: "claim_failed", refund_id: ctx.refundId } };
  const c = (data ?? {}) as Record<string, unknown>;
  if (c.error) return claimErrorResponse(ctx.refundId, c);
  const claim: LegClaim = {
    id: String(c.id),
    amount: Number(c.amount),
    intent_id: String(c.intent_id),
    provider_key: String(c.provider_key),
    sale_id: String(c.sale_id),
    payment_id: String(c.payment_id),
    idempotency_key: String(c.idempotency_key),
  };

  let outcome: LegOutcome;
  if (claim.intent_id !== ctx.intentId || claim.provider_key !== ctx.provider) {
    // No debería pasar (el claim ya lo valida). Sin pedir nada y sin abrir el
    // respaldo: 'error', sólo reintento.
    outcome = { state: "failed", code: "needs_review:intent_mismatch" };
  } else {
    try {
      outcome = await execute(claim);
    } catch {
      outcome = { state: "failed", code: "retry_network" };
    }
  }

  const status = legStatus(outcome);
  const ref = outcome.ref ? String(outcome.ref).slice(0, 80) : null;
  const fin = await admin.rpc("_mp_refund_finish", {
    p_id: claim.id,
    p_tenant: ctx.tenantId,
    p_user: ctx.userId,
    p_status: status,
    p_mp_refund_id: ref,
    p_mp_status: outcome.state.slice(0, 40),
    p_error_code: status === "failed" || status === "error" ? outcome.code : null,
    p_error_detail: null,
    p_provider_payment_id: null,
    p_raw: null,
  });
  if (fin.error) {
    // La pata queda en 'processing' (el próximo claim la pasa a 'error' y el
    // reintento mira la fila del medio): se avisa en vez de dar el estado por bueno.
    return { http: 500, body: { status: "error", refund_id: claim.id, mp_refund_id: ref, error: "needs_review:finish" } };
  }
  return {
    http: 200,
    body: {
      status,
      refund_id: claim.id,
      mp_refund_id: ref,
      error: status === "failed" || status === "error" ? outcome.code : null,
    },
  };
}
