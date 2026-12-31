// PAY-15 (ADR-290): filas de ejemplo para la paridad SQL (payment_tx_state) = TS (txState).
// Las usan tests/unit/txState.test.ts y tests/integration/rls-payment-transactions.test.ts.
import type { TxState, TxStateInput } from "@/lib/payments/txState";

const row = (over: Partial<TxStateInput>): TxStateInput => ({
  intentStatus: "approved",
  amount: 1000,
  refunded: 0,
  openDispute: false,
  chargebackLost: false,
  settled: false,
  ...over,
});

export const TX_STATE_CASES: { input: TxStateInput; expected: TxState }[] = [
  { input: row({ intentStatus: "pending" }), expected: "iniciada" },
  { input: row({ intentStatus: "rejected" }), expected: "rechazada" },
  { input: row({ intentStatus: "cancelled" }), expected: "anulada" },
  { input: row({ intentStatus: "expired" }), expected: "anulada" },
  { input: row({}), expected: "autorizada" },
  { input: row({ intentStatus: null }), expected: "autorizada" },
  { input: row({ refunded: 250.5 }), expected: "autorizada" },
  { input: row({ settled: true }), expected: "conciliada" },
  { input: row({ intentStatus: null, settled: true, refunded: 100 }), expected: "conciliada" },
  { input: row({ refunded: 1000 }), expected: "reversada" },
  { input: row({ refunded: 999.996, settled: true }), expected: "reversada" },
  { input: row({ chargebackLost: true }), expected: "reversada" },
  { input: row({ intentStatus: "rejected", refunded: 1000 }), expected: "reversada" },
  { input: row({ openDispute: true }), expected: "en_disputa" },
  { input: row({ openDispute: true, refunded: 1000, settled: true }), expected: "en_disputa" },
  { input: row({ intentStatus: "pending", openDispute: true }), expected: "en_disputa" },
  { input: row({ intentStatus: "expired", settled: true }), expected: "conciliada" },
  { input: row({ intentStatus: "pending", amount: 0.01, refunded: 0 }), expected: "iniciada" },
];
