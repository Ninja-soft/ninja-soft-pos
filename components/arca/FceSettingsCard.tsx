"use client";

// FIS-015 (ADR-307): FCE MiPyME en Configuración > Facturación electrónica.
// Sólo aparece con el flag `arca_fce` prendido para el negocio (apagado por
// defecto; mientras carga, tampoco). La base exige lo mismo (feature_disabled).
import { useEffect, useState } from "react";
import { Landmark } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { arcaErrorMessage } from "@/lib/arca/labels";
import { FCE_FLAG, FCE_TRANSFER_LABEL, fceFormErrors, onlyDigits, type FceForm, type FceTransfer } from "@/lib/arca/fce";
import { FCE_LEGEND } from "@/supabase/functions/_shared/arca/comprobante";
import { useFceMutations, useFceState } from "@/modules/arca/hooks";
import { useTenantFlag } from "@/modules/saas/flags";

export function FceSettingsCard({ canWrite }: { canWrite: boolean }) {
  const flag = useTenantFlag(FCE_FLAG);
  if (flag !== true) return null;
  return <FceSettingsForm canWrite={canWrite} />;
}

function FceSettingsForm({ canWrite }: { canWrite: boolean }) {
  const q = useFceState();
  const m = useFceMutations();
  const { toast } = useToast();
  const [f, setF] = useState<FceForm | null>(null);
  const s = q.data;

  useEffect(() => {
    if (!s?.flag || f) return;
    setF({
      enabled: Boolean(s.enabled),
      cbu: s.cbu ?? "",
      alias: s.alias ?? "",
      transfer: s.transfer === "ADC" ? "ADC" : "SCA",
      paymentDays: String(s.payment_days ?? 30),
      minAmount: "",
    });
  }, [s, f]);

  if (!s?.flag || !f) return null;
  const currentMin = s.min_amount != null && Number(s.min_amount) > 0 ? Number(s.min_amount) : null;
  const errors = fceFormErrors(f, currentMin);
  const valid = Object.keys(errors).length === 0;
  const set = <K extends keyof FceForm>(k: K, v: FceForm[K]) => setF({ ...f, [k]: v });

  const save = async () => {
    try {
      await m.save.mutateAsync({
        enabled: f.enabled,
        cbu: onlyDigits(f.cbu) || null,
        alias: f.alias.trim() || null,
        transfer: f.transfer,
        paymentDays: Number(f.paymentDays),
        minAmount: f.minAmount.trim() ? Number(f.minAmount.replace(",", ".")) : null,
      });
      setF({ ...f, minAmount: "" });
      toast({ title: "Guardado", description: f.enabled ? "FCE MiPyME activa." : "FCE MiPyME apagada.", variant: "success" });
    } catch (e) {
      toast({ title: "No se pudo guardar", description: arcaErrorMessage(e), variant: "error" });
    }
  };

  return (
    <section className="rounded-md border border-border bg-card p-4" aria-labelledby="fce-title">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 id="fce-title" className="flex items-center gap-1.5 text-sm font-semibold">
            <Landmark size={15} className="text-muted-foreground" aria-hidden /> {FCE_LEGEND}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Si tu negocio es MiPyME, la factura a un cliente marcado como obligado a recibir FCE (con CUIT), desde el monto
            mínimo de tu actividad, sale como FCE (201, 206 o 211) con tu CBU y el vencimiento del pago. Sus notas de crédito y
            débito salen como FCE. Una FCE no se puede deshacer: probala primero en homologación.
          </p>
        </div>
        <Switch
          checked={f.enabled}
          onCheckedChange={(v) => set("enabled", v)}
          disabled={!canWrite}
          label="Emitir FCE MiPyME"
        />
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Input
          label="CBU del negocio"
          inputMode="numeric"
          value={f.cbu}
          error={errors.cbu}
          disabled={!canWrite}
          onChange={(e) => set("cbu", e.target.value)}
        />
        <Input
          label="Alias (opcional)"
          value={f.alias}
          error={errors.alias}
          disabled={!canWrite}
          onChange={(e) => set("alias", e.target.value)}
        />
        <Select<FceTransfer>
          label="Transferencia"
          value={f.transfer}
          disabled={!canWrite}
          options={(["SCA", "ADC"] as const).map((v) => ({ value: v, label: FCE_TRANSFER_LABEL[v] }))}
          onChange={(v) => set("transfer", v)}
        />
        <Input
          label="Vencimiento del pago (días)"
          inputMode="numeric"
          value={f.paymentDays}
          error={errors.paymentDays}
          disabled={!canWrite}
          onChange={(e) => set("paymentDays", e.target.value)}
        />
        <Input
          label="Monto mínimo FCE de tu actividad"
          inputMode="decimal"
          placeholder={currentMin != null ? String(currentMin) : "Sin cargar"}
          hint={currentMin != null ? `Vigente hoy: $ ${currentMin.toLocaleString("es-AR")}. Cargá uno nuevo si cambió.` : "Consultalo en ARCA."}
          value={f.minAmount}
          error={errors.minAmount}
          disabled={!canWrite}
          onChange={(e) => set("minAmount", e.target.value)}
        />
      </div>
      <div className="mt-3 flex justify-end">
        <Button size="sm" disabled={!canWrite || !valid || m.save.isPending} onClick={() => void save()}>
          Guardar FCE
        </Button>
      </div>
    </section>
  );
}
