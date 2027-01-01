// PRD-14 (ADR-304): helpers puros de la seña de venta en el POS. Lo
// disponible espeja create_sale (ADR-302: Σ de las señas held, el pago 'sena'
// es least(disponible, total)); el mínimo sale de order_config.sena (10% por
// defecto); el borrador de "Reservar con seña" se valida antes de la RPC y
// los errores del servidor se leen en castellano.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_SENA_DAYS,
  minDepositAmount,
  parseAmount,
  parseDepositMismatch,
  reservationDepositAvailable,
  reservationDepositErrorMessage,
  reservationDepositLeft,
  reservationDepositMismatchMessage,
  reservationDepositToApply,
  reservationItemsFromCart,
  senaExpiry,
  validateReserveWithDeposit,
  type ReservationDeposit,
  type ReserveWithDepositDraft,
} from "@/lib/stock/reservationDeposits";
import { DEFAULT_ORDER_CONFIG, orderConfig } from "@/lib/orders/logic";
import { saleErrorTitle } from "@/modules/pos/screen/usePosSale";

const dep = (p: Partial<ReservationDeposit>): ReservationDeposit => ({
  id: "d1",
  reservation_id: "r1",
  method: "cash",
  reference: null,
  amount: 1000,
  applied_amount: 0,
  refunded_amount: 0,
  forfeited_amount: 0,
  status: "held",
  sale_id: null,
  refund_reason: null,
  forfeit_reason: null,
  created_at: "2027-01-01T12:00:00Z",
  ...p,
});

describe("seña disponible (espejo de create_sale)", () => {
  it("resta aplicado, devuelto y perdido", () => {
    expect(reservationDepositLeft(dep({ amount: 1000, applied_amount: 200, refunded_amount: 100, forfeited_amount: 50 }))).toBe(650);
    expect(reservationDepositLeft(dep({ amount: 100, refunded_amount: 100 }))).toBe(0);
  });

  it("suma sólo las held", () => {
    const list = [
      dep({ id: "a", amount: 1000 }),
      dep({ id: "b", amount: 500, status: "refunded", refunded_amount: 500 }),
      dep({ id: "c", amount: 300.3, applied_amount: 100 }),
      dep({ id: "d", amount: 800, status: "forfeited", forfeited_amount: 800 }),
    ];
    expect(reservationDepositAvailable(list)).toBe(1200.3);
    expect(reservationDepositAvailable([])).toBe(0);
  });

  it("el pago 'sena' es least(disponible, total)", () => {
    expect(reservationDepositToApply(1000, 5000)).toBe(1000);
    expect(reservationDepositToApply(6000, 5000)).toBe(5000);
    expect(reservationDepositToApply(0, 5000)).toBe(0);
    expect(reservationDepositToApply(1000, 0)).toBe(0);
  });
});

describe("mínimo y vencimiento", () => {
  it("10% por defecto, redondeado hacia arriba y nunca más que el total", () => {
    expect(minDepositAmount(12345, 10)).toBe(1235);
    expect(minDepositAmount(500, 0)).toBe(0);
    expect(minDepositAmount(99.5, 100)).toBe(99.5);
    expect(minDepositAmount(0, 10)).toBe(0);
  });

  it("order_config.sena: defaults 10% y 7 días, con topes", () => {
    expect(DEFAULT_ORDER_CONFIG.sena).toEqual({ min_pct: 10, days: 7 });
    expect(orderConfig(null).sena).toEqual({ min_pct: 10, days: 7 });
    expect(orderConfig({ sena: { min_pct: 25, days: 15 } }).sena).toEqual({ min_pct: 25, days: 15 });
    expect(orderConfig({ sena: { min_pct: 250, days: 90 } }).sena).toEqual({ min_pct: 100, days: 30 });
    expect(orderConfig({ sena: { min_pct: "x", days: -1 } }).sena).toEqual({ min_pct: 10, days: 1 });
  });

  it("el vencimiento va de 1 a 30 días", () => {
    const now = new Date("2027-01-01T12:00:00Z");
    expect(senaExpiry(7, now).toISOString()).toBe("2027-01-08T12:00:00.000Z");
    expect(senaExpiry(90, now).toISOString()).toBe("2027-01-31T12:00:00.000Z");
    expect(senaExpiry(0, now).getTime()).toBe(now.getTime() + DEFAULT_SENA_DAYS * 86_400_000);
  });

  it("lee montos con coma o punto", () => {
    expect(parseAmount("1.500,50")).toBe(1500.5);
    expect(parseAmount("1500.5")).toBe(1500.5);
    expect(parseAmount("")).toBe(0);
    expect(parseAmount("abc")).toBeNaN();
  });
});

