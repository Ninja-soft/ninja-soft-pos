"use client";

// PAY-18 · Medio de respaldo de una conexión. Si el proveedor no responde
// (`provider_down`), la hoja de cobro pone primero este medio. Es una
// sugerencia: el cajero lo elige y nunca se cobra solo (evita el doble cobro).
// Sólo se listan medios habilitados, conectados y con el plan confirmado
// (fallbackOptions); el trigger de `payments` sigue gateando el cobro real.

import { useState } from "react";
import { LifeBuoy } from "lucide-react";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { tenderFullLabel, type TenderDef } from "@/lib/pos/tenders";

const NONE = "__none__";

export function FallbackMethodPicker({
  brandName,
  value,
  options,
  onChange,
}: {
  brandName: string;
  /** config.fallback guardado (id del tender). */
  value: string | null;
  options: Pick<TenderDef, "id" | "group" | "label" | "brandLabel">[];
  onChange: (id: string | null) => Promise<void>;
}) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  // Un respaldo guardado que ya no se puede usar (apagado o sin plan) se
  // muestra como "Sin respaldo": la hoja tampoco lo ofrece.
  const current = value && options.some((o) => o.id === value) ? value : NONE;
  const stale = Boolean(value) && current === NONE;

  const pick = async (v: string) => {
    const next = v === NONE ? null : v;
    if (next === (value ?? null)) return;
    setSaving(true);
    try {
      await onChange(next);
      toast({ title: next ? "Medio de respaldo guardado" : "Sin medio de respaldo", variant: "success" });
    } catch {
      toast({ title: "No se pudo guardar el respaldo", variant: "error" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2 rounded-xl bg-fg-4 px-3.5 py-3">
      <div className="flex items-start gap-2">
        <LifeBuoy size={15} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0">
          <p className="text-sm font-medium">Medio de respaldo</p>
          <p className="text-[13px] text-muted-foreground">
            Si {brandName} no responde al cobrar, el POS te sugiere primero este medio. El cajero lo elige: nunca se
            cobra solo.
          </p>
        </div>
      </div>
      <Select<string>
        aria-label="Medio de respaldo"
        value={current}
        disabled={saving}
        onChange={(v) => void pick(v)}
        options={[
          { value: NONE, label: "Sin respaldo" },
          ...options.map((o) => ({ value: o.id, label: tenderFullLabel(o) })),
        ]}
      />
      {stale && (
        <p className="text-[12px] text-warning" role="status">
          El respaldo que tenías ya no está habilitado o tu plan no lo incluye. Elegí otro.
        </p>
      )}
    </div>
  );
}
