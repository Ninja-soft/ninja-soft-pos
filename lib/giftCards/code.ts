// Gift cards en el POS (PRD-09 · ADR-301). PURO.
//
// El código (GC-XXXX-XXXX-XXXX-XXXX, ADR-296) es un secreto al portador:
// quien lo tiene, lo canjea. Por eso la UI sólo lo muestra en la tarjeta
// imprimible y nunca lo manda a la consola, a la cola de impresión persistida
// ni a ningún log. En listados va enmascarado (sólo los últimos 4).

import { formatCurrency } from "@/lib/utils/format";

/** Alfabeto del código (sin I, O, 0 ni 1), igual que gen_gift_card_code(). */
const SYMBOLS = "A-HJ-NP-Z2-9";
const RAW_RE = new RegExp(`^GC[${SYMBOLS}]{16}$`);

/**
 * Normaliza lo que tipea o escanea el cajero: mayúsculas, sin espacios ni
 * guiones, y vuelve a armar GC-XXXX-XXXX-XXXX-XXXX. Null si no es un código de
 * gift card (la RPC hace la misma cuenta y contesta gift_card_invalid_code).
 */
export function normalizeGiftCardCode(input: string | null | undefined): string | null {
  const raw = (input ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!RAW_RE.test(raw)) return null;
  const body = raw.slice(2);
  return `GC-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12, 16)}`;
}

/** ¿Parece un código de gift card? (para elegir qué consulta usar). */
export function looksLikeGiftCard(input: string | null | undefined): boolean {
  return /^\s*GC[-\s]?/i.test(input ?? "");
}

/** Código enmascarado para listados: "GC-····-····-····-AB12". */
export function maskGiftCardCode(last4: string | null | undefined): string {
  const tail = (last4 ?? "").toUpperCase().slice(-4) || "····";
  return `GC-····-····-····-${tail}`;
}

export type GiftCardStatus = "active" | "redeemed" | "void" | "expired";

/** Estado efectivo: una activa con el vencimiento pasado cuenta como vencida. */
export function giftCardStatus(
  row: { status: string; expires_at: string | null },
  now: Date = new Date(),
): GiftCardStatus {
  if (row.status === "redeemed") return "redeemed";
  if (row.status === "void") return "void";
  if (row.status === "expired") return "expired";
  if (row.expires_at && new Date(row.expires_at).getTime() < now.getTime()) return "expired";
  return "active";
}

export const GIFT_CARD_STATUS_LABEL: Record<GiftCardStatus, string> = {
  active: "Disponible",
  redeemed: "Usada",
  void: "Anulada",
  expired: "Vencida",
};

/** Mensaje humano de los errores de consulta y canje. */
export function giftCardErrorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e);
  const map: [string, string][] = [
    ["gift_card_invalid_code", "El código no tiene el formato de una gift card (GC-XXXX-XXXX-XXXX-XXXX)"],
    ["rate_limited", "Demasiadas consultas seguidas. Esperá un minuto y probá de nuevo"],
    ["forbidden", "Tu rol no puede consultar gift cards"],
    ["voucher_not_found", "No se encontró esa gift card"],
    ["voucher_already_redeemed", "La gift card ya fue usada"],
    ["voucher_void", "La gift card está anulada"],
    ["voucher_expired", "La gift card está vencida"],
    ["voucher_wrong_branch", "La gift card no es válida en esta sucursal"],
    ["voucher_needs_customer", "Elegí un cliente para acreditarle el saldo"],
    ["customer_not_found", "El cliente no es de este negocio"],
  ];
  const hit = map.find(([k]) => msg.includes(k));
  return hit ? hit[1] : "No se pudo completar la operación con la gift card";
}

/** Monto válido para la gift card elegida (precio libre con mínimo y máximo). */
export function giftCardAmountError(p: { price_mode: string | null; open_price_min: number | null; open_price_max: number | null } | null, amount: number): string | null {
  if (!p) return "Elegí una gift card";
  if (!(amount > 0)) return "Ingresá un monto mayor a $0";
  if (p.price_mode === "open") {
    if (p.open_price_min != null && amount < p.open_price_min) return `El mínimo es ${formatCurrency(p.open_price_min)}`;
    if (p.open_price_max != null && amount > p.open_price_max) return `El máximo es ${formatCurrency(p.open_price_max)}`;
  }
  return null;
}

/** Vencimiento en texto ("12/03/2028" o "Sin vencimiento"). */
export function giftCardExpiry(expiresAt: string | null | undefined): string {
  if (!expiresAt) return "Sin vencimiento";
  const d = new Date(expiresAt);
  if (Number.isNaN(d.getTime())) return "Sin vencimiento";
  return d.toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

// ── Dedicatoria ("para quién" y mensaje) ─────────────────────────────────────
// Sólo va impresa en la tarjeta: no se guarda en la base (ADR-301). El POS la
// anota al sumar la gift card al carrito y la ventana de impresión de la venta
// la toma una vez. Vive en memoria de la pestaña (nunca en storage).

export interface GiftCardDedication {
  to: string;
  message: string;
}

let pending: GiftCardDedication | null = null;

export function setPendingDedication(d: GiftCardDedication | null): void {
  const to = (d?.to ?? "").trim().slice(0, 60);
  const message = (d?.message ?? "").trim().slice(0, 140);
  pending = to || message ? { to, message } : null;
}

/** Devuelve la dedicatoria pendiente y la consume. */
export function takePendingDedication(): GiftCardDedication | null {
  const d = pending;
  pending = null;
  return d;
}

/**
 * Aviso fiscal (ADR-296, pregunta abierta 1 · PRD-10): mientras el contador no
 * decida, la gift card se factura como cualquier producto y la compra con su
 * saldo también, así que el mismo importe se puede facturar dos veces.
 */
export const GIFT_CARD_FISCAL_NOTICE =
  "Ojo con la doble facturación: la gift card se factura como cualquier producto y la compra que se pague con su saldo también se factura. Hasta que tu contador lo defina, al cobrarla elegí \"Sólo ticket\" (venta no fiscal) o cargá el producto con alícuota \"No gravado\".";
