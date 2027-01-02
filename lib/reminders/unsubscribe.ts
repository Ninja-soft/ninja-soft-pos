// Link de baja de los recordatorios automáticos por email (PRD-26 · ADR-337).
// El email lleva /baja/<token> (64 hex, 244 bits de dos UUID v4); la base sólo
// guarda su sha256 en reminder_log.unsub_hash. reminders_unsubscribe (anon)
// marca customers.reminders_opt_out y audita.

export const UNSUB_TOKEN_RE = /^[0-9a-f]{64}$/;

export type UnsubscribeResult =
  | { ok: true; business: string | null; already: boolean }
  | { ok: false; reason: "invalid" | "rate_limited" | "error" };

export function isUnsubToken(token: string | null | undefined): boolean {
  return UNSUB_TOKEN_RE.test(String(token ?? "").trim().toLowerCase());
}

/** Normaliza la respuesta de la RPC (cualquier cosa rara = error). */
export function parseUnsubscribe(data: unknown): UnsubscribeResult {
  if (!data || typeof data !== "object") return { ok: false, reason: "error" };
  const d = data as Record<string, unknown>;
  if (d.ok === true) {
    return {
      ok: true,
      business: typeof d.business === "string" && d.business.trim() ? d.business.trim() : null,
      already: d.already === true,
    };
  }
  return { ok: false, reason: d.reason === "invalid" || d.reason === "rate_limited" ? d.reason : "error" };
}

export function unsubscribeMessage(r: UnsubscribeResult): { title: string; body: string } {
  if (r.ok) {
    const who = r.business ?? "este negocio";
    return {
      title: r.already ? "Ya estabas dado de baja" : "Listo, te dimos de baja",
      body: `No vas a recibir más recordatorios automáticos de ${who}.`,
    };
  }
  if (r.reason === "rate_limited") {
    return { title: "Demasiados intentos", body: "Esperá unos minutos y volvé a probar." };
  }
  if (r.reason === "invalid") {
    return { title: "Link no válido", body: "El link de baja no es válido. Pedile al negocio que te dé de baja." };
  }
  return { title: "No pudimos darte de baja", body: "Probá de nuevo en unos minutos." };
}
