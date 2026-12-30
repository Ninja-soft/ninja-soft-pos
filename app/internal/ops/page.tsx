import Link from "next/link";
import type { Route } from "next";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AlertTriangle, BellRing, Siren } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { PageHeader, SectionHeader } from "@/components/ui/PageHeader";
import { Callout } from "@/components/ui/Callout";
import { OpsIncidentTable } from "@/components/internal/ops/OpsIncidentTable";
import { OpsAlertRecipientsCard } from "@/components/internal/ops/OpsAlertRecipientsCard";
import { cn } from "@/lib/utils/cn";
import {
  OPS_SEVERITIES,
  OPS_SOURCES,
  OPS_STATUSES,
  opsFilterHref,
  parseOpsFilters,
  type OpsIncidentFilters,
  type OpsIncidentRow,
} from "@/lib/ops/incidentsView";

// Incidentes de operación (OPS-35/36 · ADR-229/230): ops_incidents (RLS: staff
// con internal_scope()), "Reconocer" y destinatarios de las alertas por email.
export const dynamic = "force-dynamic";

function Chip({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href as Route}
      aria-current={active ? "page" : undefined}
      className={cn(
        "inline-flex min-h-9 items-center rounded-md border px-3 text-xs font-medium transition-colors",
        active
          ? "border-foreground/40 bg-secondary text-foreground"
          : "border-border text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
      )}
    >
      {children}
    </Link>
  );
}

function FilterRow({
  label,
  filters,
  field,
  options,
  allLabel,
}: {
  label: string;
  filters: OpsIncidentFilters;
  field: "source" | "severity";
  options: ReadonlyArray<{ key: string; label: string }>;
  allLabel: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-20 text-xs text-muted-foreground">{label}</span>
      <Chip href={opsFilterHref(filters, { [field]: null })} active={filters[field] === null}>
        {allLabel}
      </Chip>
      {options.map((o) => (
        <Chip key={o.key} href={opsFilterHref(filters, { [field]: o.key } as Partial<OpsIncidentFilters>)} active={filters[field] === o.key}>
          {o.label}
        </Chip>
      ))}
    </div>
  );
}

export default async function InternalOpsPage(
  props: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
  }
) {
  const searchParams = await props.searchParams;
  const filters = parseOpsFilters(searchParams);
  // ops_incidents no está en types/database.ts.
  const supabase = (await createClient({ scope: "internal" })) as unknown as SupabaseClient;
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const level = (user?.app_metadata as { internal_level?: string } | undefined)?.internal_level ?? "admin";
  const canEdit = level !== "support";

  let q = supabase
    .from("ops_incidents")
    .select("id, source, key, severity, count, first_seen, last_seen, sample, acknowledged_at, resolved_at")
    .is("deleted_at", null)
    .order("last_seen", { ascending: false })
    .limit(200);
  if (filters.source) q = q.eq("source", filters.source);
  if (filters.severity) q = q.eq("severity", filters.severity);
  if (filters.status === "all") q = q.gte("last_seen", new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
  else q = q.is("resolved_at", null);
  if (filters.status === "unacked") q = q.is("acknowledged_at", null);

  const { data, error } = await q;
  const rows = (data ?? []) as OpsIncidentRow[];
  const openCritical = rows.filter((r) => r.severity === "critical" && !r.resolved_at && !r.acknowledged_at).length;

  return (
    <>
      <PageHeader
        eyebrow="Operaciones"
        title="Incidentes"
        icon={Siren}
        description="Fallos de crons, picos de errores de webhooks, dead-letter de ARCA y errores repetidos del front, deduplicados por clave. Los críticos sin reconocer avisan por email al staff."
      />

      {error ? (
        <Callout tone="danger" icon={AlertTriangle} title="No se pudieron leer los incidentes" className="mt-6">
          {error.message}
        </Callout>
      ) : null}

      <div className="mt-6 space-y-2">
        <FilterRow label="Fuente" filters={filters} field="source" options={OPS_SOURCES} allLabel="Todas" />
        <FilterRow label="Severidad" filters={filters} field="severity" options={OPS_SEVERITIES} allLabel="Todas" />
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-20 text-xs text-muted-foreground">Estado</span>
          {OPS_STATUSES.map((s) => (
            <Chip key={s.key} href={opsFilterHref(filters, { status: s.key })} active={filters.status === s.key}>
              {s.label}
            </Chip>
          ))}
        </div>
      </div>

      <SectionHeader
        className="mt-8"
        title="Incidentes"
        icon={AlertTriangle}
        description={
          <>
            <span className="tabular-nums">{rows.length}</span> con estos filtros
            {openCritical > 0 ? (
              <>
                {" · "}
                <span className="font-semibold text-danger tabular-nums">{openCritical}</span> crítico(s) sin reconocer
              </>
            ) : null}
            .
          </>
        }
      />
      <OpsIncidentTable rows={rows} canAck={canEdit} />

      <SectionHeader
        className="mt-10"
        title="Alertas por email"
        icon={BellRing}
        description="Críticos nuevos o reabiertos: un email por clave como mucho cada hora (con más de 3 a la vez, un solo resumen). Todos los días a las 9:00, resumen de los de severidad alta. Sólo al staff."
      />
      <OpsAlertRecipientsCard canEdit={canEdit} />
    </>
  );
}
