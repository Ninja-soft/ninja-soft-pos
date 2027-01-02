"use client";

import { BadgeCheck, Lock, Package, RefreshCw } from "lucide-react";
import type { CustomerMembership, CustomerPackCredit, ServicePack } from "@/modules/packs/api";
import {
  RENEW_REASON_TEXT,
  creditSessionsText,
  currentCreditOf,
  membershipChipLabel,
  renewState,
} from "@/modules/packs/membership";
import { cn } from "@/lib/utils/cn";

// PRD-30 (ADR-340): membresías vigentes del cliente elegido en el POS.
// - "Membresía activa hasta DD/MM" (último día pagado, zona de la sucursal).
// - "Usar sesión": cubre con el crédito del período la primera línea que lo
//   admite (mismo flujo que el "Usar sesión" de la línea, extra pack_session).
// - "Renovar": agrega el pack al carrito; al cobrar, el trigger de PRD-29 suma
//   un período desde el fin de lo pagado.
// Sin la feature membresias "Renovar" se ve con candado y abre el upsell; usar
// lo ya pagado sigue permitido (ADR-339 §9). El servidor es la barrera.
export function MembershipChip({
  memberships,
  credits,
  packs,
  remaining,
  locked,
  onRenew,
  onLocked,
  onUseSession,
}: {
  memberships: CustomerMembership[];
  /** Créditos disponibles del cliente (customer_pack_credits, sólo disponibles). */
  credits: CustomerPackCredit[] | null | undefined;
  /** Packs activos del negocio (para renovar). */
  packs: ServicePack[] | null | undefined;
  /** Sesiones que le quedan a cada crédito descontando las del carrito. */
  remaining: ReadonlyMap<string, number>;
  locked: boolean;
  onRenew: (p: { packId: string; name: string; price: number }) => void;
  onLocked: () => void;
  onUseSession: (creditId: string) => void;
}) {
  if (memberships.length === 0) return null;
  return (
    <div className="space-y-1.5" data-testid="pos-membership-chip">
      {memberships.map((m) => {
        const credit = currentCreditOf(m.id, credits);
        const left = credit ? (remaining.get(credit.id) ?? credit.sessions_left) : 0;
        const canUse = m.status === "active" && credit != null && (credit.unlimited || left > 0);
        const renew = renewState(m, packs);
        const paused = m.status === "paused";
        return (
          <div key={m.id} className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                "flex h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-3 text-[13px]",
                paused ? "bg-warning/10" : "bg-success/10",
              )}
            >
              <BadgeCheck size={15} className={cn("shrink-0", paused ? "text-warning" : "text-success")} aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{membershipChipLabel(m)}</span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  {m.pack_name}
                  {credit && m.status === "active" ? ` · ${creditSessionsText(credit, left)}` : ""}
                  {!credit && m.status === "active" ? " · sin sesiones este período" : ""}
                </span>
              </span>
            </span>
            {canUse && (
              <button
                type="button"
                onClick={() => onUseSession(credit!.id)}
                className="flex h-11 shrink-0 items-center gap-1.5 rounded-lg bg-success/15 px-3 text-xs font-semibold text-success transition-colors hover:bg-success/20"
              >
                <Package size={15} aria-hidden /> Usar sesión
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (locked) return onLocked();
                if (renew.ok) onRenew({ packId: renew.pack.id, name: renew.pack.name, price: Number(renew.pack.price) });
              }}
              disabled={!locked && !renew.ok}
              aria-disabled={locked || undefined}
              title={
                locked
                  ? "Membresías: función no incluida en tu plan"
                  : renew.ok
                    ? undefined
                    : RENEW_REASON_TEXT[renew.reason]
              }
              className={cn(
                "flex h-11 shrink-0 items-center gap-1.5 rounded-lg bg-fg-4 px-3 text-xs font-semibold text-foreground transition-colors hover:bg-fg-6 disabled:cursor-not-allowed disabled:opacity-50",
                locked && "opacity-60",
              )}
            >
              {locked ? <Lock size={15} aria-hidden /> : <RefreshCw size={15} aria-hidden />} Renovar
            </button>
          </div>
        );
      })}
    </div>
  );
}
