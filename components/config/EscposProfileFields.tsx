"use client";

import { Switch } from "@/components/ui/Switch";
import {
  ALL_CUTS,
  ALL_OUTPUTS,
  CUT_LABELS,
  DENSITY_MAX,
  DENSITY_MIN,
  OUTPUT_LABELS,
  type PrintCut,
  type PrintOutput,
  type PrintProfile,
} from "@/lib/print/profiles";

// Controles de salida de un perfil de impresión (HW-02): salida web/ESC/POS y,
// sólo si la salida es ESC/POS, densidad, corte y apertura del cajón. Lo usan
// el editor del negocio (PrintSettingsCard) y el de sucursal/caja
// (ScopedPrintProfiles), así los dos niveles guardan los mismos campos.

const selectCls = "h-10 rounded-lg border border-border bg-card px-2 text-sm";
const DENSITIES = Array.from({ length: DENSITY_MAX - DENSITY_MIN + 1 }, (_, i) => DENSITY_MIN + i);

export function EscposProfileFields({
  profile,
  label,
  onPatch,
}: {
  profile: PrintProfile;
  /** Nombre del documento, para las etiquetas accesibles. */
  label: string;
  onPatch: (p: Partial<PrintProfile>) => void;
}) {
  const escpos = profile.output === "escpos";
  return (
    <div className="grid gap-2 sm:grid-cols-4">
      <select
        aria-label={`Salida de ${label}`}
        className={selectCls}
        value={profile.output}
        onChange={(e) => onPatch({ output: e.target.value as PrintOutput })}
      >
        {ALL_OUTPUTS.map((o) => (
          <option key={o} value={o}>
            {OUTPUT_LABELS[o]}
          </option>
        ))}
      </select>
      {escpos ? (
        <>
          <select
            aria-label={`Densidad de ${label}`}
            className={selectCls}
            value={profile.density == null ? "" : String(profile.density)}
            onChange={(e) => onPatch({ density: e.target.value === "" ? null : Number(e.target.value) })}
          >
            <option value="">Densidad de la impresora</option>
            {DENSITIES.map((d) => (
              <option key={d} value={d}>
                Densidad {d}
                {d === DENSITY_MIN ? " (clara)" : d === DENSITY_MAX ? " (oscura)" : ""}
              </option>
            ))}
          </select>
          <select
            aria-label={`Corte de ${label}`}
            className={selectCls}
            value={profile.cut}
            onChange={(e) => onPatch({ cut: e.target.value as PrintCut })}
          >
            {ALL_CUTS.map((c) => (
              <option key={c} value={c}>
                Corte: {CUT_LABELS[c]}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1.5 text-xs">
            <Switch
              checked={profile.openDrawer}
              onCheckedChange={(v) => onPatch({ openDrawer: v })}
              label={`Abrir el cajón al imprimir ${label}`}
            />
            Abrir cajón
          </label>
        </>
      ) : (
        <p className="self-center text-xs text-muted-foreground sm:col-span-3">
          Sale por el diálogo del navegador: sin corte ni cajón por software.
        </p>
      )}
    </div>
  );
}
