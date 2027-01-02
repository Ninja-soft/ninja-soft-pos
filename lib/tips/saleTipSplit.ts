// Reparto de la propina de UNA venta entre varios profesionales (PRD-25 ·
// ADR-335). Puro. Todo se calcula en centavos enteros y se devuelve en pesos
// con 2 decimales; la suma de las partes es exactamente la propina.
//
// Regla de redondeo de "partes iguales" (la misma de los mozos, H52): el
// resto de la división va de a 1 centavo a las primeras partes, en el orden
// elegido. $1.000 en 3 → 333,34 · 333,33 · 333,33.
//
// El servidor (set_sale_tip_split) no redondea: exige que Σ partes sea igual a
// sales.tip_amount al centavo. Esto es lo que arma la propuesta que se manda.
import { splitCentsEvenly, toCents } from "@/lib/gastro/tips";

export interface TipSplitPart {
  professional_id: string;
  amount: number;
}

export type TipSplitMode = "equal" | "amounts";

/** Partes iguales entre `ids` (en ese orden), al centavo. */
export function equalTipSplit(tip: number, ids: string[]): TipSplitPart[] {
  const uniq = [...new Set(ids.filter(Boolean))];
  const parts = splitCentsEvenly(toCents(tip), uniq.length);
  return uniq.map((id, i) => ({ professional_id: id, amount: (parts[i] ?? 0) / 100 }));
}

/** Pesos escritos a mano ("333,34", "333.34") → número, o null si no es válido. */
export function parseTipAmount(raw: string): number | null {
  const s = raw.trim().replace(/\s/g, "");
  if (s === "") return null;
  // Con coma: la coma es el decimal y el punto, separador de miles.
  const norm = s.includes(",") ? s.replace(/\./g, "").replace(",", ".") : s;
  if (!/^\d+(\.\d{1,2})?$/.test(norm)) return null;
  return Number(norm);
}

export type TipSplitIssue = "empty" | "duplicate" | "invalid_amount" | "sum_mismatch";

export interface TipSplitCheck {
  ok: boolean;
  issue: TipSplitIssue | null;
  /** Centavos que faltan (>0) o sobran (<0) para llegar a la propina. */
  diffCents: number;
}

/** Valida lo mismo que el servidor: partes > 0, sin repetir, Σ = propina. */
export function checkTipSplit(tip: number, parts: TipSplitPart[]): TipSplitCheck {
  const tipCents = toCents(tip);
  if (parts.length === 0) return { ok: false, issue: "empty", diffCents: tipCents };
  const ids = new Set(parts.map((p) => p.professional_id));
  if (ids.size !== parts.length) return { ok: false, issue: "duplicate", diffCents: 0 };
  let sum = 0;
  for (const p of parts) {
    const c = Math.round(p.amount * 100);
    if (!Number.isFinite(p.amount) || p.amount <= 0 || Math.abs(p.amount * 100 - c) > 1e-6) {
      return { ok: false, issue: "invalid_amount", diffCents: 0 };
    }
    sum += c;
  }
  const diff = tipCents - sum;
  return diff === 0 ? { ok: true, issue: null, diffCents: 0 } : { ok: false, issue: "sum_mismatch", diffCents: diff };
}

/** Propina de cada profesional con el reparto, o entera al de la venta. */
export function tipsByProfessional(
  sales: { tip: number; professionalId: string | null; splits?: TipSplitPart[] | null }[],
): Map<string, number> {
  const cents = new Map<string, number>();
  const add = (id: string, c: number) => cents.set(id, (cents.get(id) ?? 0) + c);
  for (const s of sales) {
    if (s.splits && s.splits.length > 0) {
      for (const p of s.splits) add(p.professional_id, toCents(p.amount));
    } else if (s.professionalId && s.tip > 0) {
      add(s.professionalId, toCents(s.tip));
    }
  }
  return new Map([...cents].map(([k, v]) => [k, v / 100]));
}

const ERRORS: Record<string, string> = {
  tip_split_disabled: "El reparto de propinas está apagado en Configuración › Operación.",
  tip_split_day_closed: "El encargado sólo puede repartir la propina el día de la venta. Pedíselo al dueño.",
  tip_split_sum_mismatch: "Las partes no suman la propina.",
  invalid_tip_split: "Revisá los importes: tienen que ser mayores a cero y con hasta 2 decimales.",
  professional_not_found: "Uno de los profesionales ya no está activo.",
  sale_without_tip: "La venta no tiene propina.",
  sale_not_completed: "La venta no está completada.",
  forbidden_role: "Sólo el dueño o el encargado reparten la propina.",
  forbidden_read_only: "Tu usuario es de sólo lectura.",
};

/** Mensaje en castellano para el error de set_sale_tip_split. */
export function tipSplitErrorCopy(message: string | null | undefined): string {
  const m = message ?? "";
  for (const [k, v] of Object.entries(ERRORS)) if (m.includes(k)) return v;
  return "No se pudo guardar el reparto de la propina.";
}

/** Estado del editor "Repartir propina" (checkout y detalle de la venta). */
export interface TipSplitDraft {
  mode: TipSplitMode;
  /** Profesionales elegidos, en el orden en que se eligieron. */
  ids: string[];
  /** Montos escritos a mano (modo "amounts"), por profesional. */
  amounts: Record<string, string>;
}

export const emptyTipSplitDraft = (): TipSplitDraft => ({ mode: "equal", ids: [], amounts: {} });

/** Borrador a partir del reparto guardado (para editarlo). */
export function draftFromParts(parts: TipSplitPart[]): TipSplitDraft {
  return {
    mode: "amounts",
    ids: parts.map((p) => p.professional_id),
    amounts: Object.fromEntries(parts.map((p) => [p.professional_id, p.amount.toFixed(2).replace(".", ",")])),
  };
}

/** Partes que se mandan al servidor para la propina `tip`. */
export function draftToParts(tip: number, draft: TipSplitDraft): TipSplitPart[] {
  if (draft.mode === "equal") return equalTipSplit(tip, draft.ids);
  return draft.ids.map((id) => ({ professional_id: id, amount: parseTipAmount(draft.amounts[id] ?? "") ?? Number.NaN }));
}
