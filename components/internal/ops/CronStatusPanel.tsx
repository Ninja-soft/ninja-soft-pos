"use client";

import { AlertTriangle, CheckCircle2, Info, RefreshCw, Timer } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { EmptyState } from "@/components/ui/EmptyState";
import { NoData } from "@/components/ui/NoData";
import { SectionHeader } from "@/components/ui/PageHeader";
import { TableStateRow, TableWrap } from "@/components/ui/Table";
import { useCronStatus } from "@/modules/internal/opsHooks";
import { cronHealth, formatInterval, type CronHealth, type CronJobStatus } from "@/lib/internal/cronStatus";

const fmt = new Intl.DateTimeFormat("es-AR", {
  timeZone: "America/Argentina/Buenos_Aires",
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
const when = (iso: string) => fmt.format(new Date(iso));

function durationLabel(start: string | null, end: string | null): string | null {
  if (!start || !end) return null;
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1).replace(".", ",")} s`;
}

const STATUS_LABEL: Record<string, { label: string; tone: BadgeTone }> = {
  succeeded: { label: "OK", tone: "success" },
  failed: { label: "Falló", tone: "danger" },
  running: { label: "Corriendo", tone: "info" },
  starting: { label: "Arrancando", tone: "info" },
  sending: { label: "Enviando", tone: "info" },
  connecting: { label: "Conectando", tone: "info" },
};

function HealthBadge({ job, health }: { job: CronJobStatus; health: CronHealth }) {
  if (health.level === "paused") return <Badge tone="neutral">Pausado</Badge>;
  if (health.level === "danger") {
    return (
      <span className="flex flex-wrap justify-end gap-1">
        {job.failures1h > 0 ? <Badge tone="danger">Falló en la última hora</Badge> : null}
        {health.stale ? <Badge tone="danger">Trabado</Badge> : null}
      </span>
    );
  }
  if (health.level === "warning") return <Badge tone="warning">Fallos en 24 h</Badge>;
  return <Badge tone="success">Al día</Badge>;
}

/** Tabla del panel de crons (OPS-37 · ADR-265). `nowMs` = cuándo se leyeron los datos. */
export function CronStatusTable({ jobs, nowMs }: { jobs: CronJobStatus[]; nowMs: number }) {
  return (
    <TableWrap className="mt-4">
      <table className="w-full text-left text-sm">
        <thead className="bg-muted/60 text-xs uppercase tracking-wide text-muted-foreground">
          <tr>
            <th className="px-4 py-3 font-semibold">Job</th>
            <th className="hidden px-4 py-3 font-semibold md:table-cell">Última corrida</th>
            <th className="hidden px-4 py-3 text-right font-semibold sm:table-cell">Fallos 24 h / 7 d</th>
            <th className="hidden px-4 py-3 font-semibold lg:table-cell">Último mensaje</th>
            <th className="px-4 py-3 text-right font-semibold">Estado</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {jobs.length === 0 && (
            <TableStateRow colSpan={5}>
              <EmptyState compact icon={Timer} title="No hay jobs de pg_cron" />
            </TableStateRow>
          )}
          {jobs.map((j) => {
            const health = cronHealth(j, nowMs);
            const status = j.lastStatus ? STATUS_LABEL[j.lastStatus] ?? { label: j.lastStatus, tone: "neutral" as const } : null;
            const gap = formatInterval(health.intervalMs);
            const dur = durationLabel(j.lastStart, j.lastEnd);
            return (
              <tr key={j.jobid} className="align-top" data-testid="cron-row" data-level={health.level}>
                <td className="max-w-[280px] px-4 py-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="break-words font-mono text-xs font-medium text-foreground">{j.jobname}</span>
                    <Badge tone={j.kind === "http" ? "info" : "neutral"} className="px-1.5 py-0 text-[10px] uppercase">
                      {j.kind}
                    </Badge>
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                    {j.schedule}
                    {gap ? <span className="font-sans"> · hasta {gap} entre corridas</span> : null}
                  </div>
                  {/* En mobile la última corrida va debajo del nombre. */}
                  <div className="mt-1 text-xs text-muted-foreground md:hidden">
                    {j.lastStart ? <>Última: {when(j.lastStart)}</> : "Sin corridas en 7 días"}
                    {j.failures24h > 0 ? <> · {j.failures24h} fallo(s) en 24 h</> : null}
                  </div>
                  {j.kind === "http" ? (
                    <p className="mt-1 text-[11px] text-muted-foreground" data-testid="cron-http-note">
                      OK = pedido encolado en pg_net, no que la Edge respondió bien.
                    </p>
                  ) : null}
                </td>
                <td className="hidden whitespace-nowrap px-4 py-3 text-xs tabular-nums text-muted-foreground md:table-cell">
                  {j.lastStart ? (
                    <>
                      <div className="flex items-center gap-1.5">
                        {when(j.lastStart)}
                        {status ? <Badge tone={status.tone}>{status.label}</Badge> : null}
                      </div>
                      {dur ? <div className="mt-0.5">duró {dur}</div> : null}
                    </>
                  ) : (
                    <span>Sin corridas en 7 días</span>
                  )}
                </td>
                <td className="hidden px-4 py-3 text-right tabular-nums sm:table-cell">
                  <span className={j.failures24h > 0 ? "font-semibold text-warning" : undefined}>{j.failures24h}</span>
                  <span className="text-muted-foreground"> / {j.failures7d}</span>
                  <div className="text-[11px] text-muted-foreground">{j.runs7d} corridas</div>
                </td>
                <td className="hidden max-w-[320px] px-4 py-3 text-xs text-muted-foreground lg:table-cell">
                  {j.lastMessage ? <span className="line-clamp-3 break-words font-mono">{j.lastMessage}</span> : <NoData />}
                </td>
                <td className="px-4 py-3 text-right">
                  <HealthBadge job={j} health={health} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableWrap>
  );
}

/** Panel con datos: internal_cron_status() vía TanStack Query. Sólo lectura. */
export function CronStatusPanel() {
  const { data, error, isLoading, isFetching, refetch, dataUpdatedAt } = useCronStatus();
  const jobs = data ?? [];
  const nowMs = dataUpdatedAt || Date.now();
  const levels = jobs.map((j) => cronHealth(j, nowMs).level);
  const red = levels.filter((l) => l === "danger").length;
  const amber = levels.filter((l) => l === "warning").length;
  const http = jobs.filter((j) => j.kind === "http").length;

  return (
    <>
      <Callout tone="info" icon={Info} className="mt-6" title="Jobs http: OK no es éxito">
        {http > 0 ? <span className="tabular-nums">{http}</span> : "Los"} jobs marcados <strong>HTTP</strong> llaman a una
        Edge con <code className="font-mono text-xs">net.http_post</code>: para pg_cron terminan bien en cuanto el pedido
        queda en la cola de pg_net. Si la Edge falla no se ve acá; mirá Incidentes o los logs de la Edge.
      </Callout>

      {error ? (
        <Callout tone="danger" icon={AlertTriangle} title="No se pudo leer el estado de los crons" className="mt-6">
          {error.message}
        </Callout>
      ) : null}

      <SectionHeader
        className="mt-8"
        title="Jobs"
        icon={Timer}
        description={
          isLoading ? (
            "Cargando…"
          ) : (
            <>
              <span className="tabular-nums">{jobs.length}</span> jobs
              {red > 0 ? (
                <>
                  {" · "}
                  <span className="font-semibold text-danger tabular-nums" data-testid="cron-red-count">{red}</span> con problemas
                </>
              ) : null}
              {amber > 0 ? (
                <>
                  {" · "}
                  <span className="font-semibold text-warning tabular-nums" data-testid="cron-amber-count">{amber}</span> con fallos en 24 h
                </>
              ) : null}
              {red === 0 && amber === 0 && jobs.length > 0 ? (
                <>
                  {" · "}
                  <CheckCircle2 className="inline size-3.5 text-success" aria-hidden /> todos al día
                </>
              ) : null}
              . Fallos y última corrida de los últimos 7 días.
            </>
          )
        }
        actions={
          <Button size="sm" variant="secondary" loading={isFetching} onClick={() => refetch()}>
            <RefreshCw className="size-4" aria-hidden />
            Actualizar
          </Button>
        }
      />
      {isLoading ? (
        <TableWrap className="mt-4">
          <table className="w-full">
            <tbody>
              <TableStateRow colSpan={5} loading />
            </tbody>
          </table>
        </TableWrap>
      ) : (
        <CronStatusTable jobs={jobs} nowMs={nowMs} />
      )}
    </>
  );
}
