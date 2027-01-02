"use client";

import { BadgeCheck, Lock, Package } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { formatCurrency } from "@/lib/utils/format";
import { useServicePacks } from "@/modules/packs/hooks";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { useFeatureGate } from "@/components/saas/GatedAction";
import { describePack, isMembershipPack } from "@/modules/packs/membership";
import { cn } from "@/lib/utils/cn";

// Vender un pack desde el POS (H41): lista los packs activos del tenant; al
// elegir uno se agrega como ítem de venta por su precio (onPick). El cliente es
// obligatorio (lo valida la página antes de abrir): al cobrar se le acreditan
// las sesiones. Mismo lugar/patrón que "Canjear vale".
//
// PRD-30: las membresías (packs con período) se ven con su período; sin la
// feature membresias se ven con candado y abren el upsell (el trigger de la
// venta las rechaza igual). Si el cliente ya tiene esa membresía vigente, la
// venta la renueva (un período más desde el fin de lo pagado).
export function SellPackModal({
  open,
  onOpenChange,
  onPick,
  openMembershipPackIds,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onPick: (p: { packId: string; name: string; price: number }) => void;
  /** Packs con una membresía vigente del cliente (vender = renovar). */
  openMembershipPackIds?: ReadonlySet<string>;
}) {
  const { data: packs, isLoading } = useServicePacks(true);
  const membershipGate = useFeatureGate("membresias", "Membresías");

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Vender paquete"
      description="Elegí un pack: se cobra ahora y se le acreditan las sesiones al cliente."
      className="max-w-sm"
    >
      <div className="space-y-2">
        {isLoading ? (
          <SpinnerBlock className="py-6" label="Cargando pack" />
        ) : (packs ?? []).length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
            No hay paquetes activos. Creálos en Configuración → Paquetes.
          </p>
        ) : (
          packs!.map((p) => {
            const membership = isMembershipPack(p);
            const locked = membership && membershipGate.locked;
            const renews = membership && Boolean(openMembershipPackIds?.has(p.id));
            const blocked = renews && p.renewable === false;
            return (
            <button
              key={p.id}
              type="button"
              disabled={blocked}
              aria-disabled={locked || undefined}
              title={
                locked
                  ? "Membresías: función no incluida en tu plan"
                  : blocked
                    ? "No se renueva mientras está vigente"
                    : undefined
              }
              onClick={() => {
                const pick = () => {
                  onPick({ packId: p.id, name: p.name, price: Number(p.price) });
                  onOpenChange(false);
                };
                if (membership) membershipGate.run(pick);
                else pick();
              }}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5 text-left transition hover:border-ninja-flameSoft/40 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50",
                locked && "opacity-60",
              )}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                {locked ? (
                  <Lock size={16} className="shrink-0 text-muted-foreground" aria-hidden />
                ) : membership ? (
                  <BadgeCheck size={16} className="shrink-0 text-ninja-flameSoft" aria-hidden />
                ) : (
                  <Package size={16} className="shrink-0 text-ninja-flameSoft" />
                )}
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-foreground">
                    {p.name}
                    {renews && !blocked && (
                      <span className="ml-1.5 rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-success">
                        renueva
                      </span>
                    )}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {blocked ? "Vigente · no renovable" : describePack(p)}
                  </span>
                </span>
              </span>
              <span className="shrink-0 font-price text-sm font-bold tabular-nums">
                {formatCurrency(Number(p.price))}
              </span>
            </button>
            );
          })
        )}
      </div>
      {membershipGate.modal}
    </Modal>
  );
}
