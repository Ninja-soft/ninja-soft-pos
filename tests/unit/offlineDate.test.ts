// PRD-70 (ADR-261): fecha de una venta offline sincronizada en otro turno.
import { describe, it, expect } from "vitest";
import { offlinePeriodNote, offlinePeriodSummary, offlineSaleDates, offlineShiftNote } from "@/lib/sales/offlineDate";

// Turno A: 30/12 (AR). La venta se hizo 30/12 21:50 AR y se sincronizó en el
// turno B del 31/12 09:15 AR, después del cierre de A.
const SOLD = "2026-12-31T00:50:00.000Z"; // 30/12 21:50 AR
const SYNCED = "2026-12-31T12:15:00.000Z"; // 31/12 09:15 AR
const DAY30 = { from: "2026-12-30T03:00:00.000Z", to: "2026-12-31T03:00:00.000Z" };
const DAY31 = { from: "2026-12-31T03:00:00.000Z", to: "2027-01-01T03:00:00.000Z" };

describe("offlineSaleDates", () => {
  it("online: sin marca", () => {
    expect(offlineSaleDates({ created_at: SYNCED, offline_sold_at: null })).toBeNull();
    expect(offlineSaleDates({ created_at: SYNCED })).toBeNull();
  });

  it("offline: hora real y de sincronización en hora de Argentina", () => {
    const d = offlineSaleDates({ created_at: SYNCED, offline_sold_at: SOLD })!;
    expect(d.label).toBe("Venta offline del 30/12/2026 21:50 · sincronizada el 31/12/2026 09:15");
    expect(d.otherDay).toBe(true);
    expect(d.hint).toMatch(/turno en que se sincronizó/);
  });

  it("mismo día AR: otherDay false (aunque el día UTC cambie)", () => {
    // 30/12 20:00 AR (23:00Z) vendida, 30/12 22:00 AR (01:00Z del 31) sincronizada.
    const d = offlineSaleDates({ created_at: "2026-12-31T01:00:00.000Z", offline_sold_at: "2026-12-30T23:00:00.000Z" })!;
    expect(d.otherDay).toBe(false);
  });

  it("fechas inválidas: null", () => {
    expect(offlineSaleDates({ created_at: "x", offline_sold_at: SOLD })).toBeNull();
  });
});

describe("offlinePeriodSummary / offlinePeriodNote", () => {
  const rows = [{ created_at: SYNCED, offline_sold_at: SOLD }];

  it("el día de la sincronización la cuenta y avisa que se vendió antes", () => {
    const s = offlinePeriodSummary(rows, DAY31.from, DAY31.to);
    expect(s).toEqual({ soldBefore: 1, otherDay: 0, countedLater: 0 });
    const n = offlinePeriodNote(s)!;
    expect(n.title).toBe("1 venta offline con fecha de venta distinta a la de registro");
    expect(n.body).toMatch(/se vendieron antes del período y se cuentan acá/);
    expect(n.body).toMatch(/fecha en que la venta se sincronizó/);
  });

  it("el día real de la venta no la cuenta y avisa que entra después", () => {
    const s = offlinePeriodSummary(rows, DAY30.from, DAY30.to);
    expect(s).toEqual({ soldBefore: 0, otherDay: 0, countedLater: 1 });
    expect(offlinePeriodNote(s)!.body).toMatch(/se sincronizaron después/);
  });

  it("período que cubre los dos días: cuenta una vez, avisa el cambio de día", () => {
    const s = offlinePeriodSummary(rows, DAY30.from, DAY31.to);
    expect(s).toEqual({ soldBefore: 0, otherDay: 1, countedLater: 0 });
    expect(offlinePeriodNote(s)!.body).toMatch(/un día después/);
  });

  it("offline sincronizada el mismo día, o venta online: sin aviso", () => {
    const same = [{ created_at: "2026-12-31T13:00:00.000Z", offline_sold_at: "2026-12-31T12:40:00.000Z" }];
    expect(offlinePeriodNote(offlinePeriodSummary(same, DAY31.from, DAY31.to))).toBeNull();
    expect(offlinePeriodNote(offlinePeriodSummary([{ created_at: SYNCED, offline_sold_at: null }], DAY31.from, DAY31.to))).toBeNull();
  });

  it("plural", () => {
    const s = offlinePeriodSummary([...rows, ...rows], DAY31.from, DAY31.to);
    expect(offlinePeriodNote(s)!.title).toBe("2 ventas offline con fecha de venta distinta a la de registro");
  });
});

describe("offlineShiftNote", () => {
  it("sin ventas: null", () => {
    expect(offlineShiftNote(0)).toBeNull();
    expect(offlineShiftNote(Number.NaN)).toBeNull();
  });
  it("singular y plural", () => {
    expect(offlineShiftNote(1)!.title).toBe("1 venta offline de este Z se vendió antes de la apertura del turno");
    expect(offlineShiftNote(3)!.title).toBe("3 ventas offline de este Z se vendieron antes de la apertura del turno");
    expect(offlineShiftNote(1)!.body).toMatch(/se registraron en esta caja/);
  });
});
