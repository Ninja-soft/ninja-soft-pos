// =============================================================================
// Nota de débito del negocio (FIS-012 · ADR-288). PURO: qué venta la admite,
// el motivo y la validación del pedido. La base decide todo (dueño o
// encargado, plan con facturación electrónica, factura aprobada, sucursal);
// esto sólo arma el pedido y explica.
// =============================================================================
import { cbteTipoFor, letterOfTipo } from "@/supabase/functions/_shared/arca/comprobante";

/**
 * FIS-012b: flag de rollout por negocio (feature_flags / tenant_feature_flags).
 * Apagado por defecto hasta validar la ND en homologación; la RPC lo exige.
 */
export const DEBIT_NOTE_FLAG = "arca_debit_notes";

export type DebitKind = "recargo" | "interes";

export const DEBIT_KIND_LABEL: Record<DebitKind, string> = {
  recargo: "Recargo",
  interes: "Interés",
};

/** Lo mínimo de un comprobante de la venta para decidir. */
export interface DebitDocLike {
  id: string;
  origin: string;
  status: string;
  cbte_tipo: number | null;
  cbte_letter?: string | null;
}

/**
 * Factura de la venta sobre la que se puede hacer la nota de débito: la de la
 * venta (origin sale), aprobada por ARCA y con letra A, B, C o M (la E va por
 * WSFEX). null si no hay.
 */
export function debitInvoiceFor<T extends DebitDocLike>(docs: ReadonlyArray<T>, saleStatus: string | null | undefined): T | null {
  if (saleStatus !== "completed") return null;
  const inv = docs.find((d) => d.origin === "sale" && d.status === "aprobado") ?? null;
  if (!inv) return null;
  const letter = (inv.cbte_tipo != null ? letterOfTipo(inv.cbte_tipo) : null) ?? inv.cbte_letter ?? null;
  if (!letter || letter === "E") return null;
  return inv;
}

/** Tipo de la nota de débito: la letra de la factura asociada, nunca recalculada. */
export function debitTipoFor(invoice: Pick<DebitDocLike, "cbte_tipo" | "cbte_letter">): number | null {
  const letter = (invoice.cbte_tipo != null ? letterOfTipo(invoice.cbte_tipo) : null) ?? invoice.cbte_letter ?? null;
  return cbteTipoFor(letter, "nd");
}

/** Motivo que viaja a la base (queda en el comprobante y en la auditoría). */
export function debitReason(kind: DebitKind, detail: string): string {
  const d = detail.trim();
  return d ? `${DEBIT_KIND_LABEL[kind]}: ${d}` : DEBIT_KIND_LABEL[kind];
}

export const DEBIT_MAX_AMOUNT = 999_999_999_999.99;

export type DebitValidation = { ok: true; amount: number } | { ok: false; error: string };

/** Importe (en pesos, hasta 2 decimales) y detalle del motivo. */
export function validateDebitNote(input: { amount: string | number; detail: string }): DebitValidation {
  const raw = typeof input.amount === "number" ? input.amount : Number(String(input.amount).replace(",", "."));
  if (!Number.isFinite(raw) || raw <= 0) return { ok: false, error: "El importe tiene que ser mayor a cero." };
  const amount = Math.round(raw * 100) / 100;
  if (amount <= 0) return { ok: false, error: "El importe tiene que ser mayor a cero." };
  if (amount > DEBIT_MAX_AMOUNT) return { ok: false, error: "El importe es demasiado grande." };
  if (input.detail.trim().length < 3) return { ok: false, error: "Escribí el motivo (al menos 3 letras)." };
  return { ok: true, amount };
}
