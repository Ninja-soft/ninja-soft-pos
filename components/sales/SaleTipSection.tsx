"use client";

// Propina de la venta en el detalle (PRD-25 · ADR-335): a quién va (el
// reparto guardado o el profesional de la venta) y, para el dueño o el
// encargado con el switch prendido, "Repartir propina". No toca la caja: el
// dinero ya entró al cobrar; esto es la atribución que usa el reporte de
// productividad. El servidor valida rol, día, switch y Σ = propina.
import { useState } from "react";
import { Gift, Split } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { TipSplitEditor } from "@/components/sales/TipSplitEditor";
import { useProfessionals } from "@/modules/agenda/hooks";
import { usePosSettings } from "@/modules/pos/hooks";
import { useSaleTipSplit, useSetSaleTipSplit } from "@/modules/sales/tipSplit";
import {
  checkTipSplit,
  draftFromParts,
  draftToParts,
  emptyTipSplitDraft,
  tipSplitErrorCopy,
  type TipSplitDraft,
} from "@/lib/tips/saleTipSplit";
import { formatCurrency } from "@/lib/utils/format";

interface Props {
  saleId: string;
  tip: number;
  status: string;
  /** Profesional de la venta (turno o venta directa); puede faltar. */
  professionalId: string | null;
  canManage: boolean;
  enabled: boolean;
}

export function SaleTipSection({ saleId, tip, status, professionalId, canManage, enabled }: Props) {
  const { toast } = useToast();
  const splitQ = useSaleTipSplit(saleId, enabled && tip > 0);
  const profsQ = useProfessionals(false);
  const { data: settings } = usePosSettings();
  const save = useSetSaleTipSplit();
  const [draft, setDraft] = useState<TipSplitDraft | null>(null);

  if (tip <= 0) return null;
  const profs = profsQ.data ?? [];
  const nameOf = (id: string | null) => (id ? (profs.find((p) => p.id === id)?.name ?? "Profesional") : null);
  const splits = splitQ.data ?? [];
  const canSplit = canManage && status === "completed" && Boolean(settings?.tipSplitEnabled);
  const active = profs.filter((p) => p.is_active).map((p) => ({ id: p.id, name: p.name }));

  const submit = async (parts = draft ? draftToParts(tip, draft) : []) => {
    try {
      const r = await save.mutateAsync({ saleId, splits: parts });
      toast({
        title: r.changed ? (parts.length ? "Propina repartida" : "Reparto quitado") : "El reparto ya estaba así",
        variant: "success",
      });
      setDraft(null);
    } catch (e) {
      toast({ title: "No se guardó el reparto", description: tipSplitErrorCopy((e as Error).message), variant: "error" });
    }
  };

  const valid = draft ? checkTipSplit(tip, draftToParts(tip, draft)).ok : false;

  return (
    <section aria-labelledby="sd-tip">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 id="sd-tip" className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
          <Gift size={12} aria-hidden /> Propina {formatCurrency(tip)}
        </h3>
        {canSplit && !draft && (
          <button
            type="button"
            onClick={() => setDraft(splits.length ? draftFromParts(splits) : emptyTipSplitDraft())}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground"
          >
            <Split size={15} aria-hidden /> Repartir propina
          </button>
        )}
      </div>
      {draft ? (
        <div className="space-y-3 rounded-lg border border-border p-3">
          <TipSplitEditor tip={tip} professionals={active} value={draft} onChange={setDraft} disabled={save.isPending} />
          <div className="flex flex-wrap justify-end gap-2">
            {splits.length > 0 && (
              <Button variant="secondary" onClick={() => submit([])} disabled={save.isPending}>
                Quitar reparto
              </Button>
            )}
            <Button variant="secondary" onClick={() => setDraft(null)} disabled={save.isPending}>
              Cancelar
            </Button>
            <Button onClick={() => submit()} disabled={!valid || save.isPending}>
              Guardar reparto
            </Button>
          </div>
        </div>
      ) : splits.length > 0 ? (
        <dl className="space-y-1.5 text-sm">
          {splits.map((s) => (
            <div key={s.professional_id} className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{nameOf(s.professional_id)}</dt>
              <dd className="tabular-nums">{formatCurrency(s.amount)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">
          {professionalId ? `Va entera a ${nameOf(professionalId)}.` : "Sin profesional asignado."}
        </p>
      )}
    </section>
  );
}
