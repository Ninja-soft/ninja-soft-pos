// =============================================================================
// PAY-22 · Devolución de un cobro Mobbex: lógica PURA, sin red ni Deno.
// Testeada con Vitest (tests/unit/pay22ProviderRefunds.test.ts y los fixtures
// sintéticos tests/fixtures/payments/mobbex/refund-*.json). Ninguna Edge la
// importa todavía: el registro del front la deja `enabled: false` hasta
// validarla con un cobro real (ADR-305). Sólo importa ./mobbex.ts (puro).
//
// Contrato (doc oficial https://mobbex.dev/devoluciones, leída 2027-01-01):
//   * POST https://api.mobbex.com/p/operations/{ID}/refund, headers
//     x-api-key + x-access-token, cuerpo { total } en pesos con punto decimal.
//     Sin `total` Mobbex devuelve la operación completa: el monto va SIEMPRE
//     explícito (un reintento por el total podría pasar lo cobrado).
//   * Respuesta de ejemplo: 200 { result: true, status_message: "Aprobado" }.
//     No trae id de la devolución: la referencia es el id de la operación.
//   * Devolución total en el día = cancelación (webhook 601); desde el día
//     siguiente, devolución (602). Parcial en el día: "dará error"; desde el
//     día siguiente la operación queda pagada en parte (webhook 200).
//   * POS: POS:POS_ACTION_SENT_TO_POS (se completa en la terminal) y
//     POS:POS_ACTION_REQUIRED (falta la terminal).
//   * Binance, Pix, QR interoperable, Debin y efectivo no se devuelven.
//   * No documenta códigos HTTP de error ni clave de idempotencia: la
//     idempotencia tendrá que ser local (como Payway, ADR-067 adenda 2).
// INFERIDO (validar con el primer caso real): que un `result:false` con
// `code` sea un rechazo firme (el checkout responde así a los errores) y que
// la operación re-consultada (GET /p/operations/{uid}) quede en 6xx cuando se
// devolvió por completo.
// =============================================================================
import { MOBBEX_API, mobbexStatus, unwrapOperation } from "./mobbex.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null;
const round2 = (n: number) => Math.round(n * 100) / 100;

export const mobbexRefundUrl = (operationId: string) =>
  `${MOBBEX_API}/p/operations/${encodeURIComponent(operationId)}/refund`;

/** Día calendario en Argentina (UTC-3, sin horario de verano). */
export function arDay(iso: string | Date): string | null {
  const t = typeof iso === "string" ? Date.parse(iso) : iso.getTime();
  if (!Number.isFinite(t)) return null;
  return new Date(t - 3 * 3600_000).toISOString().slice(0, 10);
}

export type MobbexRefundPlan =
  | { ok: true; body: { total: number }; kind: "cancel" | "refund" | "partial" }
  | { ok: false; code: string };

/**
 * Cuerpo de la devolución. `paid` es lo cobrado en la operación; `paidAt` y
 * `now` deciden si es en el día (sólo total) o después (total o parcial).
 */
export function planMobbexRefund(p: { amount: number; paid: number; paidAt: string; now: Date }): MobbexRefundPlan {
  const amount = round2(Number(p.amount));
  const paid = round2(Number(p.paid));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, code: "invalid_amount" };
  if (!Number.isFinite(paid) || amount > paid + 0.001) return { ok: false, code: "exceed_amount" };
  const full = Math.abs(amount - paid) < 0.005;
  const paidDay = arDay(p.paidAt);
  const today = arDay(p.now);
  if (!paidDay || !today) return { ok: false, code: "needs_review:paid_at" };
  const sameDay = paidDay === today;
  if (sameDay && !full) return { ok: false, code: "mobbex_partial_same_day" };
  return { ok: true, body: { total: amount }, kind: full ? (sameDay ? "cancel" : "refund") : "partial" };
}

/** Resultado de la devolución, con los estados de las tablas *_refunds. */
export interface MobbexRefundOutcome {
  state: "refunded" | "initiated" | "failed";
  code: string | null;
  ref: string | null;
}

/**
 * Respuesta de POST /p/operations/{ID}/refund. Los códigos de duda empiezan
 * con retry_ o needs_review: la pata queda en 'error' sin efectivo ni vale.
 *   result:true → refunded · POS_ACTION_SENT_TO_POS → initiated ·
 *   POS_ACTION_REQUIRED → failed mobbex_pos_required (firme) ·
 *   result:false con code → failed mobbex_rejected:<code> (firme) ·
 *   401/403 → not_connected · 404 → payment_not_found ·
 *   2xx ilegible o sin result → needs_review:* · 5xx, red o ilegible → retry_*.
 */
export function parseMobbexRefund(httpStatus: number, body: unknown, operationId: string | null): MobbexRefundOutcome {
  const ref = operationId ? operationId.slice(0, 64) : null;
  const ok = httpStatus >= 200 && httpStatus < 300;
  if (httpStatus === 401 || httpStatus === 403) return { state: "failed", code: "not_connected", ref };
  if (httpStatus === 404) return { state: "failed", code: "payment_not_found", ref };
  if (!isObj(body)) {
    if (ok) return { state: "failed", code: "needs_review:unparsed_response", ref };
    return { state: "failed", code: `retry_${httpStatus || "network"}`, ref };
  }
  const code = str(body.code) ?? "";
  if (/POS_ACTION_SENT_TO_POS/i.test(code)) return { state: "initiated", code: null, ref };
  if (/POS_ACTION_REQUIRED/i.test(code)) return { state: "failed", code: "mobbex_pos_required", ref };
  if (body.result === true && ok) return { state: "refunded", code: null, ref };
  if (body.result === false && code && httpStatus < 500) {
    return { state: "failed", code: `mobbex_rejected:${code}`.slice(0, 60), ref };
  }
  if (ok) return { state: "failed", code: "needs_review:unknown_response", ref };
  return { state: "failed", code: `retry_${httpStatus || "network"}`, ref };
}

/**
 * Antes de pedir, la operación RE-CONSULTADA (GET /p/operations/{uid}) tiene
 * que ser la del intent (reference), estar pagada y cubrir el monto. Devuelve
 * null si se puede pedir o el código por el que no.
 *   6xx (cancelada / devuelta) → already_refunded · otra referencia →
 *   needs_review:reference_mismatch · pendiente → not_paid · 4xx →
 *   not_refundable · total menor → exceed_amount.
 */
export function checkMobbexRefundTarget(body: unknown, intentId: string, amount: number): string | null {
  const op = unwrapOperation(body);
  if (!op) return "payment_not_found";
  if (op.reference !== intentId) return "needs_review:reference_mismatch";
  const code = Number(op.code ?? NaN);
  if (code >= 600 && code < 700) return "already_refunded";
  const st = mobbexStatus(op.code);
  if (st === null) return `needs_review:payment_status_${op.code ?? "none"}`.slice(0, 60);
  if (st === "pending") return "not_paid";
  if (st === "rejected") return "not_refundable";
  if (op.total === null || op.total + 0.001 < round2(Number(amount))) return "exceed_amount";
  return null;
}
