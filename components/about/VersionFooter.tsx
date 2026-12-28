"use client";

// Versión siempre visible al pie del menú lateral (PRD-71 · ADR-246): una
// línea discreta "NinjaSoft POS · v0.2.8 · d0fcdc7" que lleva a Acerca de.
// Versión y commit los pasa el layout desde el build (lo mismo que /api/health).
import Link from "next/link";
import { cn } from "@/lib/utils/cn";
import { versionLabel } from "@/lib/releases/history";

export interface BuildInfo {
  version: string;
  /** Commit corto del build, o null en local. */
  commit: string | null;
}

export function VersionFooter({
  build,
  href,
  compact = false,
  onNavigate,
  className,
}: {
  build: BuildInfo;
  href: "/acerca-de" | "/internal/acerca-de";
  /** Barra finita (POS): sólo "v0.2.8". */
  compact?: boolean;
  onNavigate?: () => void;
  className?: string;
}) {
  const label = versionLabel(build.version, build.commit);
  return (
    <Link
      href={href}
      onClick={onNavigate}
      title="Acerca de y novedades"
      aria-label={`${label}. Acerca de y novedades`}
      className={cn(
        "block rounded-md text-[11px] leading-tight text-muted-foreground/80 transition hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        compact ? "px-0.5 py-1 text-center font-mono tabular-nums" : "truncate px-2 py-1",
        className,
      )}
    >
      {compact ? `v${build.version}` : label}
    </Link>
  );
}
