// Membresías en el POS y en la ficha del cliente (PRD-30 · ADR-340).
//
// Lógica pura (sin React ni Supabase) sobre los datos de PRD-29 (ADR-339):
// - `customer_memberships.current_period_end` es el fin EXCLUSIVO (medianoche
//   local de la sucursal): "activa hasta" muestra el día anterior.
// - En una membresía ilimitada el crédito trae `sessions_left = 1` a propósito
//   (sessions_total = used + 1): la UI mira `unlimited`, nunca ese 1.

import type {
  CustomerMembership,
  CustomerPackCredit,
  MembershipPeriod,
  MembershipStatus,
  ServicePack,
} from "./api";

const DAY_MS = 86_400_000;
export const DEFAULT_MEMBERSHIP_TZ = "America/Argentina/Buenos_Aires";

// ── Fechas ────────────────────────────────────────────────────────────────────

/** Fecha como DD/MM en la zona de la membresía (Argentina si no hay o es inválida). */
export function formatDDMM(iso: string | number, timezone?: string | null): string {
  const d = new Date(iso);
  const parts = (tz: string) => {
    // formatToParts + padding propio: el ICU de cada runtime no siempre da 2 dígitos.
    const p = new Intl.DateTimeFormat("es-AR", { day: "numeric", month: "numeric", timeZone: tz }).formatToParts(d);
    const get = (t: string) => (p.find((x) => x.type === t)?.value ?? "").padStart(2, "0");
    return `${get("day")}/${get("month")}`;
  };
  try {
    return parts(timezone || DEFAULT_MEMBERSHIP_TZ);
  } catch {
    // Zona inválida guardada: la de Argentina (igual que _membership_tz).
    return parts(DEFAULT_MEMBERSHIP_TZ);
  }
}

/** Último día pagado (inclusive) como DD/MM: el fin guardado es exclusivo. */
export function membershipUntilDDMM(end: string, timezone?: string | null): string {
  return formatDDMM(Date.parse(end) - 1, timezone);
}

/** Días que faltan para el fin (0 = vence hoy o ya terminó). */
export function membershipDaysLeft(end: string, now: Date = new Date()): number {
  return Math.max(0, Math.ceil((Date.parse(end) - now.getTime()) / DAY_MS));
}

export function dueLabel(end: string, now: Date = new Date()): string {
  const ms = Date.parse(end) - now.getTime();
  if (ms <= 0) return "terminó";
  const d = membershipDaysLeft(end, now);
  if (d <= 1) return "en 1 día";
  return `en ${d} días`;
}

// ── Estado ────────────────────────────────────────────────────────────────────

/** Vigente = activa o pausada (una por cliente y pack, índice único de PRD-29). */
export function isOpenMembership(m: Pick<CustomerMembership, "status">): boolean {
  return m.status === "active" || m.status === "paused";
}

export function openMemberships<T extends Pick<CustomerMembership, "status">>(list: T[] | null | undefined): T[] {
  return (list ?? []).filter(isOpenMembership);
}

export const MEMBERSHIP_STATUS_LABEL: Record<MembershipStatus, string> = {
  active: "Activa",
  paused: "Pausada",
  expired: "Vencida",
  cancelled: "Cancelada",
};

export const PERIOD_LABEL: Record<MembershipPeriod, string> = {
  month: "mensual",
  week: "semanal",
};

const PERIOD_UNIT: Record<MembershipPeriod, string> = { month: "mes", week: "semana" };

/** Texto del chip del POS: "Membresía activa hasta DD/MM". */
export function membershipChipLabel(m: Pick<CustomerMembership, "status" | "current_period_end" | "timezone">): string {
  if (m.status === "paused") return "Membresía pausada";
  if (m.status !== "active") return `Membresía ${MEMBERSHIP_STATUS_LABEL[m.status].toLowerCase()}`;
  return `Membresía activa hasta ${membershipUntilDDMM(m.current_period_end, m.timezone)}`;
}

// ── Sesiones ──────────────────────────────────────────────────────────────────

/** Sesiones que puede cubrir un crédito. Ilimitada = Infinity (no el 1 técnico). */
export function creditCapacity(c: Pick<CustomerPackCredit, "sessions_left" | "unlimited">): number {
  return c.unlimited ? Number.POSITIVE_INFINITY : Math.max(0, c.sessions_left);
}

/** "ilimitadas" o "N restantes" para el botón "Usar sesión". */
export function creditSessionsText(c: Pick<CustomerPackCredit, "sessions_left" | "unlimited">, remaining?: number): string {
  if (c.unlimited) return "ilimitadas";
  const n = Math.max(0, remaining ?? c.sessions_left);
  return `${n} ${n === 1 ? "restante" : "restantes"}`;
}

/** "3 de 8 usadas" o "5 usadas · ilimitadas" (historial del cliente). */
export function creditUsageText(c: Pick<CustomerPackCredit, "sessions_used" | "sessions_total" | "unlimited">): string {
  if (c.unlimited) return `${c.sessions_used} ${c.sessions_used === 1 ? "usada" : "usadas"} · ilimitadas`;
  return `${c.sessions_used} de ${c.sessions_total} usadas`;
}

