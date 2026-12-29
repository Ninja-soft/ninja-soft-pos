"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MessageCircle } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toast";
import { isValidWhatsapp, normalizeWhatsapp } from "@/lib/support/prioritySupport";

// WhatsApp del soporte prioritario (SEC-48 · ADR-247). Setting de plataforma
// (system_settings 'support_whatsapp'): lo ven los negocios con la feature
// `soporte_prioritario`. Vacío = la tarjeta del negocio dice "Próximamente".
// Staff con scope interno; support ve, no cambia (lo valida la RPC).

interface SupportWhatsapp {
  whatsapp: string;
  updated_at: string | null;
}

export function SupportWhatsappCard({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading, error } = useQuery({
    queryKey: ["internal-support-whatsapp"],
    queryFn: async () => {
      const { data, error } = await createClient().rpc("internal_support_whatsapp_get" as never);
      if (error) throw error;
      return data as unknown as SupportWhatsapp;
    },
  });
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (data) setValue(data.whatsapp);
  }, [data]);

  const valid = isValidWhatsapp(value);
  const dirty = !!data && normalizeWhatsapp(value) !== data.whatsapp;

  async function save() {
    setSaving(true);
    const { data: next, error } = await createClient().rpc(
      "internal_support_whatsapp_save" as never,
      { p_number: normalizeWhatsapp(value) } as never,
    );
    setSaving(false);
    if (error) {
      toast({ title: "No se pudo guardar", description: error.message, variant: "error" });
      return;
    }
    qc.setQueryData(["internal-support-whatsapp"], next as unknown as SupportWhatsapp);
    toast({ title: "Número de soporte guardado", variant: "success" });
  }

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex items-start gap-3">
        <MessageCircle size={18} className="mt-0.5 shrink-0 text-ninja-flameSoft" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-base font-semibold">WhatsApp de soporte prioritario</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Lo ven sólo los negocios con soporte prioritario en su plan, con el compromiso de respuesta en menos de 4 h
            hábiles. Formato internacional sin el +: código de país y número (ej. 549341…). Vacío, la tarjeta muestra
            &quot;Próximamente disponible&quot;.
          </p>
        </div>
      </div>

      <div className="mt-4">
        {isLoading ? (
          <Skeleton className="h-11 w-full" />
        ) : error || !data ? (
          <Callout tone="danger" title="No se pudo leer el número">
            {(error as Error | null)?.message ?? "Sin datos"}
          </Callout>
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <div className="min-w-0 flex-1">
              <Input
                inputMode="tel"
                autoComplete="off"
                aria-label="WhatsApp de soporte"
                placeholder="Sin número cargado"
                value={value}
                disabled={!canEdit}
                onChange={(e) => setValue(e.target.value)}
              />
              {!valid ? (
                <p className="mt-1 text-xs text-danger">Tiene que tener entre 10 y 15 dígitos (o quedar vacío).</p>
              ) : null}
            </div>
            {canEdit ? (
              <Button className="w-full sm:w-auto" disabled={!dirty || !valid} loading={saving} onClick={save}>
                Guardar
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </Card>
  );
}
