"use client";

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Eye, History, RotateCcw, Undo2 } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { EmptyState } from "@/components/ui/EmptyState";
import { Modal } from "@/components/ui/Modal";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toast";
import { formatDateTimeAR } from "@/lib/audit/present";
import {
  IMPORT_BATCH_ENTITY_LABEL,
  IMPORT_BATCH_STATUS_LABEL,
  IMPORT_REVERT_DAYS,
  canRevertBatch,
  importRevertSummary,
  importRowActionLabel,
  revertImportBatch,
  revertRowMessage,
  revertRowStatusLabel,
  type ImportBatchStatus,
  type ImportRevertResult,
  type RevertRowStatus,
} from "@/lib/import/revert";
import {
  IMPORT_HISTORY_KEY,
  useImportBatchRows,
  useImportBatches,
  type ImportBatch,
} from "@/modules/imports/history";

// Historial de importaciones (PRD-18, ADR-308): cada aplicación de un import
// deja un lote. Desde acá se ve el detalle, se simula deshacer (dry-run, no
// escribe) y recién después se confirma. Sólo dueño o encargado (RLS y RPC).

const STATUS_TONE: Record<ImportBatchStatus, BadgeTone> = {
  applied: "success",
  partially_reverted: "warning",
  reverted: "neutral",
};

const ROW_TONE: Record<RevertRowStatus, BadgeTone> = {
  reverted: "success",
  skipped_changed: "warning",
  skipped_missing: "warning",
  skipped_in_use: "warning",
  error: "danger",
};

function batchCounts(b: ImportBatch): string {
  const parts: string[] = [];
  if (b.created_count > 0) parts.push(`${b.created_count} ${b.created_count === 1 ? "creado" : "creados"}`);
  if (b.updated_count > 0) parts.push(`${b.updated_count} ${b.updated_count === 1 ? "actualizado" : "actualizados"}`);
  if (b.error_count > 0) parts.push(`${b.error_count} con error`);
  if (parts.length === 0) parts.push("Sin cambios");
  return parts.join(" · ");
}

function RowStatus({ status }: { status: RevertRowStatus | null }) {
  return <Badge tone={status ? ROW_TONE[status] : "neutral"}>{revertRowStatusLabel(status)}</Badge>;
}

