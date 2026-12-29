"use client";

// =============================================================================
// Facturación automática de la plataforma (FIS-053 · ADR-245): tipos y hooks
// sobre las RPC de 20270205150000_fis053_platform_auto_invoice. Todo pasa por
// RPC security definer: el front nunca escribe tablas.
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

export type InvoiceTrigger = "on_payment" | "on_charge";

export const INVOICE_TRIGGER_LABELS: Record<InvoiceTrigger, string> = {
  on_payment: "Al imputar un pago",
  on_charge: "Al generar el cargo",
};

export interface AutoInvoiceSettings {
  auto_invoice_enabled: boolean;
  invoice_trigger: InvoiceTrigger;
  invoice_delay_days: number;
}

export interface AutoInvoiceChecklistItem {
  key: string;
  label: string;
  ok: boolean;
}

export interface AutoInvoiceConfig {
  can_configure: boolean;
  can_set_terms: boolean;
  settings: AutoInvoiceSettings;
  checklist: { ok: boolean; items: AutoInvoiceChecklistItem[] };
  counts: Partial<Record<"scheduled" | "processing" | "sent" | "cancelled" | "failed", number>>;
  tenant: {
    auto_invoice_enabled: boolean | null;
    invoice_trigger: InvoiceTrigger | null;
    invoice_delay_days: number | null;
    effective: { enabled: boolean; trigger: InvoiceTrigger; delay_days: number };
  } | null;
}

/** Demora legible: "inmediata", "1 día", "3 días". */
export function delayLabel(days: number): string {
  if (days <= 0) return "inmediata";
  return days === 1 ? "1 día" : `${days} días`;
}

/** Valida la demora tipeada (0 a 60 días enteros). */
export function parseDelayDays(v: string): number | null {
  if (!/^\d{1,2}$/.test(v.trim())) return null;
  const n = Number(v.trim());
  return n >= 0 && n <= 60 ? n : null;
}

export function useAutoInvoiceConfig(tenantId?: string | null) {
  return useQuery({
    queryKey: ["billing-auto-invoice", tenantId ?? null],
    queryFn: () => call<AutoInvoiceConfig>("internal_billing_auto_invoice_config", { p_tenant: tenantId ?? null }),
    retry: false,
  });
}

export function useAutoInvoiceMutations() {
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: ["billing-auto-invoice"] });
  return {
    setSettings: useMutation({
      mutationFn: (v: { data: Partial<AutoInvoiceSettings>; reason: string }) =>
        call<null>("internal_billing_set_auto_invoice_settings", { p_data: v.data, p_reason: v.reason }),
      onSuccess: done,
    }),
    setTerms: useMutation({
      mutationFn: (v: {
        tenantId: string;
        data: { auto_invoice_enabled?: boolean | null; invoice_trigger?: InvoiceTrigger | null; invoice_delay_days?: number | null };
        reason: string;
      }) => call<null>("internal_billing_set_auto_invoice_terms", { p_tenant: v.tenantId, p_data: v.data, p_reason: v.reason }),
      onSuccess: done,
    }),
  };
}
