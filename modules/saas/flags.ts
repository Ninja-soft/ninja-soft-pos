"use client";

// Feature flags de rollout por negocio (ADR-003, docs/07): catálogo
// `feature_flags` + override del negocio en `tenant_feature_flags`. Distinto de
// las features de plan (useFeature / gating_summary). La UI sólo esconde: la
// base es la que exige el flag (p. ej. arca_enqueue_debit_note, FIS-012b).
import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useMyTenant } from "@/modules/tenants/hooks";

/** Override del negocio → default del catálogo → apagado. Igual que la base. */
export function resolveTenantFlag(defaultEnabled: boolean | null | undefined, override: boolean | null | undefined): boolean {
  return override ?? defaultEnabled ?? false;
}

/**
 * ¿El flag `key` está prendido para el negocio activo? undefined mientras
 * carga (quien lo usa para algo irreversible lo trata como apagado).
 */
export function useTenantFlag(key: string): boolean | undefined {
  const { data: me } = useMyTenant();
  const tenantId = me?.tenantId ?? null;
  const q = useQuery({
    queryKey: ["tenant-flag", tenantId, key],
    enabled: Boolean(tenantId),
    staleTime: 60_000,
    queryFn: async (): Promise<boolean> => {
      const supabase = createClient();
      const [flagRes, ovRes] = await Promise.all([
        supabase.from("feature_flags").select("default_enabled").eq("key", key).maybeSingle(),
        // Filtrado por el negocio activo: el staff interno ve overrides de todos.
        supabase
          .from("tenant_feature_flags")
          .select("enabled, feature_flags!inner(key)")
          .eq("tenant_id", tenantId!)
          .eq("feature_flags.key", key)
          .maybeSingle(),
      ]);
      if (flagRes.error) throw flagRes.error;
      if (ovRes.error) throw ovRes.error;
      const ov = ovRes.data as { enabled: boolean } | null;
      return resolveTenantFlag(flagRes.data?.default_enabled, ov?.enabled);
    },
  });
  return tenantId ? q.data : undefined;
}
