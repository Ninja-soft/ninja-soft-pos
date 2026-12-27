// PRD-69: texto del aviso de ventas offline del turno que quedaron afuera del
// Z (en este dispositivo o en revisión en el servidor). Puro, para testear.

export interface OfflineShiftReviewInput {
  /** En la cola de este dispositivo (pendientes o retenidas). */
  local: number;
  /** En la bandeja del servidor con status 'needs_review'. */
  server: number;
  context: "close" | "z";
}

const n = (v: number) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const ventas = (c: number) => `${c} venta${c === 1 ? "" : "s"} offline`;

export function offlineShiftReviewText(i: OfflineShiftReviewInput): { title: string; body: string } | null {
  const local = n(i.local);
  const server = n(i.server);
  if (local + server === 0) return null;
  if (i.context === "z") {
    // En el Z sólo se mira el servidor (el dispositivo puede ser otro).
    if (server === 0) return null;
    return {
      title: `${ventas(server)} de este turno ${server === 1 ? "quedó" : "quedaron"} para revisión`,
      body: "No están en este Z (es una foto del cierre y no cambia). Revisalas en Ventas offline: si las registrás en una caja abierta, entran en el Z de esa caja.",
    };
  }
  const parts: string[] = [];
  if (local > 0) parts.push(`${local} sin registrar en este dispositivo`);
  if (server > 0) parts.push(`${server} en revisión`);
  const total = local + server;
  return {
    title: `${ventas(total)} de este turno no ${total === 1 ? "entra" : "entran"} en el cierre`,
    body: `${parts.join(" y ")}. Podés cerrar igual: el Z no las incluye y quedan en Ventas offline para que las revise el dueño o el encargado.`,
  };
}
