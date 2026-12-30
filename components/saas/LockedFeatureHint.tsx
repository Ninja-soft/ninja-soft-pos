"use client";

import { useId, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { cn } from "@/lib/utils/cn";

// Texto literal del bloqueo por plan (PRD-56). Exportado para que los tests y
// otras pantallas usen exactamente el mismo copy.
export function lockedFeatureText(planName: string): string {
  return `Desactivado, debés hacer upgrade al plan ${planName}`;
}

type LockedFeatureHintProps = {
  /** Si es false, renderiza los hijos tal cual (sin atenuar ni tooltip). */
  locked: boolean;
  /** Nombre del primer plan que incluye la función. */
  planName: string;
  /** Abre el UpgradeModal. Se dispara con un click en cualquier parte del bloque. */
  onUpgrade: () => void;
  /** Lado preferido del tooltip. */
  side?: "top" | "right" | "bottom" | "left";
  className?: string;
  children: React.ReactNode;
};

// LockedFeatureHint — bloque de una función que el plan actual no incluye.
//
// Se ve deshabilitado (aria-disabled, atenuado), muestra un tooltip con
// "Desactivado, debés hacer upgrade al plan X" al pasar el mouse o enfocarlo,
// y un click (o Enter/Espacio) en cualquier parte abre el upgrade. Es sólo UI:
// el gating real vive en el servidor (tenant_has_feature_for + triggers).
//
// Tooltip con el Popover de Radix (ya es dependencia; mismo patrón que
// InfoHint): abre al hover/foco y no roba el foco ni los clicks.
export function LockedFeatureHint({
  locked,
  planName,
  onUpgrade,
  side = "top",
  className,
  children,
}: LockedFeatureHintProps) {
  const [open, setOpen] = useState(false);
  const tooltipId = useId();
  if (!locked) return <>{children}</>;
  const text = lockedFeatureText(planName);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Anchor asChild>
        <div
          role="group"
          aria-disabled="true"
          aria-label={text}
          tabIndex={0}
          data-locked-feature=""
          onMouseEnter={() => setOpen(true)}
          onMouseLeave={() => setOpen(false)}
          onFocus={() => setOpen(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null))
              setOpen(false);
          }}
          onClick={() => {
            setOpen(false);
            onUpgrade();
          }}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setOpen(false);
              onUpgrade();
            }
          }}
          className={cn(
            "cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
        >
          <div className="opacity-60 transition-opacity">{children}</div>
        </div>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          id={tooltipId}
          role="tooltip"
          side={side}
          align="center"
          sideOffset={6}
          avoidCollisions
          collisionPadding={12}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          className="pointer-events-none z-[60] max-w-xs rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs font-medium text-popover-foreground data-[state=open]:animate-fade-in"
        >
          {text}
          <Popover.Arrow className="fill-border" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
