"use client";

import { useState } from "react";
import { BadgeCheck, Lock, Pause, Play, X } from "lucide-react";
import { useToast } from "@/components/ui/Toast";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useFeatureGate } from "@/components/saas/GatedAction";
import { useRolePermissions } from "@/lib/permissions/useRole";
import { useCustomerMemberships, useMembershipSetStatus } from "@/modules/packs/hooks";
import type { CustomerMembership, MembershipAction } from "@/modules/packs/api";
import {
  MEMBERSHIP_STATUS_LABEL,
  PERIOD_LABEL,
  isOpenMembership,
  membershipErrorMessage,
  membershipUntilDDMM,
} from "@/modules/packs/membership";
import { cn } from "@/lib/utils/cn";

const ACTION_DONE: Record<MembershipAction, string> = {
  pause: "Membresía pausada",
  resume: "Membresía reanudada",
  cancel: "Membresía cancelada",
};

// PRD-30 (ADR-340): membresías del cliente en su ficha. Pausar / reanudar /
// cancelar por membership_set_status (customers.edit + feature membresias,
// auditada): sin la feature los botones se ven con candado y abren el upsell;
// sin permiso, deshabilitados. Renovar = venderla de nuevo en el POS.
export function CustomerMembershipsSection({ customerId }: { customerId: string | null }) {
  const { toast } = useToast();
  const perms = useRolePermissions();
  const denied = perms.denied("customers:update");
  const gate = useFeatureGate("membresias", "Membresías");
  const { data } = useCustomerMemberships(customerId);
  const setStatus = useMembershipSetStatus();
  const [cancelTarget, setCancelTarget] = useState<CustomerMembership | null>(null);

  const list = [...(data ?? [])].sort((a, b) => Number(isOpenMembership(b)) - Number(isOpenMembership(a)));
  if (list.length === 0) return null;

  async function act(m: CustomerMembership, action: MembershipAction) {
    try {
      const res = await setStatus.mutateAsync({ id: m.id, action });
      toast({
        title: ACTION_DONE[action],
        description:
          action === "resume" && res.shifted_days
            ? `El vencimiento se corrió ${res.shifted_days} ${res.shifted_days === 1 ? "día" : "días"}.`
            : undefined,
        variant: "success",
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String((e as { message?: string } | null)?.message ?? "");
      toast({
        title: "No se pudo cambiar la membresía",
        description: membershipErrorMessage(msg) ?? (msg.includes("forbidden") ? "No tenés permiso" : undefined),
        variant: "error",
      });
    }
  }

  function run(m: CustomerMembership, action: MembershipAction) {
    gate.run(() => {
      if (action === "cancel") setCancelTarget(m);
      else void act(m, action);
    });
  }

  const btn =
    "inline-flex h-9 items-center gap-1 rounded-md px-2.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 [@media(pointer:coarse)]:h-11";

  return (
    <div data-testid="customer-memberships">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        <BadgeCheck size={13} className="text-ninja-flameSoft" />
        Membresías ({list.length})
      </div>
      <div className="max-h-52 space-y-1 overflow-y-auto">
        {list.map((m) => {
          const open = isOpenMembership(m);
          return (
            <div
              key={m.id}
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm",
                m.status === "active" ? "bg-success/10" : m.status === "paused" ? "bg-warning/10" : "bg-muted/50 opacity-70",
              )}
            >
              <span className="min-w-0">
                <span className="block truncate font-medium text-foreground">{m.pack_name}</span>
                <span className="block text-xs text-muted-foreground">
                  {MEMBERSHIP_STATUS_LABEL[m.status]} · {PERIOD_LABEL[m.period]}
                  {m.status === "active" || m.status === "paused"
                    ? ` · pagada hasta ${membershipUntilDDMM(m.current_period_end, m.timezone)}`
                    : ""}
                  {` · ${m.periods_count} ${m.periods_count === 1 ? "período" : "períodos"}`}
                </span>
              </span>
              {open && (
                <span className="flex shrink-0 items-center gap-1">
                  {m.status === "active" ? (
                    <button
                      type="button"
                      disabled={Boolean(denied) || setStatus.isPending}
                      title={denied ?? (gate.locked ? "Membresías: función no incluida en tu plan" : undefined)}
                      onClick={() => run(m, "pause")}
                      className={cn(btn, "bg-fg-6 text-foreground hover:bg-fg-10", gate.locked && "opacity-60")}
                    >
                      {gate.locked ? <Lock size={13} aria-hidden /> : <Pause size={13} aria-hidden />} Pausar
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={Boolean(denied) || setStatus.isPending}
                      title={denied ?? (gate.locked ? "Membresías: función no incluida en tu plan" : undefined)}
                      onClick={() => run(m, "resume")}
                      className={cn(btn, "bg-success/15 text-success hover:bg-success/20", gate.locked && "opacity-60")}
                    >
                      {gate.locked ? <Lock size={13} aria-hidden /> : <Play size={13} aria-hidden />} Reanudar
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={Boolean(denied) || setStatus.isPending}
                    title={denied ?? undefined}
                    onClick={() => run(m, "cancel")}
                    className={cn(btn, "text-muted-foreground hover:bg-fg-6 hover:text-danger", gate.locked && "opacity-60")}
                    aria-label={`Cancelar ${m.pack_name}`}
                  >
                    <X size={13} aria-hidden /> Cancelar
                  </button>
                </span>
              )}
            </div>
          );
        })}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">Se renueva vendiéndola de nuevo en el POS.</p>
      <ConfirmDialog
        open={cancelTarget !== null}
        onOpenChange={(o) => !o && setCancelTarget(null)}
        title="Cancelar membresía"
        description={
          cancelTarget
            ? `"${cancelTarget.pack_name}" deja de usarse desde ahora. No se devuelve la plata: para eso hacé una devolución.`
            : ""
        }
        confirmLabel="Cancelar membresía"
        danger
        loading={setStatus.isPending}
        onConfirm={async () => {
          if (cancelTarget) await act(cancelTarget, "cancel");
          setCancelTarget(null);
        }}
      />
      {gate.modal}
    </div>
  );
}
