"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  servicePacksApi,
  customerPackCreditsApi,
  membershipsApi,
  type MembershipAction,
  type ServicePackInput,
} from "./api";

// ── Definición de packs ───────────────────────────────────────────────────────

export function useServicePacks(activeOnly = false, enabled = true) {
  return useQuery({
    queryKey: ["service-packs", activeOnly],
    enabled,
    queryFn: () => servicePacksApi.list(activeOnly),
  });
}

export function useServicePackMutations() {
  const qc = useQueryClient();
  const inv = () => qc.invalidateQueries({ queryKey: ["service-packs"] });
  return {
    create: useMutation({
      mutationFn: (input: ServicePackInput) => servicePacksApi.create(input),
      onSuccess: inv,
    }),
    update: useMutation({
      mutationFn: (v: { id: string; patch: Partial<ServicePackInput> }) =>
        servicePacksApi.update(v.id, v.patch),
      onSuccess: inv,
    }),
    remove: useMutation({
      mutationFn: (id: string) => servicePacksApi.softDelete(id),
      onSuccess: inv,
    }),
  };
}

// ── Saldo de sesiones del cliente ──────────────────────────────────────────────

// Saldos de pack de un cliente. La key incluye onlyAvailable para no mezclar el
// listado del historial (todos) con el del POS (sólo disponibles).
export function useCustomerPackCredits(
  customerId: string | null | undefined,
  onlyAvailable = false,
) {
  return useQuery({
    queryKey: ["customer-pack-credits", customerId, onlyAvailable],
    enabled: Boolean(customerId),
    queryFn: () => customerPackCreditsApi.list(customerId!, onlyAvailable),
  });
}

// ── Membresías (PRD-30 · ADR-340) ─────────────────────────────────────────────

export function useCustomerMemberships(customerId: string | null | undefined) {
  return useQuery({
    queryKey: ["customer-memberships", customerId],
    enabled: Boolean(customerId),
    queryFn: () => membershipsApi.listByCustomer(customerId!),
  });
}

// Membresías activas que vencen en `days` días (Clientes → Membresías).
export function useMembershipsDue(days: number, enabled = true) {
  return useQuery({
    queryKey: ["memberships-due", days],
    enabled,
    queryFn: () => membershipsApi.listDue(days),
  });
}

// Después de vender, renovar o consumir: la membresía y sus créditos cambian.
export function invalidateMembershipQueries(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: ["customer-memberships"] });
  void qc.invalidateQueries({ queryKey: ["customer-pack-credits"] });
  void qc.invalidateQueries({ queryKey: ["memberships-due"] });
}

// Pausar / reanudar / cancelar (membership_set_status: customers.edit +
// feature membresias, auditada). El servidor es la barrera.
export function useMembershipSetStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; action: MembershipAction; reason?: string }) =>
      membershipsApi.setStatus(v.id, v.action, v.reason),
    onSuccess: () => invalidateMembershipQueries(qc),
  });
}
