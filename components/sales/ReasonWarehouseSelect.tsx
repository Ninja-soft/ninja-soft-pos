"use client";

import type { ReasonWarehouseOption } from "@/lib/sales/returnReasonWarehouse";

// PRD-15 (ADR-312): selector del depósito por defecto de un motivo de
// devolución. Vacío = sin depósito (el destino de stock decide, como siempre).
export function ReasonWarehouseSelect({
  value,
  onChange,
  options,
  className,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
  options: ReasonWarehouseOption[];
  className?: string;
}) {
  return (
    <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs text-muted-foreground sm:col-span-5 sm:flex-row sm:items-center sm:gap-2">
      <span className="shrink-0">Depósito donde entra</span>
      <select
        aria-label="Depósito donde entra"
        className={className}
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
      >
        <option value="">Sin depósito (según el destino)</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
