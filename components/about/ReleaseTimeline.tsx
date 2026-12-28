"use client";

// Historial de versiones (PRD-64 · ADR-194): línea de tiempo con la versión
// actual abierta y las anteriores colapsadas (título, fecha y "N cambios").
// PRD-71 · ADR-246: búsqueda sin tildes ni mayúsculas (abre las coincidencias
// y muestra sólo los cambios que coinciden) y páginas de 6 versiones.
import { useRef, useState } from "react";
import { ChevronDown, FileText } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Pagination } from "@/components/ui/Pagination";
import { SearchField } from "@/components/ui/SearchField";
import { cn } from "@/lib/utils/cn";
import {
  RELEASES_PAGE_SIZE,
  changesLabel,
  filterReleases,
  formatReleaseDate,
  normalizeSearch,
  paginate,
  technicalRecordUrl,
  type ReleaseView,
} from "@/lib/releases/history";

export function ReleaseTimeline({
  releases,
  showTechnical = false,
}: {
  releases: ReleaseView[];
  showTechnical?: boolean;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(releases.map((r) => [r.version, r.isCurrent])),
  );
  const [query, setQuery] = useState("");
  // Mientras se busca, todas las coincidencias arrancan abiertas; lo que el
  // usuario cierra en esa búsqueda queda acá (se limpia al cambiar el texto).
  const [closedInSearch, setClosedInSearch] = useState<Record<string, boolean>>(
    {},
  );
  const [page, setPage] = useState(1);
  const rootRef = useRef<HTMLDivElement>(null);

  if (!releases.length) {
    return (
      <p className="text-sm text-muted-foreground">
        Todavía no hay versiones publicadas.
      </p>
    );
  }

  const searching = normalizeSearch(query) !== "";
  const matches = filterReleases(releases, query);
  const view = paginate(matches, page, RELEASES_PAGE_SIZE);

  function onQuery(v: string) {
    setQuery(v);
    setClosedInSearch({});
    setPage(1);
  }

  function goToPage(p: number) {
    setPage(p);
    const reduce = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    rootRef.current?.scrollIntoView({
      behavior: reduce ? "auto" : "smooth",
      block: "start",
    });
  }

  return (
    <div ref={rootRef} className="scroll-mt-20 space-y-3">
      <SearchField
        value={query}
        onValueChange={onQuery}
        placeholder="Buscar en las versiones"
        aria-label="Buscar en las versiones"
      />
      <p className="sr-only" aria-live="polite">
        {searching
          ? matches.length === 1
            ? "1 versión encontrada"
            : `${matches.length} versiones encontradas`
          : ""}
      </p>
      {searching && !matches.length ? (
        <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
          No encontramos versiones con «{query.trim()}». Probá con otra palabra.
        </p>
      ) : (
        <ol className="relative space-y-3">
          {/* Línea vertical de la línea de tiempo. */}
          <span
            className="absolute bottom-3 left-[7px] top-3 w-px bg-border"
            aria-hidden
          />
          {view.items.map((r) => {
            const isOpen = searching
              ? !closedInSearch[r.version]
              : Boolean(open[r.version]);
            const panelId = `release-${r.version.replace(/\./g, "-")}`;
            const record = showTechnical ? technicalRecordUrl(r.version) : null;
            return (
              <li key={r.version} className="relative pl-7">
                <span
                  className={cn(
                    "absolute left-0 top-4 h-[15px] w-[15px] rounded-full border-2",
                    r.isCurrent
                      ? "border-ninja-flame bg-ninja-flame/30"
                      : "border-border bg-card",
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
                    onClick={() =>
                      searching
                        ? setClosedInSearch((c) => ({
                            ...c,
                            [r.version]: isOpen,
                          }))
                        : setOpen((o) => ({ ...o, [r.version]: !isOpen }))
                    }
                    className="flex min-h-11 w-full items-start gap-3 rounded-lg px-4 py-3 text-left transition hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                          v{r.version}
                        </span>
                        {r.isCurrent && (
                          <Badge tone="brand">VERSIÓN ACTUAL</Badge>
                        )}
                      </span>
                      <span className="mt-1 block text-sm font-medium leading-snug text-foreground">
                        {r.title}
                      </span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">
                        {formatReleaseDate(r.date)} ·{" "}
                        {searching && r.changes.length !== r.changeCount
                          ? `${r.changes.length} de ${changesLabel(r.changeCount)}`
                          : changesLabel(r.changeCount)}
                      </span>
                    </span>
                    <ChevronDown
                      size={18}
                      aria-hidden
                      className={cn(
                        "mt-0.5 shrink-0 text-muted-foreground transition-transform duration-200",
                        isOpen && "rotate-180",
                      )}
                    />
                  </button>
                  {isOpen && (
                    <div
                      id={panelId}
                      className="border-t border-border px-4 py-3"
                    >
                      <ul className="space-y-2 text-sm leading-relaxed text-muted-foreground">
                        {r.changes.map((c, i) => (
                          <li key={i} className="flex gap-2">
                            <span
                              className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-ninja-flameSoft"
                              aria-hidden
                            />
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
                          <FileText size={14} aria-hidden /> Registro técnico
                          del deploy (staff NinjaSoft)
                        </a>
                      )}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {view.pageCount > 1 && (
        <Pagination
          page={view.page}
          pageSize={RELEASES_PAGE_SIZE}
          total={matches.length}
          onPageChange={goToPage}
        />
      )}
    </div>
  );
}
