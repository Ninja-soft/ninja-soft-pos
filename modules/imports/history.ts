"use client";

// Historial de importaciones (PRD-18, ADR-308): lotes de import_batches y sus
// filas (import_batch_rows). Sólo lectura por el Data API: la RLS deja ver
// los lotes al dueño y al encargado del negocio; el cajero no ve nada.
// Deshacer va por la RPC import_revert (lib/import/revert.ts).
import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import type {
  ImportBatchEntity,
  ImportBatchRowAction,
  ImportBatchStatus,
  RevertRowStatus,
} from "@/lib/import/revert";

export interface ImportBatch {
  id: string;
  entity: ImportBatchEntity;
  file_name: string | null;
  status: ImportBatchStatus;
  total_rows: number;
  created_count: number;
  updated_count: number;
  skipped_count: number;
  error_count: number;
  tracked_count: number;
  reverted_count: number;
  created_at: string;
  reverted_at: string | null;
}

export interface ImportBatchRow {
  id: string;
  seq: number;
  entity_id: string;
  label: string | null;
  action: ImportBatchRowAction;
  revert_status: RevertRowStatus | null;
  revert_message: string | null;
  reverted_at: string | null;
}

// import_batches / import_batch_rows no están en types/database.ts todavía:
// cliente "suelto" (mismo enfoque que modules/branches/api.ts).
type Res<T> = { data: T | null; error: { message: string } | null };
interface Q<T> extends PromiseLike<Res<T>> {
  select: (cols: string) => Q<T>;
  eq: (col: string, v: unknown) => Q<T>;
  is: (col: string, v: null) => Q<T>;
  order: (col: string, opts?: { ascending?: boolean }) => Q<T>;
  limit: (n: number) => Q<T>;
}
interface Loose {
  from: <T = unknown>(table: string) => Q<T>;
}
const loose = () => createClient() as unknown as Loose;

const BATCH_COLS =
  "id, entity, file_name, status, total_rows, created_count, updated_count, skipped_count, error_count, tracked_count, reverted_count, created_at, reverted_at";
const ROW_COLS = "id, seq, entity_id, label, action, revert_status, revert_message, reverted_at";

/** Cuántos lotes muestra el historial (los más nuevos). */
export const IMPORT_HISTORY_LIMIT = 50;

export const importHistoryApi = {
  listBatches: async (): Promise<ImportBatch[]> => {
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return [];
    const r = await loose()
      .from<ImportBatch[]>("import_batches")
      .select(BATCH_COLS)
      .eq("tenant_id", tenantId)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(IMPORT_HISTORY_LIMIT);
    if (r.error) throw new Error(r.error.message);
    return r.data ?? [];
  },

  listRows: async (batchId: string): Promise<ImportBatchRow[]> => {
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return [];
    const r = await loose()
      .from<ImportBatchRow[]>("import_batch_rows")
      .select(ROW_COLS)
      .eq("tenant_id", tenantId)
      .eq("batch_id", batchId)
      .is("deleted_at", null)
      .order("seq", { ascending: true })
      .limit(1000);
    if (r.error) throw new Error(r.error.message);
    return r.data ?? [];
  },
};

export const IMPORT_HISTORY_KEY = ["import-batches"] as const;

export function useImportBatches(enabled = true) {
  return useQuery({
    queryKey: IMPORT_HISTORY_KEY,
    queryFn: () => importHistoryApi.listBatches(),
    enabled,
  });
}

export function useImportBatchRows(batchId: string | null) {
  return useQuery({
    queryKey: [...IMPORT_HISTORY_KEY, "rows", batchId],
    queryFn: () => importHistoryApi.listRows(batchId!),
    enabled: Boolean(batchId),
  });
}
