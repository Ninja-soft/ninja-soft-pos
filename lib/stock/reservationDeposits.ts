// Seña de venta (PRD-14 · ADR-304, sobre PRD-12/13 · ADR-299/302). Helpers
// PUROS de la UI: lo disponible de las señas de una reserva (espejo de
// create_sale), el monto mínimo sugerido (order_config.sena), la validación
// del borrador de "Reservar con seña", el vencimiento por defecto y los
// mensajes de error del servidor. Toda regla real la valida el servidor
// (stock_reservation_create_with_deposit, create_sale, reservation_deposit_*).

export type ReservationDepositMethod = "cash" | "transfer" | "debit" | "credit" | "qr";
export type ReservationDepositStatus = "held" | "applied" | "refunded" | "forfeited";

export interface ReservationDeposit {
  id: string;
  reservation_id: string;
  method: ReservationDepositMethod;
  reference: string | null;
  amount: number;
  applied_amount: number;
  refunded_amount: number;
  forfeited_amount: number;
  status: ReservationDepositStatus;
  sale_id: string | null;
  refund_reason: string | null;
  forfeit_reason: string | null;
  created_at: string;
}

export const RESERVATION_DEPOSIT_METHODS: { value: ReservationDepositMethod; label: string }[] = [
  { value: "cash", label: "Efectivo" },
  { value: "transfer", label: "Transferencia" },
  { value: "debit", label: "Débito" },
  { value: "credit", label: "Crédito" },
  { value: "qr", label: "QR o billetera" },
];

export const RESERVATION_DEPOSIT_STATUS_LABEL: Record<ReservationDepositStatus, string> = {
  held: "Retenida",
  applied: "Aplicada a la venta",
  refunded: "Devuelta",
  forfeited: "Perdida",
};

/** Decisión por defecto de la card: seña mínima del 10%. */
export const DEFAULT_SENA_MIN_PCT = 10;
/** ADR-299: sin fecha, la seña extiende la reserva a 7 días. */
export const DEFAULT_SENA_DAYS = 7;
/** Tope de las reservas (ADR-091). */
export const MAX_SENA_DAYS = 30;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Lo que queda de una seña (sin aplicar, devolver ni perder). */
export function reservationDepositLeft(
  d: Pick<ReservationDeposit, "amount" | "applied_amount" | "refunded_amount" | "forfeited_amount">,
): number {
  return Math.max(
    0,
    round2(Number(d.amount) - Number(d.applied_amount) - Number(d.refunded_amount) - Number(d.forfeited_amount)),
  );
}

/** Seña disponible de la reserva: Σ de las `held` (espejo de create_sale, ADR-302). */
export function reservationDepositAvailable(deposits: ReservationDeposit[]): number {
  return round2(deposits.filter((d) => d.status === "held").reduce((a, d) => a + reservationDepositLeft(d), 0));
}

/** Lo que el POS manda como pago 'sena': least(disponible, total). */
export function reservationDepositToApply(available: number, total: number): number {
  if (!(available > 0) || !(total > 0)) return 0;
  return round2(Math.min(available, total));
}

/** Monto mínimo sugerido: % del total, redondeado hacia arriba al peso. */
export function minDepositAmount(total: number, pct: number): number {
  if (!(total > 0)) return 0;
  const p = Math.min(Math.max(Number.isFinite(pct) ? pct : DEFAULT_SENA_MIN_PCT, 0), 100);
  return Math.min(Math.ceil((total * p) / 100), round2(total));
}

/** Vencimiento de la reserva señada a N días (entre 1 y 30). */
export function senaExpiry(days: number, now: Date = new Date()): Date {
  const d = Math.min(Math.max(Math.round(days) || DEFAULT_SENA_DAYS, 1), MAX_SENA_DAYS);
  return new Date(now.getTime() + d * 86_400_000);
}

/** Texto "30/01/2027" del vencimiento. */
export function formatSenaDate(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  return d.toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

/** Parseo del monto tipeado ("1.500,50" o "1500.5"). */
export function parseAmount(s: string): number {
  const t = s.trim().replace(/\s/g, "");
  if (!t) return 0;
  const normalized = t.includes(",") ? t.replace(/\./g, "").replace(",", ".") : t;
  const n = Number(normalized);
  return Number.isFinite(n) ? round2(n) : NaN;
}

export interface ReserveWithDepositDraft {
  storeId: string | null;
  customerName: string;
  customerDoc: string;
  /** Líneas del carrito; productId null = monto libre (no se reserva). */
  lines: { productId: string | null; quantity: number }[];
  total: number;
  amount: number;
  minAmount: number;
  days: number;
  hasShift: boolean;
  offline: boolean;
}

/** Errores del borrador (vacío = se puede reservar). */
export function validateReserveWithDeposit(d: ReserveWithDepositDraft): string[] {
  const errors: string[] = [];
  if (d.offline) errors.push("Sin conexión no se reserva con seña: la seña y el stock se validan en NinjaSoft.");
  if (!d.hasShift) errors.push("Abrí tu caja: la seña entra a tu turno.");
  if (!d.storeId) errors.push("Elegí la sucursal de la caja.");
  if (d.lines.length === 0) errors.push("Agregá al menos un producto.");
  if (d.lines.some((l) => !l.productId)) errors.push("Los montos libres no se reservan: sacalos del carrito.");
  if (d.lines.some((l) => !(l.quantity > 0))) errors.push("Las cantidades tienen que ser mayores a cero.");
  if (!d.customerName.trim()) errors.push("Cargá el nombre del cliente.");
  const doc = d.customerDoc.replace(/\D/g, "");
  if (doc && !/^[0-9]{6,11}$/.test(doc)) errors.push("El documento tiene que tener entre 6 y 11 números.");
  if (!Number.isFinite(d.amount) || !(d.amount > 0)) errors.push("Ingresá el monto de la seña.");
  else if (d.amount < d.minAmount - 0.005) errors.push("La seña es menor al mínimo configurado.");
  else if (d.amount > d.total + 0.005) errors.push("La seña no puede superar el total de la reserva.");
  if (!(d.days >= 1) || d.days > MAX_SENA_DAYS) errors.push("La reserva vence entre 1 y 30 días.");
  return errors;
}

/** deposit_mismatch:{"expected": 1000, "received": 500} → montos. */
export function parseDepositMismatch(msg: string): { expected: number; received: number } | null {
  const m = msg.match(/deposit_mismatch:\s*(\{[^}]*\})/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]!) as { expected?: unknown; received?: unknown };
    const expected = Number(j.expected);
    const received = Number(j.received);
    if (!Number.isFinite(expected) || !Number.isFinite(received)) return null;
    return { expected, received };
  } catch {
    return null;
  }
}

