// =============================================================================
// FCE MiPyME (FIS-015 · ADR-307). PURO: flag, validación del formulario de
// ajustes y textos. La base decide todo (flag `arca_fce`, plan, dueño o
// encargado, CBU válido, mínimo vigente, cliente obligado con CUIT).
// =============================================================================
import { cbuValid } from "@/supabase/functions/_shared/arca/comprobante";

/**
 * Flag de rollout por negocio (feature_flags / tenant_feature_flags). Apagado
 * por defecto hasta validar la FCE en homologación (FIS-018); las RPC lo exigen.
 */
export const FCE_FLAG = "arca_fce";

export type FceTransfer = "SCA" | "ADC";

export const FCE_TRANSFER_LABEL: Record<FceTransfer, string> = {
  SCA: "SCA · Sistema de Circulación Abierta",
  ADC: "ADC · Agente de Depósito Colectivo",
};

export interface FceState {
  flag: boolean;
  feature?: boolean;
  configured?: boolean;
  enabled?: boolean;
  cbu?: string | null;
  alias?: string | null;
  transfer?: FceTransfer;
  payment_days?: number;
  min_amount?: number | string | null;
}

export interface FceForm {
  enabled: boolean;
  cbu: string;
  alias: string;
  transfer: FceTransfer;
  paymentDays: string;
  minAmount: string;
}

export const onlyDigits = (s: string) => s.replace(/\D/g, "");

/** Errores del formulario por campo (vacío = se puede guardar). */
export function fceFormErrors(f: FceForm, currentMin: number | null): Partial<Record<keyof FceForm, string>> {
  const e: Partial<Record<keyof FceForm, string>> = {};
  const cbu = onlyDigits(f.cbu);
  if (cbu && !cbuValid(cbu)) e.cbu = "CBU inválido: 22 números con dígitos verificadores.";
  if (f.enabled && !cbu) e.cbu = "Para emitir FCE cargá el CBU.";
  const alias = f.alias.trim();
  if (alias && !/^[A-Za-z0-9.-]{6,20}$/.test(alias)) e.alias = "De 6 a 20 letras, números, puntos o guiones.";
  const days = Number(f.paymentDays);
  if (!Number.isInteger(days) || days < 0 || days > 365) e.paymentDays = "De 0 a 365 días.";
  const min = f.minAmount.trim() === "" ? null : Number(f.minAmount.replace(",", "."));
  if (min != null && (!Number.isFinite(min) || min <= 0)) e.minAmount = "Tiene que ser mayor a cero.";
  if (f.enabled && (min ?? currentMin ?? 0) <= 0) e.minAmount = "Cargá el monto mínimo vigente de tu actividad.";
  return e;
}