/** Crédito del período en curso de una membresía (el disponible, no una renovación futura). */
export function currentCreditOf(
  membershipId: string,
  credits: CustomerPackCredit[] | null | undefined,
): CustomerPackCredit | null {
  return (
    (credits ?? []).find((c) => c.membership_id === membershipId && !c.not_started && !c.expired) ?? null
  );
}

// ── Definición del pack ───────────────────────────────────────────────────────

export function isMembershipPack(p: Pick<ServicePack, "period">): boolean {
  return p.period === "month" || p.period === "week";
}

/** Línea descriptiva del pack (editor y "Vender paquete"). */
export function describePack(
  p: Pick<ServicePack, "sessions" | "validity_days" | "period" | "sessions_per_period" | "renewable">,
): string {
  if (p.period === "month" || p.period === "week") {
    const unit = PERIOD_UNIT[p.period];
    const sessions =
      p.sessions_per_period == null
        ? "sesiones ilimitadas"
        : `${p.sessions_per_period} ${p.sessions_per_period === 1 ? "sesión" : "sesiones"} por ${unit}`;
    return `Membresía ${PERIOD_LABEL[p.period]} · ${sessions}${p.renewable === false ? " · no renovable" : ""}`;
  }
  const s = `${p.sessions} ${p.sessions === 1 ? "sesión" : "sesiones"}`;
  return p.validity_days != null ? `${s} · vence a los ${p.validity_days} días` : `${s} · sin vencimiento`;
}

export interface PackFormState {
  kind: "pack" | "membership";
  sessions: string;
  validityDays: string;
  period: MembershipPeriod;
  sessionsPerPeriod: string; // vacío = ilimitadas
  renewable: boolean;
}

export type PackShape =
  | {
      ok: true;
      value: {
        sessions: number;
        validity_days: number | null;
        period: MembershipPeriod | null;
        sessions_per_period: number | null;
        renewable: boolean;
      };
    }
  | { ok: false; error: string };

/**
 * Valida el formulario y arma las columnas de forma (mismo check que
 * service_packs_membership_shape_check): la membresía no lleva vigencia en
 * días y `sessions` (NOT NULL, > 0) copia las del período (1 si es ilimitada).
 */
export function packShapeFromForm(f: PackFormState): PackShape {
  if (f.kind === "membership") {
    const raw = f.sessionsPerPeriod.trim();
    const per = raw === "" ? null : Number(raw);
    if (per != null && (!Number.isInteger(per) || per <= 0)) {
      return { ok: false, error: "Las sesiones por período deben ser un entero mayor a 0 (o vacío = ilimitadas)" };
    }
    return {
      ok: true,
      value: { sessions: per ?? 1, validity_days: null, period: f.period, sessions_per_period: per, renewable: f.renewable },
    };
  }
  const n = Number(f.sessions);
  if (!Number.isInteger(n) || n <= 0) return { ok: false, error: "Las sesiones deben ser un entero mayor a 0" };
  const v = f.validityDays.trim() === "" ? null : Number(f.validityDays);
  if (v != null && (!Number.isInteger(v) || v <= 0)) {
    return { ok: false, error: "La validez debe ser un entero de días mayor a 0 (o vacío)" };
  }
  return { ok: true, value: { sessions: n, validity_days: v, period: null, sessions_per_period: null, renewable: true } };
}

// ── Renovar ───────────────────────────────────────────────────────────────────

export type RenewState =
  | { ok: true; pack: ServicePack }
  | { ok: false; reason: "pack_missing" | "not_renewable" | "paused" };

/** Si se puede renovar con un toque y con qué pack (el activo del negocio). */
export function renewState(
  m: Pick<CustomerMembership, "pack_id" | "status">,
  packs: ServicePack[] | null | undefined,
): RenewState {
  if (m.status === "paused") return { ok: false, reason: "paused" };
  const pack = (packs ?? []).find((p) => p.id === m.pack_id && p.is_active);
  if (!pack || !isMembershipPack(pack)) return { ok: false, reason: "pack_missing" };
  if (pack.renewable === false) return { ok: false, reason: "not_renewable" };
  return { ok: true, pack };
}

export const RENEW_REASON_TEXT: Record<"pack_missing" | "not_renewable" | "paused", string> = {
  pack_missing: "El paquete ya no está activo",
  not_renewable: "Esta membresía no se renueva mientras está vigente",
  paused: "Reanudala antes de renovar",
};

// ── Errores del servidor ──────────────────────────────────────────────────────

/** Mensajes de los errores de membresía de create_sale / membership_set_status. */
export function membershipErrorMessage(msg: string): string | null {
  if (msg.includes("feature_not_in_plan: membresias")) return "Las membresías no están incluidas en tu plan";
  if (msg.includes("membership_not_renewable")) return "Esa membresía no se renueva mientras está vigente";
  if (msg.includes("membership_period_not_started")) return "El período pagado de la membresía todavía no empezó";
  if (msg.includes("membership_not_active")) return "La membresía no está activa (pausada o terminada)";
  if (msg.includes("membership_needs_sale")) return "La membresía se vende cobrándola en el POS";
  if (msg.includes("membership_not_paused")) return "La membresía no está pausada";
  if (msg.includes("membership_expired")) return "La membresía ya venció";
  if (msg.includes("membership_closed")) return "La membresía ya terminó";
  if (msg.includes("membership_not_found")) return "No se encontró la membresía";
  if (msg.includes("membership_credit_locked")) return "El saldo de la membresía no se edita a mano";
  return null;
}
