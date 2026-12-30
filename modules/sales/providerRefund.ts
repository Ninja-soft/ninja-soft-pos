"use client";

// PAY-20 · Reintegro por el medio original (ADR-067, adenda): opciones de
// Talo / Ualá Bis / dLocal Go / Payway (provider_refund_options), pedido de la pata a
// la Edge de cada medio y, para Mercado Pago, la Edge mp_refund de siempre.
// La RPC no está en types/database.ts: se castea. Sin la migración, las
// opciones vuelven vacías y el wizard sigue sólo con Mercado Pago.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { invalidateRefundQueries, runMpRefund, type MpRefundRunResult } from "@/modules/sales/mpRefund";
import { refundProviderFor, type ProviderRefundOptions } from "@/lib/payments/refundProviders";

type Loose = {
  rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
};
const loose = () => createClient() as unknown as Loose;

export async function fetchProviderRefundOptions(saleId: string): Promise<ProviderRefundOptions | null> {
  const { data, error } = await loose().rpc("provider_refund_options", { p_sale_id: saleId });
  if (error || !data) return null;
  const o = data as ProviderRefundOptions;
  return {
    feature: Boolean(o.feature),
    is_supervisor: Boolean(o.is_supervisor),
    providers: o.providers ?? {},
    payments: (o.payments ?? []).map((p) => ({
      ...p,
      paid: Number(p.paid),
      refunded: Number(p.refunded),
      refundable: Number(p.refundable),
    })),
  };
}

export function useProviderRefundOptions(saleId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["sales", "provider-refund-options", saleId],
    enabled: enabled && Boolean(saleId),
    staleTime: 15_000,
    queryFn: () => fetchProviderRefundOptions(saleId!),
  });
}

/**
 * Pide la pata de la devolución al medio. Mercado Pago → Edge mp_refund;
 * Talo / Ualá Bis / dLocal Go → la Edge del medio con action 'refund' y
 * return_refund_id. Nunca tira: devuelve el estado o el error.
 */
export async function runReturnRefund(input: {
  providerKey: string | null | undefined;
  refundId: string;
  intentId: string | null | undefined;
}): Promise<MpRefundRunResult> {
  const p = refundProviderFor(input.providerKey);
  if (!p || p.key === "mercadopago") return runMpRefund(input.refundId);
  if (!input.intentId) return { status: "error", refund_id: input.refundId, error: "intent_mismatch" };
  const supabase = createClient();
  const { data, error } = await supabase.functions.invoke(p.edge, {
    body: { action: "refund", intent_id: input.intentId, return_refund_id: input.refundId },
  });
  let res = data as (MpRefundRunResult & { error?: string }) | null;
  if (error) {
    const ctx = (error as { context?: Response }).context;
    try {
      res = ctx ? await ctx.json() : null;
    } catch {
      res = null;
    }
    if (!res) return { status: "error", refund_id: input.refundId, error: "retry_network" };
  }
  if (res && "status" in res && res.status) return res;
  return { status: "error", refund_id: input.refundId, error: res?.error ?? "retry_unknown" };
}

export function useRunReturnRefund() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: runReturnRefund,
    onSettled: () => invalidateRefundQueries(qc),
  });
}
