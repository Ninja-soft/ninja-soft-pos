"use client";

// =============================================================================
// Checklist del emisor con semáforo (FIS-050 · ADR-251, spec docs/40 §16.1):
// lo que falta para que NinjaSoft emita en homologación y en producción.
// Sólo lectura (internal_platform_issuer_checklist). La CUIT, la condición y el
// certificado se cargan en ARCA de plataforma (/internal/arca).
// =============================================================================

import Link from "next/link";
import type { Route } from "next";
import { CircleAlert, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Callout } from "@/components/ui/Callout";
import { SectionHeader } from "@/components/ui/PageHeader";
import { Skeleton } from "@/components/ui/Skeleton";
import { billingErrorMessage, formatDay } from "@/lib/billing/ledger";
import {
  SEMAFORO_LABEL,
  SEMAFORO_TONE,
  checklistItemLight,
  checklistLight,
  type Semaforo,
} from "@/lib/billing/platformDocumentsUi";
import { useIssuerChecklist } from "@/modules/billing/platformDocuments";
import { cn } from "@/lib/utils/cn";

const DOT: Record<Semaforo, string> = { verde: "bg-success", amarillo: "bg-warning", rojo: "bg-danger" };
const ENV_LABEL: Record<string, string> = { homologacion: "Homologación", produccion: "Producción" };

export function IssuerChecklistCard() {
  const { data, isLoading, error } = useIssuerChecklist();

  return (
    <section aria-labelledby="issuer-checklist">
      <SectionHeader
        title={<span id="issuer-checklist">Checklist del emisor</span>}
        icon={ShieldCheck}
        description={
          <>
            Lo que falta para que NinjaSoft emita con su CUIT y su punto de venta. Se completa en{" "}
            <Link href={"/internal/arca" as Route} className="underline">
              ARCA de plataforma
            </Link>
            .
          </>
        }
      />
      <div className="mt-3">
        {error ? (
          <Callout tone="warning" icon={CircleAlert} title="No se pudo cargar el checklist">
            {billingErrorMessage(error)}
          </Callout>
        ) : isLoading || !data ? (
          <Skeleton className="h-40 rounded-xl" />
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            {data.environments.map((env) => {
              const light = checklistLight(env.items);
              const active = data.issuing.active_environment === env.environment;
              return (
                <div key={env.environment} className="rounded-xl border border-border bg-card p-4" data-testid={`checklist-${env.environment}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={cn("h-2.5 w-2.5 rounded-full", DOT[light])} aria-hidden />
                    <span className="font-medium">{ENV_LABEL[env.environment] ?? env.environment}</span>
                    <Badge tone={SEMAFORO_TONE[light]}>{SEMAFORO_LABEL[light]}</Badge>
                    {active && <Badge tone="info">Ambiente activo</Badge>}
                  </div>
                  <ul className="mt-3 space-y-2">
                    {env.items.map((i) => {
                      const l = checklistItemLight(i);
                      return (
                        <li key={i.key} className="flex items-start gap-2 text-sm">
                          <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", DOT[l])} aria-hidden />
                          <span className={cn(l === "rojo" ? "text-foreground" : "text-muted-foreground")}>
                            {i.label}
                            {i.expires_at ? ` · vence el ${formatDay(i.expires_at)}` : ""}
                            <span className="sr-only"> ({l === "verde" ? "listo" : l === "amarillo" ? "con aviso" : "falta"})</span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
IssuerChecklistCard.displayName = "IssuerChecklistCard";
