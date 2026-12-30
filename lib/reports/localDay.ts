// PRD-72 (ADR-264): día y hora de los reportes en la zona del negocio.
//
// NinjaSoft no tiene una zona horaria por negocio: todo el sistema usa
// Argentina (las RPC escriben `at time zone 'America/Argentina/Buenos_Aires'`).
// Los reportes agrupan por ese día y esa hora, no por UTC ni por la zona del
// navegador, para que una venta de las 22:30 quede en su día y el cliente
// coincida con lo que devuelve el servidor (sales_report.by_day,
// branch_compare_report, owner_dashboard_stats).

export const REPORT_TZ = "America/Argentina/Buenos_Aires";

const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: REPORT_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  weekday: "short",
  hourCycle: "h23",
});

const WEEKDAY: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

type Parts = { y: number; m: number; d: number; h: number; min: number; s: number; wd: number };

function partsOf(ms: number): Parts {
  const p: Record<string, string> = {};
  for (const x of partsFmt.formatToParts(new Date(ms))) p[x.type] = x.value;
  return {
    y: Number(p.year),
    m: Number(p.month),
    d: Number(p.day),
    h: Number(p.hour) % 24,
    min: Number(p.minute),
    s: Number(p.second),
    wd: WEEKDAY[p.weekday ?? ""] ?? 0,
  };
}

function toMs(v: string | Date): number {
  return v instanceof Date ? v.getTime() : Date.parse(v);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Día calendario de Argentina (YYYY-MM-DD) de un instante; "" si no es fecha. */
export function arDayKey(v: string | Date): string {
  const ms = toMs(v);
  if (Number.isNaN(ms)) return "";
  const p = partsOf(ms);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

/** Día de la semana (lunes = 0 … domingo = 6) y hora (0–23) de Argentina. */
export function arWeekdayHour(v: string | Date): { weekday: number; hour: number } | null {
  const ms = toMs(v);
  if (Number.isNaN(ms)) return null;
  const p = partsOf(ms);
  return { weekday: p.wd, hour: p.h };
}

/**
 * Inicio (00:00 de Argentina, en ISO UTC) del día calendario de `day`. El día
 * se toma del año/mes/día del Date (lo que eligió el usuario en el calendario),
 * así el rango es el mismo con el navegador en cualquier zona.
 */
export function arDayStartIso(day: Date): string {
  const y = day.getFullYear();
  const m = day.getMonth();
  const d = day.getDate();
  // Offset de Argentina en ese momento (hoy UTC-3 fijo, pero se calcula).
  const guess = Date.UTC(y, m, d, 0, 0, 0);
  const p = partsOf(guess);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
  const offset = asUtc - guess; // negativo al oeste de UTC
  return new Date(guess - offset).toISOString();
}