describe("borrador de Reservar con seña", () => {
  const ok: ReserveWithDepositDraft = {
    storeId: "s1",
    customerName: "Ana",
    customerDoc: "",
    lines: [{ productId: "p1", quantity: 1 }],
    total: 10000,
    amount: 1000,
    minAmount: 1000,
    days: 7,
    hasShift: true,
    offline: false,
  };

  it("un borrador completo pasa", () => {
    expect(validateReserveWithDeposit(ok)).toEqual([]);
  });

  it("sin conexión se bloquea con un mensaje claro", () => {
    expect(validateReserveWithDeposit({ ...ok, offline: true })[0]).toMatch(/Sin conexión no se reserva con seña/);
  });

  it("pide caja, cliente, productos reservables y un monto entre el mínimo y el total", () => {
    const errs = (p: Partial<ReserveWithDepositDraft>) => validateReserveWithDeposit({ ...ok, ...p }).join(" | ");
    expect(errs({ hasShift: false })).toMatch(/Abrí tu caja/);
    expect(errs({ customerName: " " })).toMatch(/nombre del cliente/);
    expect(errs({ lines: [] })).toMatch(/al menos un producto/);
    expect(errs({ lines: [{ productId: null, quantity: 1 }] })).toMatch(/montos libres/);
    expect(errs({ amount: 0 })).toMatch(/monto de la seña/);
    expect(errs({ amount: 999 })).toMatch(/menor al mínimo/);
    expect(errs({ amount: 10001 })).toMatch(/superar el total/);
    expect(errs({ days: 31 })).toMatch(/entre 1 y 30 días/);
    expect(errs({ customerDoc: "12" })).toMatch(/entre 6 y 11 números/);
  });

  it("junta las líneas repetidas por producto y variante y saca los montos libres", () => {
    expect(
      reservationItemsFromCart([
        { productId: "p1", quantity: 1 },
        { productId: "p1", quantity: 2 },
        { productId: "p1", variantId: "v1", quantity: 1 },
        { productId: null, quantity: 1 },
      ]),
    ).toEqual([
      { product_id: "p1", variant_id: null, qty: 3 },
      { product_id: "p1", variant_id: "v1", qty: 1 },
    ]);
  });
});

describe("errores del servidor", () => {
  it("deposit_mismatch con los montos, legible", () => {
    const msg = 'deposit_mismatch:{"expected": 1000, "received": 0}';
    expect(parseDepositMismatch(msg)).toEqual({ expected: 1000, received: 0 });
    expect(reservationDepositMismatchMessage(msg)).toMatch(/hay que descontar \$\s?1\.000.*traía \$\s?0/);
    expect(reservationDepositMismatchMessage("deposit_mismatch")).toMatch(/La seña de la reserva cambió/);
    expect(reservationDepositMismatchMessage("otra cosa")).toBeNull();
  });

  it("traduce las RPC de la seña", () => {
    const m = (message: string) => reservationDepositErrorMessage({ message });
    expect(m("feature_not_in_plan: senas_venta")).toBe("Tu plan no incluye señas de venta.");
    expect(m("deposit_exceeds_total")).toMatch(/supera el valor/);
    expect(m("no_open_shift")).toMatch(/Abrí tu caja/);
    expect(m("reservation_still_active")).toMatch(/cancelada o vencida/);
    expect(m("insufficient_available_stock: Remera")).toBe("No hay disponible suficiente de Remera en esta sucursal.");
    expect(m("forbidden")).toMatch(/Tu rol/);
    expect(m("???")).toBe("No se pudo completar la operación.");
  });

  it("la venta explica turno + reserva con seña", () => {
    expect(saleErrorTitle("deposit_appointment_and_reservation")).toMatch(/turno con seña y una reserva con seña/);
  });
});

describe("cableado del POS (fuente)", () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

  it("el cobro del saldo precarga la seña de la reserva como pago fijo 'sena'", () => {
    const page = read("app/(app)/pos/page.tsx");
    expect(page).toContain("useReservationDeposits([depositReservationId])");
    expect(page).toContain("reservationDepositAvailable(");
    expect(page).toContain("prepaid={origins.appointmentId ? apptPrepaid : depositReservationId ? resvPrepaid : null}");
    const sheet = read("components/pos/checkout/CheckoutSheet.tsx");
    expect(sheet).toContain('detail: prepaid?.detail ?? "Cobrada al reservar el turno"');
    expect(sheet).toContain("Reservar con seña");
  });

  it("sin conexión no se cobra una seña (ADR-302: no se guarda offline)", () => {
    const hook = read("modules/pos/screen/usePosSale.ts");
    const offline = hook.indexOf("Sin conexión no se cobra una seña");
    const queue = hook.indexOf("await handleOfflineSale(payments, extras, change, appliedPromo);");
    expect(offline).toBeGreaterThan(0);
    expect(offline).toBeLessThan(queue);
    expect(hook).toContain('if (ctx.reservationId && msg.includes("deposit_mismatch"))');
  });

  it("el botón se gatea con senas_venta y la reserva se hace con la RPC atómica", () => {
    const page = read("app/(app)/pos/page.tsx");
    expect(page).toContain('useFeatureGate("senas_venta", "Señas de venta")');
    expect(page).toContain("locked: senasGate.locked");
    const api = read("modules/stock/reservationDeposits.ts");
    expect(api).toContain('"stock_reservation_create_with_deposit"');
    expect(api).toContain("p_client_request_id: i.clientRequestId");
  });
});
