import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { giftCardsApi } from "./api";

// PRD-09 (ADR-301). Los códigos completos (forSale) no se cachean entre
// aperturas: gcTime 0 y sin reintentos, así no quedan en la caché de la app.

export function useGiftCardProducts(enabled = true) {
  return useQuery({
    queryKey: ["gift-cards", "products"],
    enabled,
    queryFn: () => giftCardsApi.products(),
    staleTime: 60_000,
  });
}

export function useSaleGiftCardCount(saleId: string | null, enabled = true) {
  return useQuery({
    queryKey: ["gift-cards", "sale-count", saleId],
    enabled: enabled && Boolean(saleId),
    queryFn: () => giftCardsApi.countForSale(saleId!),
    staleTime: 30_000,
  });
}

export function usePrintableGiftCards(saleId: string | null, enabled = true) {
  return useQuery({
    queryKey: ["gift-cards", "printable", saleId],
    enabled: enabled && Boolean(saleId),
    queryFn: () => giftCardsApi.forSale(saleId!),
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
}

export function useGiftCardList(enabled = true) {
  return useQuery({
    queryKey: ["gift-cards", "list"],
    enabled,
    queryFn: () => giftCardsApi.list(),
  });
}

export function useGiftCardLookup() {
  return useMutation({ mutationFn: (code: string) => giftCardsApi.lookup(code) });
}

export function useGiftCardValidity(enabled = true) {
  return useQuery({
    queryKey: ["gift-cards", "validity"],
    enabled,
    queryFn: () => giftCardsApi.getValidityDays(),
  });
}

export function useSaveGiftCardValidity() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (days: number | null) => giftCardsApi.saveValidityDays(days),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["gift-cards", "validity"] }),
  });
}