/** Filas del lote ("Ver detalle"). */
function BatchDetail({ batch, onClose }: { batch: ImportBatch; onClose: () => void }) {
  const { data: rows, isLoading, error } = useImportBatchRows(batch.id);
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Detalle: ${IMPORT_BATCH_ENTITY_LABEL[batch.entity]}`}
      description={`${batch.file_name ?? "Sin nombre de archivo"} · ${formatDateTimeAR(batch.created_at)}`}
      className="sm:max-w-2xl"
      footer={<Button onClick={onClose}>Cerrar</Button>}
    >
      {isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : error ? (
        <Callout tone="danger" icon={AlertTriangle} title="No se pudo cargar el detalle">
          {error instanceof Error ? error.message : null}
        </Callout>
      ) : !rows?.length ? (
        <EmptyState compact title="Este lote no tiene filas para deshacer" />
      ) : (
        <ul className="divide-y divide-border text-sm" aria-label="Filas de la importación">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="truncate font-medium">{r.label || "Sin nombre"}</p>
                <p className="text-xs text-muted-foreground">{importRowActionLabel(r.action)}</p>
                {revertRowMessage(r.revert_message) && (
                  <p className="text-xs text-muted-foreground">{revertRowMessage(r.revert_message)}</p>
                )}
              </div>
              <RowStatus status={r.revert_status} />
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

/** Simular deshacer (dry-run) → confirmar. */
function RevertDialog({ batch, onClose }: { batch: ImportBatch; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [preview, setPreview] = useState<ImportRevertResult | null>(null);
  const [result, setResult] = useState<ImportRevertResult | null>(null);
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Al abrir, simula (dry-run: no escribe nada).
  useEffect(() => {
    let alive = true;
    setBusy("preview");
    revertImportBatch(batch.id, false)
      .then((r) => alive && setPreview(r))
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => alive && setBusy(null));
    return () => {
      alive = false;
    };
  }, [batch.id]);

  async function apply() {
    setBusy("apply");
    setError(null);
    try {
      const r = await revertImportBatch(batch.id, true);
      setResult(r);
      await qc.invalidateQueries({ queryKey: IMPORT_HISTORY_KEY });
      toast({ title: "Importación deshecha", description: importRevertSummary(r), variant: "success" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const shown = result ?? preview;
  const canApply = Boolean(preview && !result && !preview.already_reverted && preview.reverted > 0);
  const listed = (shown?.rows ?? []).filter((r) => r.status !== "reverted" || revertRowMessage(r.message));

  return (
    <Modal
      open
      onOpenChange={(o) => !o && busy !== "apply" && onClose()}
      title={`Deshacer: ${IMPORT_BATCH_ENTITY_LABEL[batch.entity]}`}
      description={`${batch.file_name ?? "Sin nombre de archivo"} · ${formatDateTimeAR(batch.created_at)}`}
      className="sm:max-w-2xl"
      footer={
        result ? (
          <Button onClick={onClose}>Listo</Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose} disabled={busy === "apply"}>
              Cancelar
            </Button>
            <Button
              variant="destructive"
              onClick={apply}
              loading={busy === "apply"}
              disabled={!canApply || busy !== null}
            >
              <Undo2 size={15} /> Deshacer {preview?.reverted ?? 0} {preview?.reverted === 1 ? "fila" : "filas"}
            </Button>
          </>
        )
      }
    >
      <div className="space-y-4">
        {busy === "preview" && <p className="text-sm text-muted-foreground">Simulando qué se deshace…</p>}
        {error && (
          <Callout tone="danger" icon={AlertTriangle} title="No se pudo deshacer">
            {error}
          </Callout>
        )}
        {shown && (
          <Callout
            tone={result ? "success" : "brand"}
            icon={result ? CheckCircle2 : RotateCcw}
            title={result ? "Listo" : "Esto es una simulación: todavía no se cambió nada"}
          >
            {importRevertSummary(shown)}
            {!result && (batch.entity === "stock" || batch.entity === "warehouse_stock") && (
              <> El stock no se reescribe: se registra un movimiento que compensa lo que cargó la importación.</>
            )}
            {/* PRD-16: deshacer un traslado importado = cancelarlo. */}
            {!result && batch.entity === "stock_transfers" && (
              <> Cada traslado se cancela como si lo cancelaras a mano; los que ya se despacharon o recibieron no se tocan.</>
            )}
          </Callout>
        )}
        {listed.length > 0 && (
          <div>
            <h3 className="text-sm font-semibold">Filas omitidas o con aviso</h3>
            <ul className="mt-1 divide-y divide-border text-sm" aria-label="Filas omitidas o con aviso">
              {listed.map((r, i) => (
                <li key={r.row_id ?? `${r.entity_id}-${i}`} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{r.label || "Sin nombre"}</p>
                    {revertRowMessage(r.message) && (
                      <p className="text-xs text-muted-foreground">{revertRowMessage(r.message)}</p>
                    )}
                  </div>
                  <RowStatus status={r.status} />
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}

export function ImportHistory() {
  const { data: batches, isLoading, error } = useImportBatches();
  const [detail, setDetail] = useState<ImportBatch | null>(null);
  const [reverting, setReverting] = useState<ImportBatch | null>(null);

  return (
    <section className="mt-8" aria-labelledby="import-history-title">
      <h2 id="import-history-title" className="flex items-center gap-1.5 text-base font-semibold">
        <History size={16} /> Historial de importaciones
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Cada importación confirmada queda acá. Podés deshacerla hasta {IMPORT_REVERT_DAYS} días después: primero te
        mostramos qué vuelve atrás y qué se omite, y recién después confirmás.
      </p>

      {isLoading ? (
        <div className="mt-3 space-y-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : error ? (
        <Callout tone="danger" icon={AlertTriangle} title="No se pudo cargar el historial" className="mt-3">
          {error instanceof Error ? error.message : null}
        </Callout>
      ) : !batches?.length ? (
        <EmptyState compact icon={History} title="Todavía no hay importaciones" className="mt-2" />
      ) : (
        <ul className="mt-2 divide-y divide-border" aria-label="Importaciones">
          {batches.map((b) => {
            const revertible = canRevertBatch(b) && b.tracked_count > 0;
            return (
              <li key={b.id} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-semibold">
                    {IMPORT_BATCH_ENTITY_LABEL[b.entity] ?? b.entity}
                    <Badge tone={STATUS_TONE[b.status]}>{IMPORT_BATCH_STATUS_LABEL[b.status]}</Badge>
                  </p>
                  <p className="mt-0.5 truncate text-sm text-muted-foreground">
                    {b.file_name ?? "Sin nombre de archivo"} · {formatDateTimeAR(b.created_at)}
                  </p>
                  <p className="text-xs text-muted-foreground">{batchCounts(b)}</p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <Button variant="secondary" size="sm" onClick={() => setDetail(b)}>
                    <Eye size={15} /> Ver detalle
                  </Button>
                  {revertible && (
                    <Button variant="secondary" size="sm" onClick={() => setReverting(b)}>
                      <RotateCcw size={15} /> Simular deshacer
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {detail && <BatchDetail batch={detail} onClose={() => setDetail(null)} />}
      {reverting && <RevertDialog key={reverting.id} batch={reverting} onClose={() => setReverting(null)} />}
    </section>
  );
}
