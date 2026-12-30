// OPS-37: intervalo (hueco máximo) de los schedules de pg_cron y estado de cada
// job del panel /internal/ops/crons (lib/internal/cronStatus.ts).
import { describe, expect, it } from "vitest";
import { cronField, cronHealth, cronIntervalMs, formatInterval, parseCronStatus, type CronJobStatus } from "@/lib/internal/cronStatus";

const MIN = 60_000;
const H = 60 * MIN;

describe("cronField", () => {
  it("entiende *, valores, rangos, pasos y listas", () => {
    expect(cronField("*", 0, 5)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(cronField("*/15", 0, 59)).toEqual([0, 15, 30, 45]);
    expect(cronField("3", 0, 59)).toEqual([3]);
    expect(cronField("5-8", 0, 23)).toEqual([5, 6, 7, 8]);
    expect(cronField("3-58/5", 0, 59)?.slice(0, 3)).toEqual([3, 8, 13]);
    expect(cronField("10/20", 0, 59)).toEqual([10, 30, 50]);
    expect(cronField("1,30,15", 0, 59)).toEqual([1, 15, 30]);
  });
  it("rechaza lo que no entiende", () => {
    expect(cronField("MON", 0, 7)).toBeNull();
    expect(cronField("70", 0, 59)).toBeNull();
    expect(cronField("*/0", 0, 59)).toBeNull();
    expect(cronField("9-3", 0, 23)).toBeNull();
    expect(cronField("L", 1, 31)).toBeNull();
  });
});

describe("cronIntervalMs", () => {
  it("schedules regulares", () => {
    expect(cronIntervalMs("* * * * *")).toBe(MIN);
    expect(cronIntervalMs("*/5 * * * *")).toBe(5 * MIN);
    expect(cronIntervalMs("7 * * * *")).toBe(H);
    expect(cronIntervalMs("0 6 * * *")).toBe(24 * H);
    expect(cronIntervalMs("0 3 * * 1")).toBe(7 * 24 * H);
    expect(cronIntervalMs("0 0,12 * * *")).toBe(12 * H);
  });
  it("segundos y macros de pg_cron", () => {
    expect(cronIntervalMs("30 seconds")).toBe(30_000);
    expect(cronIntervalMs("1 second")).toBe(1000);
    expect(cronIntervalMs("90 seconds")).toBeNull();
    expect(cronIntervalMs("@hourly")).toBe(H);
    expect(cronIntervalMs("@daily")).toBe(24 * H);
  });
  it("usa el hueco más largo, no el paso", () => {
    // Cada 5 min de 05:03 a 08:58 UTC (cron-history-retention, OPS-33): de 08:58 a 05:03.
    expect(cronIntervalMs("3-58/5 5-8 * * *")).toBe((24 * 60 - (8 * 60 + 58) + 5 * 60 + 3) * MIN);
    // Lunes a viernes a las 9: el hueco largo es de viernes a lunes.
    expect(cronIntervalMs("0 9 * * 1-5")).toBe(3 * 24 * H);
    // 0 y 7 son domingo.
    expect(cronIntervalMs("0 9 * * 0,7")).toBe(7 * 24 * H);
  });
  it("devuelve null si no es simple", () => {
    expect(cronIntervalMs("0 3 1 * *")).toBeNull();
    expect(cronIntervalMs("0 3 * 1 *")).toBeNull();
    expect(cronIntervalMs("0 3 * * MON")).toBeNull();
    expect(cronIntervalMs("* * *")).toBeNull();
    expect(cronIntervalMs("")).toBeNull();
    expect(cronIntervalMs("@reboot")).toBeNull();
  });
});

describe("formatInterval", () => {
  it("formatea", () => {
    expect(formatInterval(null)).toBeNull();
    expect(formatInterval(30_000)).toBe("30 s");
    expect(formatInterval(5 * MIN)).toBe("5 min");
    expect(formatInterval(H)).toBe("1 h");
    expect(formatInterval(20 * H + 5 * MIN)).toBe("20,1 h");
    expect(formatInterval(3 * 24 * H)).toBe("3 d");
  });
});

const NOW = Date.parse("2026-12-30T12:00:00Z");
const job = (over: Partial<CronJobStatus> = {}): CronJobStatus => ({
  jobid: 1,
  jobname: "x",
  schedule: "*/5 * * * *",
  active: true,
  kind: "sql",
  lastStart: new Date(NOW - 2 * MIN).toISOString(),
  lastEnd: new Date(NOW - 2 * MIN + 500).toISOString(),
  lastStatus: "succeeded",
  lastMessage: null,
  failures1h: 0,
  failures24h: 0,
  failures7d: 0,
  runs7d: 2000,
  ...over,
});

describe("cronHealth", () => {
  it("al día", () => {
    expect(cronHealth(job(), NOW)).toMatchObject({ level: "ok", stale: false, intervalMs: 5 * MIN });
  });
  it("rojo si falló en la última hora; ámbar si sólo en 24 h", () => {
    expect(cronHealth(job({ failures1h: 1, failures24h: 1 }), NOW).level).toBe("danger");
    expect(cronHealth(job({ failures24h: 3 }), NOW).level).toBe("warning");
  });
  it("trabado: última corrida más vieja que 2× el intervalo (+1 min)", () => {
    expect(cronHealth(job({ lastStart: new Date(NOW - 10 * MIN).toISOString() }), NOW).stale).toBe(false);
    expect(cronHealth(job({ lastStart: new Date(NOW - 12 * MIN).toISOString() }), NOW)).toMatchObject({
      level: "danger",
      stale: true,
    });
  });
  it("sin corridas en 7 días: trabado sólo si debería haber corrido", () => {
    expect(cronHealth(job({ lastStart: null }), NOW).stale).toBe(true);
    expect(cronHealth(job({ lastStart: null, schedule: "0 3 * * 1" }), NOW).stale).toBe(false);
  });
  it("schedule que no se entiende: nunca trabado", () => {
    const j = job({ schedule: "0 3 1 * *", lastStart: new Date(NOW - 40 * 24 * H).toISOString() });
    expect(cronHealth(j, NOW)).toMatchObject({ level: "ok", stale: false, intervalMs: null });
  });
  it("pausado: sin avisos", () => {
    expect(cronHealth(job({ active: false, failures1h: 5, lastStart: null }), NOW)).toMatchObject({
      level: "paused",
      stale: false,
    });
  });
});

describe("parseCronStatus", () => {
  it("normaliza las filas de la RPC", () => {
    const [r] = parseCronStatus([
      {
        jobid: 7,
        jobname: "ops-collect-incidents",
        schedule: "*/5 * * * *",
        active: true,
        kind: "http",
        last_start: "2026-12-30T11:55:00Z",
        last_end: "2026-12-30T11:55:01Z",
        last_status: "succeeded",
        last_message: "1 row",
        failures_1h: 0,
        failures_24h: "2",
        failures_7d: 4,
        runs_7d: 2016,
      },
    ]);
    expect(r).toEqual({
      jobid: 7,
      jobname: "ops-collect-incidents",
      schedule: "*/5 * * * *",
      active: true,
      kind: "http",
      lastStart: "2026-12-30T11:55:00Z",
      lastEnd: "2026-12-30T11:55:01Z",
      lastStatus: "succeeded",
      lastMessage: "1 row",
      failures1h: 0,
      failures24h: 2,
      failures7d: 4,
      runs7d: 2016,
    });
    expect(parseCronStatus(null)).toEqual([]);
    expect(parseCronStatus([{ jobid: 2 }])[0]).toMatchObject({ jobname: "job 2", kind: "sql", lastStart: null });
  });
});
