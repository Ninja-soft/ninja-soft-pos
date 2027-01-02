"use client";

import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import { useAppearance } from "@/lib/theme/AppearanceProvider";
import { isAccentHex } from "@/lib/theme/businessAccent";
import { useFeature } from "@/modules/saas/gating";

/** Clave de react-query del acento del negocio (se invalida al guardar la marca). */
export const BUSINESS_ACCENT_QUERY_KEY = ["business-accent"] as const;

// PLT-04 · ADR-324: lleva el acento del negocio (tenant_branding.accent) al
// tema del panel. Vive en AppShell (panel del negocio), no en el panel interno
// ni en las páginas públicas. Sin la feature `personalizacion_marca` (o con un
// acento que quedó de un plan anterior) se usa el tema base. La escritura del
// acento ya está gateada en la base (trg_assert_branding_feature); esto es
// sólo la lectura para pintar.
export function BusinessAccentSync() {
  const { setTenantAccent } = useAppearance();
  const enabled = useFeature("personalizacion_marca") === true;

  const { data: accent } = useQuery({
    queryKey: BUSINESS_ACCENT_QUERY_KEY,
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<string | null> => {
      const tenantId = await getCurrentTenantId();
      if (!tenantId) return null;
      const { data } = await createClient()
        .from("tenant_branding")
        .select("accent")
        .eq("tenant_id", tenantId)
        .maybeSingle();
      const v = (data as { accent?: unknown } | null)?.accent;
      return isAccentHex(v) ? v : null;
    },
  });

  useEffect(() => {
    setTenantAccent(enabled && accent ? accent : null);
  }, [enabled, accent, setTenantAccent]);

  // Al salir del panel (p. ej. al interno) vuelve el tema base.
  useEffect(() => () => setTenantAccent(null), [setTenantAccent]);

  return null;
}
