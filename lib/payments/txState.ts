// =============================================================================
// lib/payments/txState.ts (PAY-15, ADR-290)
//
// Estado central de una transacción de cobro. Espejo exacto de la función SQL
// `payment_tx_state` (migración 20270211130000_pay15_estado_transacciones), que
// usa la vista `payment_transactions_v`. Lógica pura: la paridad SQL = TS la
// prueba tests/integration/rls-payment-transactions.test.ts.
//
// Reglas:
//   - Sin señal de cobro (intent no aprobado y nada de reintegro, disputa ni
//     liquidación conciliada): pending → iniciada, rejected → rechazada,
//     cancelled / expired → anulada.
//   - Con cobro (intent approved, pago sin intent o alguna fuente que dice que
//     la plata se movió): gana el estado más avanzado,
//     en_disputa > reversada > conciliada > autorizada.
//   - reversada: contracargo perdido o reintegrado el total (tolerancia de
//     medio centavo). Un reintegro parcial no cambia el estado: se ve en
//     `refunded`.
//   - Un vencido que después se aprueba (PAY-26) ya tiene status approved:
//     queda autorizada.
// =============================================================================

export const TX_STATES = [
  "iniciada",
  "autorizada",
  "rechazada",
  "reversada",
  "anulada",
  "conciliada",
  "en_disputa",
] as const;

export type TxState = (typeof TX_STATES)[number];

export type TxStateInput = {
  /** mp_payment_intents.status; null = pago sin intent (ya cobrado). */
  intentStatus: string | null;
  amount: number;
  refunded: number;
  /** Contracargo o reclamo abierto o en revisión. */
  openDispute: boolean;
  /** Contracargo resuelto en contra del vendedor. */
  chargebackLost: boolean;
  /** Línea de liquidación conciliada o pago marcado como conciliado. */
  settled: boolean;
};

export function txState(i: TxStateInput): TxState {
  const refunded = Number(i.refunded) || 0;
  const charged =
    (i.intentStatus ?? "approved") === "approved" || i.settled || i.openDispute || i.chargebackLost || refunded > 0;
  if (!charged) {
    if (i.intentStatus === "pending") return "iniciada";
    if (i.intentStatus === "rejected") return "rechazada";
    return "anulada";
  }
  if (i.openDispute) return "en_disputa";
  if (i.chargebackLost || refunded + 0.005 >= Number(i.amount)) return "reversada";
  if (i.settled) return "conciliada";
  return "autorizada";
}