const ars = (n: number) =>
  new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", maximumFractionDigits: 2 }).format(n);

/** Mensaje legible del deposit_mismatch de una reserva (ADR-302). */
export function reservationDepositMismatchMessage(msg: string): string | null {
  if (!msg.includes("deposit_mismatch")) return null;
  const p = parseDepositMismatch(msg);
  if (!p) return "La seña de la reserva cambió: cerrá el cobro y volvé a abrirlo.";
  return `La seña de la reserva cambió: hay que descontar ${ars(p.expected)} y el cobro traía ${ars(p.received)}. Cerrá el cobro y volvé a abrirlo.`;
}

const ERRORS: [RegExp, string][] = [
  [/feature_not_in_plan: senas_venta/, "Tu plan no incluye señas de venta."],
  [/feature_not_in_plan: reservas_stock/, "Tu plan no incluye reservas de stock."],
  [/deposit_exceeds_total/, "La seña supera el valor de la reserva."],
  [/idempotency_key_mismatch/, "Ya se registró otra seña con este cobro: cerrá y volvé a intentar."],
  [/no_open_shift/, "Abrí tu caja: la seña entra y sale de tu turno."],
  [/shift_wrong_store/, "Tu caja es de otra sucursal que la de la reserva."],
  [/invalid_amount/, "Ingresá un monto válido."],
  [/invalid_method/, "Elegí el medio de la seña."],
  [/method_not_in_plan/, "Ese medio de pago no está en tu plan."],
  [/invalid_expiry/, "La reserva vence entre 1 hora y 30 días."],
  [/reservation_expired/, "La reserva venció."],
  [/reservation_not_active/, "La reserva ya no está vigente."],
  [/reservation_not_found/, "No encontramos la reserva."],
  [/reservation_still_active/, "La seña se da por perdida sólo con la reserva cancelada o vencida."],
  [/deposit_not_refundable/, "Esa seña ya no tiene saldo para devolver."],
  [/deposit_not_forfeitable/, "Esa seña ya no tiene saldo retenido."],
  [/deposit_not_found/, "No encontramos la seña."],
  [/reason_required/, "Contá el motivo (3 letras o más)."],
  [/insufficient_available_stock: (.+)/, "No hay disponible suficiente de $1 en esta sucursal."],
  [/insufficient_available_stock/, "No hay disponible suficiente en esta sucursal."],
  [/kit_not_transferable/, "Los kits no se reservan: reservá sus componentes."],
  [/untracked_not_transferable/, "Hay un producto que no lleva stock: no se reserva."],
  [/variant_required/, "Elegí la variante del producto."],
  [/duplicate_item/, "Hay un producto repetido: sumá la cantidad en una sola línea."],
  [/invalid_customer_doc/, "El documento tiene que tener entre 6 y 11 números."],
  [/customer_name_required/, "Cargá el nombre del cliente."],
  [/store_forbidden/, "No tenés acceso a esa sucursal."],
  [/account_inactive/, "Tu suscripción venció. Renovala para volver a cobrar."],
  [/forbidden/, "Tu rol no puede hacer esto."],
];

export function reservationDepositErrorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e ?? "");
  for (const [re, text] of ERRORS) {
    const m = msg.match(re);
    if (m) return text.replace("$1", m[1] ?? "");
  }
  return "No se pudo completar la operación.";
}

/** Une las líneas del carrito por producto y variante (la RPC no admite repetidos). */
export function reservationItemsFromCart(
  lines: { productId: string | null; variantId?: string | null; quantity: number }[],
): { product_id: string; variant_id: string | null; qty: number }[] {
  const by = new Map<string, { product_id: string; variant_id: string | null; qty: number }>();
  for (const l of lines) {
    if (!l.productId) continue;
    const key = `${l.productId}:${l.variantId ?? ""}`;
    const cur = by.get(key);
    if (cur) cur.qty = Math.round((cur.qty + Number(l.quantity)) * 1000) / 1000;
    else by.set(key, { product_id: l.productId, variant_id: l.variantId ?? null, qty: Number(l.quantity) });
  }
  return [...by.values()];
}
