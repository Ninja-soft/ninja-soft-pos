"use client";

// "Repartir propina" (PRD-25 · ADR-335): elegir profesionales y repartir en
// partes iguales (al centavo, el resto a los primeros) o con montos. Lo usan
// la hoja de cobro del POS y el detalle de la venta. Controlado: el estado es
// un TipSplitDraft; el servidor vuelve a validar que Σ partes = propina.
import { Checkbox } from "@/components/ui/Checkbox";
import { Segmented } from "@/components/ui/Segmented";
import {
  checkTipSplit,
  draftToParts,
  equalTipSplit,
  type TipSplitDraft,
  type TipSplitMode,
} from "@/lib/tips/saleTipSplit";
import { formatCurrency } from "@/lib/utils/format";
import { cn } from "@/lib/utils/cn";

export interface TipSplitProfessional {
  id: string;
  name: string;
}

interface Props {
  tip: number;
  professionals: TipSplitProfessional[];
  value: TipSplitDraft;
  onChange: (next: TipSplitDraft) => void;
  disabled?: boolean;
  className?: string;
}

export function TipSplitEditor({ tip, professionals, value, onChange, disabled, className }: Props) {
  const parts = draftToParts(tip, value);
  const check = checkTipSplit(tip, parts);
  const share = new Map(parts.map((p) => [p.professional_id, p.amount]));

  const toggle = (id: string, on: boolean) => {
    const ids = on ? [...value.ids.filter((x) => x !== id), id] : value.ids.filter((x) => x !== id);
    onChange({ ...value, ids });
  };
  const setMode = (mode: TipSplitMode) => {
    if (mode === "amounts" && value.mode === "equal") {
      // Arranca de las partes iguales para corregir a mano.
      const eq = equalTipSplit(tip, value.ids);
      onChange({
        mode,
        ids: value.ids,
        amounts: Object.fromEntries(eq.map((p) => [p.professional_id, p.amount.toFixed(2).replace(".", ",")])),
      });
      return;
    }
    onChange({ ...value, mode });
  };

  const status =
    value.ids.length === 0
      ? "Elegí entre quiénes se reparte."
      : check.ok
        ? `Suma ${formatCurrency(tip)}: cuadra con la propina.`
        : check.issue === "sum_mismatch"
          ? check.diffCents > 0
            ? `Faltan ${formatCurrency(check.diffCents / 100)} para llegar a ${formatCurrency(tip)}.`
            : `Sobran ${formatCurrency(-check.diffCents / 100)} sobre ${formatCurrency(tip)}.`
          : "Revisá los importes: mayores a cero y con hasta 2 decimales.";

  return (
    <div className={cn("space-y-2", className)}>
      <Segmented
        size="sm"
        aria-label="Cómo se reparte la propina"
        value={value.mode}
        onChange={(v) => setMode(v as TipSplitMode)}
        options={[
          { value: "equal", label: "Partes iguales" },
          { value: "amounts", label: "Montos" },
        ]}
      />
      <ul className="space-y-1">
        {professionals.map((p) => {
          const on = value.ids.includes(p.id);
          return (
            <li key={p.id} className="flex min-h-9 items-center gap-2">
              <label className="flex flex-1 cursor-pointer items-center gap-2 py-1 text-sm">
                <Checkbox
                  checked={on}
                  disabled={disabled}
                  onCheckedChange={(next) => toggle(p.id, next)}
                  aria-label={`Incluir a ${p.name}`}
                />
                <span className="truncate">{p.name}</span>
              </label>
              {on && value.mode === "equal" && (
                <span className="tabular-nums text-sm font-medium">{formatCurrency(share.get(p.id) ?? 0)}</span>
              )}
              {on && value.mode === "amounts" && (
                <input
                  inputMode="decimal"
                  disabled={disabled}
                  value={value.amounts[p.id] ?? ""}
                  onChange={(e) =>
                    onChange({ ...value, amounts: { ...value.amounts, [p.id]: e.target.value.replace(/[^\d.,]/g, "") } })
                  }
                  aria-label={`Propina de ${p.name}`}
                  placeholder="$"
                  className="h-9 w-28 rounded-lg border border-border bg-background px-3 text-right text-sm tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              )}
            </li>
          );
        })}
      </ul>
      <p
        role="status"
        aria-live="polite"
        className={cn("text-xs", value.ids.length > 0 && !check.ok ? "text-danger" : "text-muted-foreground")}
      >
        {status}
      </p>
    </div>
  );
}
