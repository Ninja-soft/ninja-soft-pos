// PRD-72 (ADR-264): los reportes agrupan por día y hora de Argentina
// (America/Argentina/Buenos_Aires), no por UTC ni por la zona del navegador.
// Una venta de las 22:30 de Argentina es 01:30 UTC del día siguiente: tiene
// que quedar en su día local.
import { describe, expect, it } from "vitest";
import { REPORT_TZ, arDayKey, arDayStartIso, arWeekdayHour } from "@/lib/reports/localDay";
import { cashFlowByDay, hourMatrix } from "@/modules/reports/derive";

describe("PRD-72 · día local de los reportes", () => {
  it("la zona del negocio es Argentina", () => {
    expect(REPORT_TZ).toBe("America/Argentina/Buenos_Aires");
  });

  it("arDayKey: 22:30 ART (01:30 UTC del día siguiente) queda en su día", () => {
    expect(arDayKey("2026-11-11T01:30:00.000Z")).toBe("2026-11-10");
    expect(arDayKey("2026-11-10T22:30:00-03:00")).toBe("2026-11-10");
    expect(arDayKey("2026-11-11T02:59:59.999Z")).toBe("2026-11-10");
    expect(arDayKey("2026-11-11T03:00:00.000Z")).toBe("2026-11-11");
    expect(arDayKey(new Date("2026-11-11T00:30:00-03:00"))).toBe("2026-11-11");
    expect(arDayKey("no-es-fecha")).toBe("");
  });

  it("arWeekdayHour: lunes = 0 y hora de Argentina", () => {
    // 2026-11-09 es lunes; 23:15 ART = martes 02:15 UTC.
    expect(arWeekdayHour("2026-11-10T02:15:00.000Z")).toEqual({ weekday: 0, hour: 23 });
    expect(arWeekdayHour("2026-11-15T00:05:00-03:00")).toEqual({ weekday: 6, hour: 0 });
    expect(arWeekdayHour("nada")).toBeNull();
  });

  it("arDayStartIso: medianoche de Argentina del día calendario elegido", () => {
    // El día se toma del calendario (año/mes/día del Date), sea cual sea la zona del navegador.
    expect(arDayStartIso(new Date(2026, 10, 10))).toBe("2026-11-10T03:00:00.000Z");
    expect(arDayStartIso(new Date(2026, 11, 31, 18, 45))).toBe("2026-12-31T03:00:00.000Z");
  });

  it("heatmap y flujo de caja usan el día y la hora de Argentina", () => {
    const m = hourMatrix([{ created_at: "2026-11-11T01:30:00.000Z", total: 700 }]);
    // Martes 10/11 22 h en Argentina (no miércoles 01 h UTC).
    expect(m.totals[1]?.[22]).toBe(700);
    expect(m.totals[2]?.[1]).toBe(0);

    const flow = cashFlowByDay(new Date(2026, 10, 10), new Date(2026, 10, 11), [
      { type: "sale", amount: 1000, created_at: "2026-11-11T01:30:00.000Z" }, // 22:30 ART del 10
      { type: "sale", amount: 50, created_at: "2026-11-11T03:30:00.000Z" }, // 00:30 ART del 11
    ]);
    expect(flow.map((x) => [x.key, x.inflow])).toEqual([
      ["2026-11-10", 1000],
      ["2026-11-11", 50],
    ]);
  });
});
