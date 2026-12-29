"use client";

import { useQuery } from "@tanstack/react-query";
import { offlineApi } from "@/modules/pos/offline/api";

/**
 * PRD-69: cuántas ventas offline del turno quedaron en revisión (needs_review).
 * La clave cuelga de ["offline-sales"], que ya invalidan la sincronización y la
 * bandeja al resolver. null = no se pidió o falló (el aviso no se muestra).
 */
export function useShiftOfflineReview(shiftId: string | null) {
  return useQuery({
    queryKey: ["offline-sales", "shift-review", shiftId],
    queryFn: () => offlineApi.shiftReviewCount(shiftId!),
    enabled: Boolean(shiftId),
    staleTime: 30_000,
  });
}
