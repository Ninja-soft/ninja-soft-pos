"use client";

import Link from "next/link";
import type { Route } from "next";
import { Badge } from "@/components/ui/Badge";
import { SpinnerBlock } from "@/components/ui/Spinner";
import {
  KIND_LABEL,
  STATUS_LABEL,
  STATUS_TONE,
  failedErrorLabel,
  skipReasonLabel,
} from "@/lib/reminders/templates";
import type { ReminderLogRow } from "@/modules/reminders/api";

const fmtWhen = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString("es-AR", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "America/Argentina/Buenos_Aires",
      })
    : "";

/** Detalle de la fila: motivo de la omisión o error del envío. */
export function reminderRowDetail(r: Pick<ReminderLogRow, "status" | "skip_reason" | "error">): string | null {
  if (r.status === "skipped") return skipReasonLabel(r.skip_reason);
  if (r.status === "failed") return failedErrorLabel(r.error);
  return null;
}

// Lista de la bitácora de recordatorios (PRD-27 · ADR-338). Mobile-first: una
// tarjeta por fila. El texto del error y la dirección vienen de la base y se
// muestran como texto (React escapa).
export function ReminderLogList({
  rows,
  loading,
  showCustomer = true,
  empty = "Todavía no salió ningún recordatorio.",
}: {
  rows: ReminderLogRow[];
  loading?: boolean;
  showCustomer?: boolean;
  empty?: string;
}) {
  if (loading && rows.length === 0) return <SpinnerBlock className="py-8" label="Cargando la bitácora" />;
  if (rows.length === 0) return <p className="py-4 text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="divide-y divide-border" aria-label="Bitácora de recordatorios">
      {rows.map((r) => {
        const detail = reminderRowDetail(r);
        return (
          <li key={r.id} className="flex flex-col gap-1.5 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={STATUS_TONE[r.status]} data-status={r.status}>
                  {STATUS_LABEL[r.status]}
                </Badge>
                <span className="text-sm font-medium">{KIND_LABEL[r.kind]}</span>
                {showCustomer && (
                  <Link
                    href={`/clientes/${r.customer_id}` as Route}
                    className="truncate text-sm text-ninja-flameSoft hover:underline"
                  >
                    {r.customer_name ?? "Cliente"}
                  </Link>
                )}
              </div>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">{r.recipient}</p>
              {detail && <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p>}
            </div>
            <div className="shrink-0 text-xs tabular-nums text-muted-foreground sm:text-right">
              <div>{fmtWhen(r.created_at)}</div>
              {r.sent_at && <div>Enviado {fmtWhen(r.sent_at)}</div>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
