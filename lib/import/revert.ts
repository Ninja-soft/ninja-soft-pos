// Reversión de un lote de importación (PRD-17 ADR-306, PRD-18 ADR-308). RPC
// import_revert(p_batch_id, p_apply): dry-run por defecto; con apply = true lo
// creado pasa a baja lógica y lo actualizado vuelve a su imagen previa, salvo
// lo que se cambió después del lote (se omite). En stock no se reescribe el
// saldo: se genera un movimiento compensatorio. Idempotente y auditada.
// La pantalla "Historial de importaciones" (components/import/ImportHistory)
// usa el tipo, la llamada y los textos de acá.
import { createClient } from "@/lib/supabase/client";

export type ImportBatchStatus = "applied" | "partially_reverted" | "reverted";
export type RevertRowStatus = "reverted" | "skipped_changed" | "skipped_missing" | "skipped_in_use" | "error";

/** Entidades con lote reversible (PRD-17 + PRD-18). */
export type ImportBatchEntity =
  | "products"
  | "customers"
  | "stock"
  | "warehouse_stock"
  | "price_lists"
  | "stores"
  | "warranty_plans"
  | "return_reasons"
  | "stock_transfers";

export type ImportBatchRowAction = "create" | "update" | "adjust" | "schedule";

export interface RevertRowOutcome {
  /** Fila del lote (PRD-18; los resultados de PRD-17 no la traían). */
  row_id?: string;
  entity_id: string;
  /** Nombre legible (producto · sucursal, sucursal, plan…). */
  label?: string | null;
  action: ImportBatchRowAction;
  status: RevertRowStatus;
  /** Aviso (`had_sales`, `later_movements`, `settings_kept`…) o el error de la base. */
  message: string | null;
}

export interface ImportRevertResult {
  applied: boolean;
  already_reverted: boolean;
  batch_id: string;
  entity: ImportBatchEntity;
  status: ImportBatchStatus;
  reverted: number;
  skipped_changed: number;
  skipped_missing: number;
  /** PRD-18: sucursal creada que ya se usa (ventas, turnos o stock). */
  skipped_in_use?: number;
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
  if ((r.skipped_in_use ?? 0) > 0) {
    parts.push(`${plural(r.skipped_in_use ?? 0, "se omite", "se omiten")} porque ya se usa (ventas, turnos o stock).`);
  }
  if (r.errors > 0) parts.push(`${plural(r.errors, "no se pudo", "no se pudieron")} revertir.`);
  if (r.warnings > 0) {
    const stockLike = r.entity === "stock" || r.entity === "warehouse_stock";
    parts.push(
      stockLike
        ? `${plural(r.warnings, "fila tiene", "filas tienen")} movimientos posteriores: se compensa sólo la diferencia de la importación y lo demás no cambia.`
        : `${plural(r.warnings, "registro creado tiene", "registros creados tienen")} ventas posteriores: se da de baja igual y las ventas no cambian.`,
    );
  }
  return parts.join(" ");
}

/** Nombre de cada entidad en el historial. */
export const IMPORT_BATCH_ENTITY_LABEL: Record<ImportBatchEntity, string> = {
  products: "Productos",
  customers: "Clientes",
  stock: "Stock por sucursal",
  warehouse_stock: "Stock por depósito",
  price_lists: "Listas de precios",
  stores: "Sucursales",
  warranty_plans: "Garantías extendidas",
  return_reasons: "Motivos de devolución",
  stock_transfers: "Traslados de stock",
};

export const IMPORT_BATCH_STATUS_LABEL: Record<ImportBatchStatus, string> = {
  applied: "Aplicada",
  partially_reverted: "Deshecha en parte",
  reverted: "Deshecha",
};

/** Qué hizo la importación con la fila. */
export function importRowActionLabel(action: ImportBatchRowAction): string {
  switch (action) {
    case "create":
      return "Creado";
    case "update":
      return "Actualizado";
    case "adjust":
      return "Stock ajustado";
    case "schedule":
      return "Precio programado";
  }
}

/** Estado de la fila al deshacer, con el motivo en lenguaje simple. */
export function revertRowStatusLabel(status: RevertRowStatus | null | undefined): string {
  switch (status) {
    case "reverted":
      return "Deshecho";
    case "skipped_changed":
      return "Omitido: cambiado después";
    case "skipped_missing":
      return "Omitido: ya no existe";
    case "skipped_in_use":
      return "Omitido: ya se usa";
    case "error":
      return "No se pudo deshacer";
    default:
      return "Pendiente";
  }
}

const ROW_MESSAGES: Record<string, string> = {
  had_sales: "Tiene ventas posteriores: se da de baja igual y las ventas no cambian.",
  later_movements: "Hubo movimientos después de importar: se compensa sólo la diferencia de la importación.",
  settings_kept: "El mínimo, máximo o ubicación se cambiaron después: se dejan como están.",
  schedule_applied: "El precio programado ya se aplicó.",
  store_in_use: "La sucursal ya tiene ventas, turnos o stock: no se archiva.",
  insufficient_warehouse_stock: "No hay disponible suficiente en el salón para devolverlo al depósito.",
  // PRD-16: traslados importados.
  transfer_changed: "El traslado ya se aprobó, despachó, recibió o canceló: no se deshace.",
};

/** Motivo o aviso de una fila en lenguaje simple (null si no hay). */
export function revertRowMessage(message: string | null | undefined): string | null {
  const m = (message ?? "").trim();
  if (!m) return null;
  const code = m.split(/\s/)[0]?.replace(/:$/, "") ?? "";
  return ROW_MESSAGES[code] ?? m;
}

/** ¿Todavía se puede deshacer? (estado y plazo de 30 días). */
export function canRevertBatch(
  b: { status: ImportBatchStatus; created_at: string },
  now: Date = new Date(),
): boolean {
  if (b.status === "reverted") return false;
  const created = new Date(b.created_at).getTime();
  if (Number.isNaN(created)) return false;
  return now.getTime() - created < IMPORT_REVERT_DAYS * 24 * 60 * 60 * 1000;
}
