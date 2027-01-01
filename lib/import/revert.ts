// Reversión de un lote de importación (PRD-17, ADR-306). RPC
// import_revert(p_batch_id, p_apply): dry-run por defecto; con apply = true lo
// creado pasa a baja lógica y lo actualizado vuelve a su imagen previa, salvo
// lo que se cambió después del lote (se omite). Idempotente y auditada.
// La pantalla "Deshacer" llega con PRD-18; acá quedan el tipo, la llamada y
// los textos en lenguaje simple.
import { createClient } from "@/lib/supabase/client";

export type ImportBatchStatus = "applied" | "partially_reverted" | "reverted";
export type RevertRowStatus = "reverted" | "skipped_changed" | "skipped_missing" | "error";

export interface RevertRowOutcome {
  entity_id: string;
  action: "create" | "update";
  status: RevertRowStatus;
  /** `had_sales` (aviso) o el error de la base. */
  message: string | null;
}

export interface ImportRevertResult {
  applied: boolean;
  already_reverted: boolean;
  batch_id: string;
  entity: "products" | "customers";
  status: ImportBatchStatus;
  reverted: number;
  skipped_changed: number;
  skipped_missing: number;
  errors: number;
  warnings: number;
  rows: RevertRowOutcome[];
}

/** Días en los que un lote todavía se puede revertir (decisión por defecto). */
export const IMPORT_REVERT_DAYS = 30;

type RpcClient = {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

const ERRORS: Record<string, string> = {
  import_batch_not_found: "No se encontró esa importación.",
  import_revert_expired: `Pasaron más de ${IMPORT_REVERT_DAYS} días desde la importación: ya no se puede deshacer.`,
  forbidden: "Sólo el dueño o un encargado pueden deshacer una importación.",
  no_tenant: "No hay un negocio activo en la sesión.",
};

export function importRevertErrorMessage(raw: string | null | undefined): string {
  const msg = (raw ?? "").trim();
  const code = msg.split(/\s/)[0]?.replace(/:$/, "") ?? "";
  if (ERRORS[code]) return ERRORS[code]!;
  if (/feature_not_in_plan/.test(msg)) return "Tu plan no incluye la importación desde Excel.";
  return msg ? `No se pudo deshacer la importación (${msg}).` : "No se pudo deshacer la importación.";
}

export async function revertImportBatch(batchId: string, apply: boolean): Promise<ImportRevertResult> {
  const client = createClient() as unknown as RpcClient;
  const { data, error } = await client.rpc("import_revert", { p_batch_id: batchId, p_apply: apply });
  if (error) throw new Error(importRevertErrorMessage(error.message));
  return data as ImportRevertResult;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Resumen en lenguaje simple (revisión o resultado). */
export function importRevertSummary(r: ImportRevertResult): string {
  if (r.already_reverted) return "Esta importación ya estaba deshecha: no hay nada más para revertir.";
  const parts: string[] = [];
  const verb = r.applied ? "Se revirtieron" : "Se van a revertir";
  parts.push(`${verb} ${plural(r.reverted, "fila", "filas")}.`);
  if (r.skipped_changed > 0) {
    parts.push(`${plural(r.skipped_changed, "se omite", "se omiten")} porque se cambiaron después de importar.`);
  }
  if (r.skipped_missing > 0) parts.push(`${plural(r.skipped_missing, "ya no existe", "ya no existen")}.`);
  if (r.errors > 0) parts.push(`${plural(r.errors, "no se pudo", "no se pudieron")} revertir.`);
  if (r.warnings > 0) {
    parts.push(`${plural(r.warnings, "registro creado tiene", "registros creados tienen")} ventas posteriores: se da de baja igual y las ventas no cambian.`);
  }
  return parts.join(" ");
}
