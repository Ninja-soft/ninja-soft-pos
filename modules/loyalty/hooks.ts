"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LoyaltyProgramDraft } from "@/lib/loyalty/points";
import { loyaltyApi } from "./api";

export const loyaltyKeys = {
  balance: (customerId: string | null | undefined) => ["loyalty", "balance", customerId] as const,
  ledger: (customerId: string | null | undefined) => ["loyalty", "ledger", customerId] as const,
  program: ["loyalty", "program"] as const,
};

/** Saldo de puntos del cliente. `enabled=false` sin la feature (no pega a la base). */
export function usePointsBalance(customerId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: loyaltyKeys.balance(customerId),
    enabled: enabled && Boolean(customerId),
    staleTime: 15_000,
    retry: false,
    queryFn: () => loyaltyApi.balance(customerId!),
  });
}

export function usePointsLedger(customerId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: loyaltyKeys.ledger(customerId),
    enabled: enabled && Boolean(customerId),
    staleTime: 15_000,
    queryFn: () => loyaltyApi.ledger(customerId!),
  });
}

export function useLoyaltyProgram(enabled = true) {
  return useQuery({
    queryKey: loyaltyKeys.program,
    enabled,
    staleTime: 60_000,
    queryFn: () => loyaltyApi.program(),
  });
}

export function useSaveLoyaltyProgram() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (draft: LoyaltyProgramDraft) => loyaltyApi.saveProgram(draft),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: loyaltyKeys.program });
      qc.invalidateQueries({ queryKey: ["loyalty", "balance"] });
    },
  });
}

/**
 * Canje a saldo a favor. La clave de idempotencia la genera quien abre el
 * canje (una por intento): reintentar con la misma no duplica.
 */
export function useRedeemPoints() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { customerId: string; points: number; clientRequestId: string }) =>
      loyaltyApi.redeem(v.customerId, v.points, v.clientRequestId),
    onSuccess: (_r, v) => {
      qc.invalidateQueries({ queryKey: loyaltyKeys.balance(v.customerId) });
      qc.invalidateQueries({ queryKey: loyaltyKeys.ledger(v.customerId) });
      // Saldo a favor del POS (pill + medio de pago) y la ficha 360.
      qc.invalidateQueries({ queryKey: ["customers", "store-credit", v.customerId] });
      qc.invalidateQueries({ queryKey: ["customers", "c360"] });
    },
  });
}
