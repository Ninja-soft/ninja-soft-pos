// Pantalla "Acerca de" (PRD-64 · ADR-194): versión, datos del sistema y el
// historial de versiones para el cliente. Informativa, sin datos de la base
// (función BASE, siempre visible). La sirven /acerca-de (POS y panel del
// dueño) y /internal/acerca-de (panel interno).
import { Isotype, WordmarkPos } from "@/components/brand/Logo";
import { Badge } from "@/components/ui/Badge";
import { Card } from "@/components/ui/Card";
import { NoData } from "@/components/ui/NoData";
import { PageContainer, SectionHeader } from "@/components/ui/PageHeader";
import { ReleaseTimeline } from "@/components/about/ReleaseTimeline";
import { cn } from "@/lib/utils/cn";
import { environmentInfo, formatPublishedAt, type ReleaseView } from "@/lib/releases/history";
import { enteredViaHost, officialHost } from "@/lib/site";

export interface AboutSystemInfo {
  version: string;
  /** Commit corto del build (el mismo de /api/health), o null en local. */
  commit: string | null;
  /** VERCEL_ENV / NODE_ENV. */
  env: string;
  /** Host del request (por dónde entró el usuario). */
  host: string | null;
  user: string;
  /** Negocio / sucursal (o el panel interno). */
  business: React.ReactNode;
}

export function AboutScreen({
  system,
  releases,
  showTechnical = false,
}: {
  system: AboutSystemInfo;
  releases: ReleaseView[];
  /** Staff NinjaSoft: link al registro técnico de cada versión. */
  showTechnical?: boolean;
}) {
  const env = environmentInfo(system.env);
  const current = releases.find((r) => r.isCurrent) ?? null;
  // PRD-71: la dirección oficial y, si se entró por otro host (alias, preview,
  // localhost), una línea chica que lo aclara.
  const appUrl = process.env.NEXT_PUBLIC_APP_URL;
  const enteredVia = enteredViaHost(system.host, appUrl);
  const address = (
    <>
      <span className="block">{officialHost(appUrl)}</span>
      {enteredVia && (
        <span className="mt-0.5 block font-sans text-xs text-muted-foreground">Entraste por {enteredVia}</span>
      )}
    </>
  );
  const rows: { label: string; value: React.ReactNode; mono?: boolean }[] = [
    { label: "Versión", value: system.version, mono: true },
    { label: "Compilación", value: system.commit ?? "local", mono: true },
    { label: "Publicada", value: formatPublishedAt(current) ?? <NoData /> },
    { label: "Dirección", value: address, mono: true },
    { label: "Ambiente", value: <Badge tone={env.tone}>{env.label}</Badge> },
    { label: "Usuario", value: system.user || <NoData /> },
    { label: "Negocio / sucursal", value: system.business },
  ];

  return (
    <PageContainer size="md" className="space-y-8">
      <header className="flex flex-col items-center gap-3 pt-2 text-center">
        <span className="flex items-center gap-3">
          <Isotype className="h-12 w-auto" priority />
          <WordmarkPos className="h-7 w-auto" priority />
        </span>
        <span className="text-xs font-semibold uppercase tracking-[0.22em] text-muted-foreground">Punto de venta</span>
        <h1 className="flex flex-wrap items-center justify-center gap-3">
          <span className="sr-only">Versión</span>
          <span className="font-display text-5xl font-bold tabular-nums tracking-tight text-foreground sm:text-6xl">
            {system.version}
          </span>
          <Badge tone={env.tone} className="text-sm">
            {env.label}
          </Badge>
        </h1>
      </header>

      <section className="space-y-3" aria-labelledby="about-system">
        <SectionHeader title={<span id="about-system">Sistema</span>} />
        <Card>
          <dl className="divide-y divide-border">
            {rows.map((r) => (
              <div key={r.label} className="grid grid-cols-[7rem_1fr] items-center gap-3 px-4 py-3 sm:grid-cols-[11rem_1fr]">
                <dt className="text-sm text-muted-foreground">{r.label}</dt>
                {/* Valores largos hacen wrap (nunca "…"): emails, hosts y nombres. */}
                <dd
                  className={cn(
                    "min-w-0 text-sm text-foreground [overflow-wrap:anywhere]",
                    r.mono && "font-mono",
                  )}
                >
                  {r.value}
                </dd>
              </div>
            ))}
          </dl>
        </Card>
      </section>

      <section className="space-y-3" aria-labelledby="about-history">
        <SectionHeader
          title={<span id="about-history">Historial de versiones</span>}
          description="Qué cambió en cada versión de NinjaSoft POS."
        />
        <ReleaseTimeline releases={releases} showTechnical={showTechnical} />
      </section>
    </PageContainer>
  );
}
