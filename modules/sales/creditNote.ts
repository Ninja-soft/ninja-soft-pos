"use client";

// Nota de crédito financiera (PLT-53 · H168, ADR-254): la RPC decide todo
// (plan, capacidad, PIN, tope, cuenta corriente, comprobante y asiento).
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { withSupervisor } from "@/modules/security/supervisor";
import type { CreditTaxLine } from "@/lib/sales/financialCreditNote";

export interface FinancialCreditNoteInput {
  customerId: string;
  saleId?: string | null;
  amount?: number | null;
  pct?: number | null;
  reason: string;
  idempotencyKey: string;
  storeId?: string | null;
}

export interface FinancialCreditNoteResult {
  ok: boolean;
  duplicate: boolean;
  id: string;
  amount: number;
  letter: string | null;
  tax_lines: CreditTaxLine[];
  movement_id: string;
  fiscal_document_id: string | null;
  fiscal_status: string | null;
  balance: number;
}

export async function createFinancialCreditNote(input: FinancialCreditNoteInput): Promise<FinancialCreditNoteResult> {
  const supabase = createClient();
  const run = async () => {
    const { data, error } = await supabase.rpc("financial_credit_note_create" as never, {
      p_customer: input.customerId,
      p_sale: input.saleId ?? null,
      p_amount: input.pct != null ? null : input.amount ?? null,
      p_pct: input.pct ?? null,
      p_reason: input.reason,
      p_idempotency_key: input.idempotencyKey,
      p_store: input.storeId ?? null,
    } as never);
    if (error) throw error;
    return data as unknown as FinancialCreditNoteResult;
  };
  // PIN opcional (acción credit_note): el monto se conoce antes de pedirlo.
  return withSupervisor(run, { credit_note: input.amount ?? null });
}

export function useCreateFinancialCreditNote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createFinancialCreditNote,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["account"] });
      qc.invalidateQueries({ queryKey: ["customers", "history"] });
      qc.invalidateQueries({ queryKey: ["arca"] });
      qc.invalidateQueries({ queryKey: ["sales"] });
    },
  });
}
