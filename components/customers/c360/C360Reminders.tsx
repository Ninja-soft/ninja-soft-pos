"use client";

import Link from "next/link";
import type { Route } from "next";
import { BellRing } from "lucide-react";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { ReminderLogList } from "@/components/reminders/ReminderLogList";
import { reminderErrorMessage } from "@/lib/reminders/templates";
import { useFeature } from "@/modules/saas/gating";
import { useMyCapabilities } from "@/modules/permissions/hooks";
import { useCustomerReminderOptOut, useReminderLog, useSetReminderOptOut } from "@/modules/reminders/hooks";

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" });

// Recordatorios en la ficha 360 (PRD-27 · ADR-338): si el cliente recibe los
// recordatorios automáticos (baja editable por quien edita clientes, con
// customer_set_reminders_opt_out auditada) y los últimos enviados. La baja se
// respeta en cualquier plan: no depende de la feature. Sin la feature sólo se
// muestra la baja y un link a Configuración.
export function C360Reminders({ customerId, email }: { customerId: string; email: string | null }) {
  const { toast } = useToast();
  const feature = useFeature("recordatorios_auto");
  const optOut = useCustomerReminderOptOut(customerId);
  const setOptOut = useSetReminderOptOut();
  const log = useReminderLog({ customerId, page: 1, pageSize: 5 }, feature === true);
  const { data: caps } = useMyCapabilities();
  // Sin respuesta de capacidades se deja intentar: el servidor exige customers.edit.
  const canEdit = !caps || caps.capabilities.includes("customers.edit");

  const receives = optOut.data ? !optOut.data.optOut : true;

  async function toggle(v: boolean) {
    try {
      await setOptOut.mutateAsync({ customerId, optOut: !v });
      toast({
        title: v ? "El cliente vuelve a recibir recordatorios." : "Listo: el cliente no recibe más recordatorios.",
        variant: "success",
      });
    } catch (e) {
      toast({ title: reminderErrorMessage(e, "No se pudo guardar el cambio."), variant: "error" });
    }
  }

  return (
    <section className="rounded-xl border border-border bg-card p-4" aria-labelledby="c360-reminders">
      <h2 id="c360-reminders" className="flex items-center gap-2 text-sm font-semibold">
        <BellRing size={15} className="text-muted-foreground" aria-hidden /> Recordatorios automáticos
      </h2>

      <div className="mt-3 flex items-start justify-between gap-3">
        <div className="min-w-0 text-sm">
          <p className="font-medium">Recibe recordatorios por email</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {optOut.data?.optOut
              ? `Dado de baja${optOut.data.at ? ` el ${fmtDate(optOut.data.at)}` : ""}. No le sale ningún recordatorio.`
              : email
                ? "Turnos, cumpleaños y te extrañamos, según la configuración del negocio."
                : "Sin email cargado: no le llega ningún recordatorio."}
          </p>
        </div>
        <Switch
          checked={receives}
          onCheckedChange={(v) => void toggle(v)}
          disabled={!canEdit || optOut.isLoading || setOptOut.isPending}
          label="Recibe recordatorios por email"
        />
      </div>

      {feature === true ? (
        <div className="mt-4">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Últimos recordatorios</h3>
          <ReminderLogList
            rows={log.data?.rows ?? []}
            loading={log.isLoading}
            showCustomer={false}
            empty="Todavía no se le envió ningún recordatorio."
          />
        </div>
      ) : feature === false ? (
        <p className="mt-3 text-xs text-muted-foreground">
          Los recordatorios automáticos son del plan Pro.{" "}
          <Link href={"/configuracion?seccion=recordatorios" as Route} className="text-ninja-flameSoft hover:underline">
            Ver más
          </Link>
        </p>
      ) : null}
    </section>
  );
}
