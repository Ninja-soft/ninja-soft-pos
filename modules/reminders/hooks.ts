"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import type { ReminderSettings, ReminderTemplate } from "@/lib/reminders/templates";
import { remindersApi, type ReminderLogFilters } from "./api";

export const reminderKeys = {
  status: ["reminders", "status"] as const,
  log: (f: ReminderLogFilters) => ["reminders", "log", f] as const,
  optOut: (customerId: string | null | undefined) => ["reminders", "opt-out", customerId] as const,
};

/** Estado de la pantalla: feature, flag, email del negocio, permisos y configuración. */
export function useReminderStatus(enabled = true) {
  return useQuery({
    queryKey: reminderKeys.status,
    enabled,
    staleTime: 30_000,
    queryFn: () => remindersApi.status(),
  });
}

export function useSaveReminderSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (
      p: Partial<Omit<ReminderSettings, "templates">> & { templates?: Record<string, ReminderTemplate | null> },
    ) => remindersApi.save(p),
    onSuccess: () => qc.invalidateQueries({ queryKey: reminderKeys.status }),
  });
}

/** Bitácora paginada (RLS: negocio actual + customers.view). */
export function useReminderLog(f: ReminderLogFilters, enabled = true) {
  return useQuery({
    queryKey: reminderKeys.log(f),
    enabled,
    staleTime: 15_000,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const tenantId = await getCurrentTenantId();
      if (!tenantId) return { rows: [], total: 0 };
      return remindersApi.log(tenantId, f);
    },
  });
}

export function useCustomerReminderOptOut(customerId: string | null | undefined) {
  return useQuery({
    queryKey: reminderKeys.optOut(customerId),
    enabled: Boolean(customerId),
    staleTime: 15_000,
    queryFn: async () => {
      const tenantId = await getCurrentTenantId();
      if (!tenantId) return { optOut: false, at: null };
      return remindersApi.customerOptOut(tenantId, customerId!);
    },
  });
}

export function useSetReminderOptOut() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { customerId: string; optOut: boolean }) => remindersApi.setOptOut(v.customerId, v.optOut),
    onSuccess: (r, v) => {
      qc.setQueryData(reminderKeys.optOut(v.customerId), r);
      // La línea de tiempo 360 muestra el cambio auditado.
      qc.invalidateQueries({ queryKey: ["customers", "c360"] });
    },
  });
}
