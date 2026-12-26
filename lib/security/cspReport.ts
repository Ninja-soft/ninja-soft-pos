// Reportes de la CSP en report-only (SEC-44 · ADR-197). El navegador los manda a
// `/api/client-error?kind=csp` con el formato de `report-uri` ({"csp-report": {...}}).
// Se reducen a lo necesario para ajustar la política: nada de query strings (pueden
// llevar tokens, p. ej. /pagar o /presupuesto) ni muestras de código.

export interface CspViolation {
  document: string | null;
  directive: string | null;
  blocked: string | null;
  source: string | null;
  line: number | null;
  disposition: string | null;
}

const str = (v: unknown, max = 120): string | null =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;

/** Origen + ruta sin query ni hash; las palabras clave (inline, eval, data…) quedan como están. */
export function stripUrl(v: unknown): string | null {
  const s = str(v, 500);
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol === "data:" || u.protocol === "blob:") return u.protocol.slice(0, -1);
    return `${u.origin}${u.pathname}`.slice(0, 200);
  } catch {
    // "inline", "eval", "self"… o un valor raro: sin query por las dudas.
    return (s.split(/[?#]/)[0] ?? "").slice(0, 60);
  }
}

/** Sólo la ruta del documento (el host es el nuestro). */
function documentPath(v: unknown): string | null {
  const s = str(v, 500);
  if (!s) return null;
  try {
    return new URL(s).pathname.slice(0, 200);
  } catch {
    return null;
  }
}

/** Devuelve la violación normalizada o null si el cuerpo no es un reporte CSP. */
export function parseCspReport(body: unknown): CspViolation | null {
  if (!body || typeof body !== "object") return null;
  const r = (body as Record<string, unknown>)["csp-report"];
  if (!r || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  return {
    document: documentPath(o["document-uri"]),
    // violated-directive puede traer la directiva entera: sólo el nombre.
    directive: (str(o["effective-directive"], 60) ?? str(o["violated-directive"], 300))?.split(" ")[0] ?? null,
    blocked: stripUrl(o["blocked-uri"]),
    source: stripUrl(o["source-file"]),
    line: num(o["line-number"]),
    disposition: str(o.disposition, 20),
  };
}
