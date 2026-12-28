// =============================================================================
// Reintegro del botón de arrepentimiento por Mercado Pago (FIS-055 · ADR-237).
// Puro: sin red ni Deno (lo importan la Edge platform_withdrawal_refund y
// Vitest).
//
//  * mpRefundTargets(plan): los pagos del plan congelado al aprobar que se
//    pueden devolver por la API de MP (método mp_preapproval / mp_checkout con
//    id numérico de pago) y cuántos quedan para registrar a mano.
//  * withdrawalRefundIdempotencyKey: misma clave en cada reintento, así MP no
//    devuelve dos veces el mismo pago.
//  * summarizeRefunds(results, manual): el pedido se marca reintegrado sólo si
//    TODOS los pagos de MP quedaron approved / in_process y no hay pagos para
//    registrar a mano.
// =============================================================================

import type { MpRefundResult } from "./mpRefund.ts";

export interface PlanPayment {
  id: string;
  method: string;
  provider?: string | null;
  external_id?: string | null;
  amount_cents: number;
}

export interface MpTarget {
  paymentId: string;
  mpPaymentId: string;
  amountCents: number;
}

const MP_METHODS = new Set(["mp_preapproval", "mp_checkout"]);

export function mpRefundTargets(plan: unknown): { targets: MpTarget[]; manual: PlanPayment[] } {
  const pays = (plan && typeof plan === "object" && Array.isArray((plan as { payments?: unknown }).payments)
    ? (plan as { payments: unknown[] }).payments
    : []) as PlanPayment[];
  const targets: MpTarget[] = [];
  const manual: PlanPayment[] = [];
  for (const p of pays) {
    if (!p || typeof p !== "object" || typeof p.id !== "string") continue;
    const ext = typeof p.external_id === "string" ? p.external_id.trim() : "";
    if (MP_METHODS.has(p.method) && /^\d+$/.test(ext) && Number(p.amount_cents) > 0) {
      targets.push({ paymentId: p.id, mpPaymentId: ext, amountCents: Number(p.amount_cents) });
    } else {
      manual.push(p);
    }
  }
  return { targets, manual };
}

export function withdrawalRefundIdempotencyKey(requestId: string, paymentId: string): string {
  return `wdr-${requestId}-${paymentId}`;
}

export interface RefundAttempt {
  paymentId: string;
  mpPaymentId: string;
  result: MpRefundResult;
}

export function summarizeRefunds(
  attempts: RefundAttempt[],
  manualCount: number,
): { allOk: boolean; markRefunded: boolean; refundIds: string[]; failed: RefundAttempt[] } {
  const ok = (a: RefundAttempt) => a.result.outcome === "approved" || a.result.outcome === "in_process";
  const failed = attempts.filter((a) => !ok(a));
  const allOk = attempts.length > 0 && failed.length === 0;
  return {
    allOk,
    markRefunded: allOk && manualCount === 0,
    refundIds: attempts.filter(ok).map((a) => a.result.refundId!).filter(Boolean),
    failed,
  };
}
