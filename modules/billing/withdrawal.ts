"use client";

// =============================================================================
// Botón de arrepentimiento (FIS-055 · ADR-237): tipos y hooks sobre las RPC de
// 20270204160000_fis055_boton_arrepentimiento. Todo pasa por RPC (security
// definer); el front nunca escribe platform_withdrawal_requests.
// =============================================================================

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";

type RpcClient = {
  rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
};

async function call<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  const client = createClient() as unknown as RpcClient;
  const { data, error } = await client.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export type WithdrawalStatus = "received" | "approved" | "refunded" | "rejected_out_of_term" | "rejected_no_contract";

export interface WithdrawalPlanPayment {
  id: string;
  method: string;
  provider: string | null;
  external_id: string | null;
  amount_cents: number;
  paid_at: string;
}

export interface WithdrawalRequest {
  id: string;
  code: string;
  tenant_id: string | null;
  tenant_name: string | null;
  source: "public" | "owner";
  email: string;
  doc_number: string | null;
  full_name: string | null;
  reason: string | null;
  status: WithdrawalStatus;
  contracted_at: string | null;
  deadline_date: string | null;
  in_term: boolean;
  refund_plan: {
    payments: WithdrawalPlanPayment[];
    charges: { id: string; description: string; total_cents: number }[];
    total_cents: number;
  } | null;
  refund_amount_cents: number | null;
  refund_method: string | null;
  refund_reference: string | null;
  resolution_note: string | null;
  approved_at: string | null;
  refunded_at: string | null;
  resolved_at: string | null;
  created_at: string;
}

export interface MyWithdrawalStatus {
  eligible: boolean;
  in_term?: boolean;
  is_lifetime?: boolean;
  contracted_at?: string | null;
  deadline_date?: string | null;
  request: {
    code: string;
    status: WithdrawalStatus;
    created_at: string;
    resolution_note: string | null;
    refund_amount_cents: number | null;
  } | null;
}

export interface OwnerWithdrawResult {
  code: string;
  status: WithdrawalStatus;
  deadline_date: string | null;
  resolution_note: string | null;
  existing: boolean;
}

const MP_METHODS = new Set(["mp_preapproval", "mp_checkout"]);

/** Pagos del plan que se devuelven por la API de Mercado Pago (mismo criterio que la Edge). */
export function mpRefundablePayments(r: Pick<WithdrawalRequest, "refund_plan">): WithdrawalPlanPayment[] {
  return (r.refund_plan?.payments ?? []).filter(
    (p) => MP_METHODS.has(p.method) && /^\d+$/.test(String(p.external_id ?? "").trim()),
  );
}

// ── Dueño ───────────────────────────────────────────────────────────────────

export function useMyWithdrawalStatus(enabled = true) {
  return useQuery({
    queryKey: ["withdrawal", "mine"],
    queryFn: () => call<MyWithdrawalStatus | null>("my_withdrawal_status"),
    enabled,
    staleTime: 60_000,
  });
}

export function useOwnerWithdraw() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (reason: string) =>
      call<OwnerWithdrawResult>("owner_withdraw_subscription", { p_reason: reason.trim() || null }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["withdrawal"] });
      void qc.invalidateQueries({ queryKey: ["my-subscription"] });
    },
  });
}

// ── Staff (bandeja de Cobranzas) ────────────────────────────────────────────

export function useWithdrawalRequests(status: WithdrawalStatus | null) {
  return useQuery({
    queryKey: ["withdrawal", "internal", status],
    queryFn: () => call<WithdrawalRequest[]>("internal_withdrawal_requests", { p_status: status }),
  });
}

export function useWithdrawalMutations() {
  const qc = useQueryClient();
  const done = () => {
    void qc.invalidateQueries({ queryKey: ["withdrawal"] });
    void qc.invalidateQueries({ queryKey: ["billing"] });
  };
  const resolve = useMutation({
    mutationFn: (v: { id: string; action: "approve" | "reject_out_of_term" | "reject_no_contract"; tenantId?: string | null; note?: string | null }) =>
      call<WithdrawalRequest>("internal_withdrawal_resolve", {
        p_request: v.id,
        p_action: v.action,
        p_tenant: v.tenantId || null,
        p_note: v.note?.trim() || null,
      }),
    onSuccess: done,
  });
  const markRefunded = useMutation({
    mutationFn: (v: { id: string; method: "transfer" | "cash" | "other" | "mp"; reference: string }) =>
      call<WithdrawalRequest>("internal_withdrawal_mark_refunded", {
        p_request: v.id,
        p_method: v.method,
        p_reference: v.reference.trim() || null,
      }),
    onSuccess: done,
  });
  const mpRefund = useMutation({
    mutationFn: async (id: string) => {
      const supabase = createClient();
      const { data, error } = await supabase.functions.invoke("platform_withdrawal_refund", {
        body: { request_id: id },
      });
      if (error) throw error;
      const res = data as { ok?: boolean; marked?: boolean; error?: string; pending_manual?: number };
      if (res?.error) throw new Error(res.error);
      return res;
    },
    onSuccess: done,
  });
  return { resolve, markRefunded, mpRefund };
}

/** Frena el débito automático de MP del negocio (best effort, como la baja). */
export async function cancelTenantPreapproval(tenantId: string): Promise<void> {
  try {
    const supabase = createClient();
    await supabase.functions.invoke("mp_subscription_pause", {
      body: { action: "cancel", tenant_id: tenantId },
    });
  } catch {
    /* la suscripción ya quedó cancelada en la base; MP se puede cancelar desde la ficha. */
  }
}
