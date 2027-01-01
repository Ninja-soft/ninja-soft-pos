"use client";

// FIS-015 (ADR-307): marca "obligado a recibir FCE MiPyME" en la ficha del
// cliente. Sólo con el flag `arca_fce` prendido (la base lo exige y rechaza
// el cambio por REST: va por customer_set_fce_obligado, auditada).
import { useState } from "react";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { arcaErrorMessage } from "@/lib/arca/labels";
import { FCE_FLAG } from "@/lib/arca/fce";
import { useFceMutations } from "@/modules/arca/hooks";
import { useTenantFlag } from "@/modules/saas/flags";

export function FceObligadoToggle({ customerId, initial }: { customerId: string; initial: boolean }) {
  const flag = useTenantFlag(FCE_FLAG);
  const m = useFceMutations();
  const { toast } = useToast();
  const [on, setOn] = useState(initial);
  if (flag !== true) return null;

  const change = async (v: boolean) => {
    try {
      await m.setCustomer.mutateAsync({ customerId, obligado: v });
      setOn(v);
    } catch (e) {
      toast({ title: "No se pudo guardar", description: arcaErrorMessage(e), variant: "error" });
    }
  };

  return (
    <div className="flex items-center justify-between gap-3 rounded-md bg-fg-4 px-3 py-2">
      <div>
        <p className="text-sm font-medium">Obligado a recibir FCE MiPyME</p>
        <p className="text-xs text-muted-foreground">Empresa del Registro de FCE de ARCA. Necesita CUIT.</p>
      </div>
      <Switch checked={on} onCheckedChange={(v) => void change(v)} disabled={m.setCustomer.isPending} label="Obligado a recibir FCE" />
    </div>
  );
}
