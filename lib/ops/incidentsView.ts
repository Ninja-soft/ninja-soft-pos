// Vista de incidentes de operación en /internal/ops (OPS-36 · ADR-230).
// Filtros por query string, etiquetas y tono de cada severidad / fuente.
// Sin dependencias de servidor: lo usan la página y los tests.

import type { BadgeTone } from "@/components/ui/Badge";
import type { OpsIncidentSeverity, OpsIncidentSource } from "@/lib/ops/incidents";

export const OPS_SOURCES: ReadonlyArray<{ key: OpsIncidentSource; label: string }> = [
  { key: "cron", label: "Crons" },
  { key: "webhook", label: "Webhooks" },
  { key: "arca", label: "ARCA" },
  { key: "client_error", label: "Front" },
  { key: "edge", label: "Edges" },
];

export const OPS_SEVERITIES: ReadonlyArray<{ key: OpsIncidentSeverity; label: string; tone: BadgeTone }> = [
  { key: "critical", label: "Crítica", tone: "danger" },
  { key: "high", label: "Alta", tone: "warning" },
  { key: "medium", label: "Media", tone: "info" },
  { key: "low", label: "Baja", tone: "neutral" },
];

export type OpsStatusFilter = "open" | "unacked" | "all";

export const OPS_STATUSES: ReadonlyArray<{ key: OpsStatusFilter; label: string }> = [
  { key: "open", label: "Abiertos" },
  { key: "unacked", label: "Sin reconocer" },
  { key: "all", label: "Todos (7 días)" },
];

export interface OpsIncidentFilters {
  source: OpsIncidentSource | null;
  severity: OpsIncidentSeverity | null;
  status: OpsStatusFilter;
}

export interface OpsIncidentRow {
  id: string;
  source: string;
  key: string;
  severity: string;
  count: number;
  first_seen: string;
  last_seen: string;
  sample: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
}

const pick = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** Lee los filtros de la URL; lo desconocido se ignora (nunca llega a la query). */
export function parseOpsFilters(sp: Record<string, string | string[] | undefined>): OpsIncidentFilters {
  const source = pick(sp.fuente);
  const severity = pick(sp.severidad);
  const status = pick(sp.estado);
  return {
    source: OPS_SOURCES.some((s) => s.key === source) ? (source as OpsIncidentSource) : null,
    severity: OPS_SEVERITIES.some((s) => s.key === severity) ? (severity as OpsIncidentSeverity) : null,
    status: OPS_STATUSES.some((s) => s.key === status) ? (status as OpsStatusFilter) : "open",
  };
}

/** Query string de un filtro cambiado (los valores por defecto no se escriben). */
export function opsFilterHref(current: OpsIncidentFilters, patch: Partial<OpsIncidentFilters>): string {
  const next = { ...current, ...patch };
  const qs = new URLSearchParams();
  if (next.source) qs.set("fuente", next.source);
  if (next.severity) qs.set("severidad", next.severity);
  if (next.status !== "open") qs.set("estado", next.status);
  const s = qs.toString();
  return s ? `/internal/ops?${s}` : "/internal/ops";
}

export function severityInfo(severity: string): { label: string; tone: BadgeTone } {
  return OPS_SEVERITIES.find((s) => s.key === severity) ?? { label: severity, tone: "neutral" };
}

export function sourceLabel(source: string): string {
  return OPS_SOURCES.find((s) => s.key === source)?.label ?? source;
}

export type OpsIncidentState = "open" | "acknowledged" | "resolved";

export function incidentState(r: Pick<OpsIncidentRow, "acknowledged_at" | "resolved_at">): OpsIncidentState {
  if (r.resolved_at) return "resolved";
  if (r.acknowledged_at) return "acknowledged";
  return "open";
}
