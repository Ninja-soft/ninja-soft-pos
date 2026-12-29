"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCheck, CheckCircle2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { NoData } from "@/components/ui/NoData";
import { TableStateRow, TableWrap } from "@/components/ui/Table";
import { useToast } from "@/components/ui/Toast";
import { incidentState, severityInfo, sourceLabel, type OpsIncidentRow } from "@/lib/ops/incidentsView";

const fmt = new Intl.DateTimeFormat("es-AR", {
  timeZone: "America/Argentina/Buenos_Aires",
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
const when = (iso: string) => fmt.format(new Date(iso));

// Incidentes de ops_incidents (OPS-35/36 · ADR-229/230). "Reconocer" llama a
// ops_incident_ack (escribe audit_logs) y deja de avisar por email.
export function OpsIncidentTable({ rows, canAck }: { rows: OpsIncidentRow[]; canAck: boolean }) {
  return (
    <TableWrap className="mt-4">
      <table className="w-full text-left text-sm">
        <thead className="bg-muted/60 text-xs uppercase tracking-wide text-muted-foreground">
          <tr>
            <th className="px-4 py-3 font-semibold">Incidente</th>
            <th className="px-4 py-3 font-semibold">Severidad</th>
            <th className="hidden px-4 py-3 text-right font-semibold sm:table-cell">Veces</th>
            <th className="hidden px-4 py-3 font-semibold md:table-cell">Primera / última</th>
            <th className="hidden px-4 py-3 font-semibold lg:table-cell">Muestra</th>
            <th className="px-4 py-3 text-right font-semibold">Estado</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.length === 0 && (
            <TableStateRow colSpan={6}>
              <EmptyState compact icon={CheckCircle2} title="Sin incidentes con estos filtros" />
            </TableStateRow>
          )}
          {rows.map((r) => {
            const sev = severityInfo(r.severity);
            const state = incidentState(r);
            return (
              <tr key={r.id} className="align-top" data-testid="ops-incident-row">
                <td className="max-w-[260px] px-4 py-3">
                  <div className="text-xs text-muted-foreground">{sourceLabel(r.source)}</div>
                  <div className="break-words font-mono text-xs font-medium text-foreground">{r.key}</div>
                </td>
                <td className="px-4 py-3">
                  <Badge tone={sev.tone}>{sev.label}</Badge>
                </td>
                <td className="hidden px-4 py-3 text-right tabular-nums sm:table-cell">{r.count}</td>
                <td className="hidden whitespace-nowrap px-4 py-3 text-xs tabular-nums text-muted-foreground md:table-cell">
                  <div>{when(r.first_seen)}</div>
                  <div>{when(r.last_seen)}</div>
                </td>
                <td className="hidden max-w-[320px] px-4 py-3 text-xs text-muted-foreground lg:table-cell">
                  {r.sample ? <span className="line-clamp-3 break-words">{r.sample}</span> : <NoData />}
                </td>
                <td className="px-4 py-3 text-right">
                  {state === "resolved" ? (
                    <Badge tone="success">Resuelto</Badge>
                  ) : state === "acknowledged" ? (
                    <Badge tone="neutral">Reconocido</Badge>
                  ) : canAck ? (
                    <AckButton id={r.id} />
                  ) : (
                    <Badge tone="danger">Abierto</Badge>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableWrap>
  );
}

function AckButton({ id }: { id: string }) {
  const router = useRouter();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);

  async function ack() {
    setBusy(true);
    const { error } = await createClient().rpc("ops_incident_ack" as never, { p_id: id } as never);
    setBusy(false);
    if (error) {
      toast({ title: "No se pudo reconocer", description: error.message, variant: "error" });
      return;
    }
    toast({ title: "Incidente reconocido", description: "No vuelve a avisar por email.", variant: "success" });
    router.refresh();
  }

  return (
    <Button size="sm" variant="secondary" loading={busy} onClick={ack}>
      <CheckCheck className="size-4" aria-hidden />
      Reconocer
    </Button>
  );
}
