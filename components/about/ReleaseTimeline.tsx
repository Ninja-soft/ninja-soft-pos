"use client";

// Historial de versiones (PRD-64 · ADR-194): línea de tiempo con la versión
// actual abierta y las anteriores colapsadas (título, fecha y "N cambios").
import { useState } from "react";
import { ChevronDown, FileText } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { cn } from "@/lib/utils/cn";
import { changesLabel, formatReleaseDate, technicalRecordUrl, type ReleaseView } from "@/lib/releases/history";

export function ReleaseTimeline({ releases, showTechnical = false }: { releases: ReleaseView[]; showTechnical?: boolean }) {
  const [open, setOpen] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(releases.map((r) => [r.version, r.isCurrent])),
  );

  if (!releases.length) {
    return <p className="text-sm text-muted-foreground">Todavía no hay versiones publicadas.</p>;
  }

  return (
    <ol className="relative space-y-3">
      {/* Línea vertical de la línea de tiempo. */}
      <span className="absolute bottom-3 left-[7px] top-3 w-px bg-border" aria-hidden />
      {releases.map((r) => {
        const isOpen = Boolean(open[r.version]);
        const panelId = `release-${r.version.replace(/\./g, "-")}`;
        const record = showTechnical ? technicalRecordUrl(r.version) : null;
        return (
          <li key={r.version} className="relative pl-7">
            <span
              className={cn(
                "absolute left-0 top-4 h-[15px] w-[15px] rounded-full border-2",
                r.isCurrent ? "border-ninja-flame bg-ninja-flame/30" : "border-border bg-card",
              )}
              aria-hidden
            />
            <div
              className={cn(
                "rounded-lg border bg-card text-card-foreground",
                r.isCurrent ? "border-ninja-flame/40" : "border-border",
              )}
            >
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={panelId}
                onClick={() => setOpen((o) => ({ ...o, [r.version]: !isOpen }))}
                className="flex min-h-11 w-full items-start gap-3 rounded-lg px-4 py-3 text-left transition hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold tabular-nums text-foreground">v{r.version}</span>
                    {r.isCurrent && <Badge tone="brand">VERSIÓN ACTUAL</Badge>}
                  </span>
                  <span className="mt-1 block text-sm font-medium leading-snug text-foreground">{r.title}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {formatReleaseDate(r.date)} · {changesLabel(r.changeCount)}
                  </span>
                </span>
                <ChevronDown
                  size={18}
                  aria-hidden
                  className={cn("mt-0.5 shrink-0 text-muted-foreground transition-transform duration-200", isOpen && "rotate-180")}
                />
              </button>
              {isOpen && (
                <div id={panelId} className="border-t border-border px-4 py-3">
                  <ul className="space-y-2 text-sm leading-relaxed text-muted-foreground">
                    {r.changes.map((c, i) => (
                      <li key={i} className="flex gap-2">
                        <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-ninja-flameSoft" aria-hidden />
                        <span className="min-w-0">{c}</span>
                      </li>
                    ))}
                  </ul>
                  {record && (
                    <a
                      href={record}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-3 inline-flex min-h-11 items-center gap-1.5 text-xs font-medium text-ninja-flameSoft hover:underline"
                    >
                      <FileText size={14} aria-hidden /> Registro técnico del deploy (staff NinjaSoft)
                    </a>
                  )}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
