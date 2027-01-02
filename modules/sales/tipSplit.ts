"use client";

// Reparto de la propina de una venta (PRD-25 · ADR-335): lectura de
// sale_tip_splits (RLS por negocio) y escritura SÓLO por la RPC
// set_sale_tip_split (dueño, o encargado en el día de la venta; auditada e
// idempotente). La tabla y la RPC no están en types/database.ts: se castean.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import type { TipSplitPart } from "@/lib/tips/saleTipSplit";

type Loose = {
  rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
};
const loose = () => createClient() as unknown as Loose;

export interface SetTipSplitResult {
  changed: boolean;
  splits: TipSplitPart[];
  tip_amount: number;
}

export const tipSplitApi = {
  /** Partes activas del reparto (vacío = la propina va al profesional de la venta). */
  list: async (saleId: string): Promise<TipSplitPart[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("sale_tip_splits" as never)
      .select("professional_id, amount")
      .eq("sale_id", saleId)
      .is("deleted_at", null)
      .order("amount", { ascending: false });
    if (error) throw error;
    return ((data ?? []) as unknown as { professional_id: string; amount: number | string }[]).map((r) => ({
      professional_id: r.professional_id,
      amount: Number(r.amount),
    }));
  },
  /** Guarda el reparto ([] lo borra). El mismo reparto no escribe ni audita. */
  set: async (saleId: string, splits: TipSplitPart[]): Promise<SetTipSplitResult> => {
    const { data, error } = await loose().rpc("set_sale_tip_split", {
      p_sale_id: saleId,
      p_splits: splits.map((s) => ({ professional_id: s.professional_id, amount: s.amount })),
    });
    if (error) throw new Error(error.message);
    const r = (data ?? {}) as { changed?: boolean; splits?: TipSplitPart[]; tip_amount?: number };
    return {
      changed: Boolean(r.changed),
      splits: (r.splits ?? []).map((s) => ({ professional_id: s.professional_id, amount: Number(s.amount) })),
      tip_amount: Number(r.tip_amount ?? 0),
    };
  },
};

export function useSaleTipSplit(saleId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["sales", "tip-split", saleId],
    queryFn: () => tipSplitApi.list(saleId!),
    enabled: enabled && Boolean(saleId),
  });
}

export function useSetSaleTipSplit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { saleId: string; splits: TipSplitPart[] }) => tipSplitApi.set(vars.saleId, vars.splits),
    onSuccess: (_r, vars) => {
      qc.invalidateQueries({ queryKey: ["sales", "tip-split", vars.saleId] });
      // El reporte de productividad lee el reparto.
      qc.invalidateQueries({ queryKey: ["reports"] });
    },
  });
}
