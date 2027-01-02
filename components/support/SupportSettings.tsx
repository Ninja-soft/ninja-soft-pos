"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Clock, LifeBuoy, Mail, MessageCircle, Sparkles } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { Skeleton } from "@/components/ui/Skeleton";
import { SettingsCard } from "@/components/settings/Settings";
import { UpgradeModal } from "@/components/saas/UpgradeModal";
import { CONTACT_EMAIL } from "@/lib/support/contact";
import {
  prioritySupportHref,
  standardSupportHref,
  type PrioritySupportInfo,
} from "@/lib/support/prioritySupport";

// Configuración › Soporte (SEC-48 · ADR-249). Con la feature
// `soporte_prioritario`: tarjeta de WhatsApp con respuesta en menos de 4 h
// hábiles. El número lo devuelve tenant_priority_support() sólo a los
// negocios con la feature (gating en la base); si el staff todavía no lo
// cargó, la tarjeta dice "Próximamente disponible". Sin la feature: el canal
// estándar (email) y el CTA de upgrade.

async function fetchSupport(): Promise<PrioritySupportInfo> {
  const { data, error } = await createClient().rpc("tenant_priority_support" as never);
  if (error) throw new Error(error.message);
  return data as unknown as PrioritySupportInfo;
}

const linkBtn =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-5 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

export function SupportSettings() {
  const [upgrade, setUpgrade] = useState(false);
  const q = useQuery({ queryKey: ["tenant-priority-support"], queryFn: fetchSupport, staleTime: 5 * 60_000 });

  if (q.isLoading) return <Skeleton className="h-40 w-full" />;
  if (q.error || !q.data) {
    return (
      <Callout tone="danger" title="No pudimos cargar los canales de soporte">
        Escribinos a <a className="font-medium text-foreground underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
      </Callout>
    );
  }

  const info = q.data;
  const waHref = info.enabled ? prioritySupportHref(info) : null;

  return (
    <div className="space-y-4">
      {info.enabled ? (
        <SettingsCard
          title={
            <span className="flex flex-wrap items-center gap-2">
              Soporte prioritario <Badge tone="success">Incluido en tu plan</Badge>
            </span>
          }
          icon={MessageCircle}
          padded
        >
          <p className="flex items-start gap-2 text-sm text-muted-foreground">
            <Clock size={16} className="mt-0.5 shrink-0 text-ninja-flameSoft" aria-hidden />
            <span>
              Te respondemos por WhatsApp en <b className="text-foreground">menos de {info.response_hours} h hábiles</b>{" "}
              (en días y horarios hábiles).
            </span>
          </p>
          <div className="mt-4">
            {waHref ? (
              <a
                href={waHref}
                target="_blank"
                rel="noopener noreferrer"
                className={`${linkBtn} w-full bg-[var(--pos-solid)] text-[color:var(--pos-on)] hover:bg-[var(--pos-solid-hover)] sm:w-auto`}
              >
                <MessageCircle size={16} aria-hidden />
                Escribir por WhatsApp
              </a>
            ) : (
              <Callout tone="neutral" icon={Sparkles} title="Próximamente disponible">
                Estamos habilitando el número de WhatsApp de soporte. Mientras tanto escribinos a{" "}
                <a className="font-medium text-foreground underline" href={standardSupportHref(info.tenant_name, info.tenant_short)}>
                  {CONTACT_EMAIL}
                </a>{" "}
                y te damos prioridad igual.
              </Callout>
            )}
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            Al escribir, el mensaje ya lleva el nombre de tu negocio y su ID ({info.tenant_short}) para ubicarte rápido.
          </p>
        </SettingsCard>
      ) : (
        <Callout
          tone="brand"
          icon={Sparkles}
          title="Soporte prioritario por WhatsApp"
          actions={
            <Button size="sm" onClick={() => setUpgrade(true)}>
              Ver planes
            </Button>
          }
        >
          Con el plan Business o superior te respondemos por WhatsApp en menos de 4 h hábiles.
        </Callout>
      )}

      <SettingsCard title="Soporte por email" icon={Mail} padded>
        <p className="text-sm text-muted-foreground">
          Para consultas en cualquier plan. Contanos qué pasó y, si podés, sumá una captura de pantalla.
        </p>
        <div className="mt-4">
          <a
            href={standardSupportHref(info.tenant_name, info.tenant_short)}
            className={`${linkBtn} w-full border border-border bg-secondary text-secondary-foreground hover:bg-secondary/70 sm:w-auto`}
          >
            <LifeBuoy size={16} aria-hidden />
            Escribir a {CONTACT_EMAIL}
          </a>
        </div>
      </SettingsCard>

      <UpgradeModal open={upgrade} onOpenChange={setUpgrade} featureKey="soporte_prioritario" featureLabel="Soporte prioritario" />
    </div>
  );
}
