"use client";

import { useState } from "react";
import { BadgeCheck, MessageCircle } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { useMembershipsDue } from "@/modules/packs/hooks";
import { PERIOD_LABEL, dueLabel, membershipUntilDDMM } from "@/modules/packs/membership";
import { cn } from "@/lib/utils/cn";

const WINDOWS = [7, 15, 30] as const;

function waLink(phone: string, message: string): string {
  return `https://wa.me/${phone.replace(/\D/g, "")}?text=${encodeURIComponent(message)}`;
}

// PRD-30 (ADR-340): membresías activas que vencen pronto (Clientes →
// Membresías), para avisar y renovar. Solo lectura (RLS customers.view); se
// renueva vendiéndola en el POS.
export function MembershipsDueModal({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(7);
  const { data, isLoading } = useMembershipsDue(days, open);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Membresías por vencer"
      description="Activas que terminan pronto: avisale al cliente y renovala desde el POS."
      className="max-w-lg"
    >
      <div className="space-y-4">
        <div role="radiogroup" aria-label="Vencen en" className="flex items-center gap-1.5">
          {WINDOWS.map((d) => (
            <button
              key={d}
              type="button"
              role="radio"
              aria-checked={days === d}
              onClick={() => setDays(d)}
              className={cn(
                "h-9 rounded-md px-3 text-xs font-semibold transition-colors [@media(pointer:coarse)]:h-11",
                days === d ? "bg-ninja-flameSoft/15 text-foreground" : "bg-fg-4 text-muted-foreground hover:bg-fg-6",
              )}
            >
              {d} días
            </button>
          ))}
          <span className="ml-auto text-sm text-muted-foreground">{data ? `${data.length} membresía(s)` : ""}</span>
        </div>

        <div className="max-h-80 space-y-1 overflow-y-auto">
          {isLoading && <SpinnerBlock className="py-6" label="Cargando membresías" />}
          {!isLoading && data && data.length === 0 && (
            <p className="py-6 text-center text-sm text-muted-foreground">
              Ninguna membresía vence en los próximos {days} días.
            </p>
          )}
          {(data ?? []).map((m) => {
            const until = membershipUntilDDMM(m.current_period_end, m.timezone);
            const name = m.customer?.name ?? "Cliente";
            return (
              <div
                key={m.id}
                className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm"
              >
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5 truncate font-medium text-foreground">
                    <BadgeCheck size={14} className="shrink-0 text-ninja-flameSoft" aria-hidden />
                    {name}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {m.pack_name} · {PERIOD_LABEL[m.period]} · hasta {until}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="rounded-md bg-warning/15 px-2 py-0.5 text-xs font-semibold text-warning">
                    {dueLabel(m.current_period_end)}
                  </span>
                  {m.customer?.phone && (
                    <a
                      href={waLink(
                        m.customer.phone,
                        `Hola ${name}, tu membresía "${m.pack_name}" vence el ${until}. ¿La renovamos?`,
                      )}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="grid h-9 w-9 place-items-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-success"
                      aria-label={`Avisar a ${name} por WhatsApp`}
                    >
                      <MessageCircle size={16} />
                    </a>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
