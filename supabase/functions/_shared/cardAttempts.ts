// =============================================================================
// _shared/cardAttempts.ts (SEC-64 · ADR-195)
//
// Tope PERSISTENTE de intentos de tarjeta en los checkouts propios públicos
// (getnet_checkout, payway_checkout). El link /pagar/{intent} es la credencial
// del cobro: sin tope, sirve para probar tarjetas robadas (card testing). El
// limitador en memoria (120/min por IP e isolate, ADR-098) sigue como primera
// barrera; éste vive en Postgres (card_payment_attempts) y cuenta:
//
//   • por COBRO: CARD_ATTEMPT_LIMITS.perIntent intentos fallidos en toda la
//     vida del intent (de cualquier IP). Al llegar, el link queda bloqueado
//     para tarjeta (429 card_attempts_exceeded, scope "intent") y se audita
//     `card_attempts_intent_blocked` una sola vez.
//   • por IP: CARD_ATTEMPT_LIMITS.perIp intentos fallidos en la última
//     ventana (ipWindowSeconds) sumando TODOS los cobros de todos los negocios
//     (429, scope "ip"). La IP nunca se guarda en claro: sha256(pepper + IP).
//
// Un pago aprobado no cuenta. Tampoco lo que no es culpa de la tarjeta
// (credenciales del comercio, procesador caído, en revisión). Sí cuenta el
// intento "en curso" mientras no se cierra: dos requests en paralelo no
// pasan el tope (la RPC reserva el intento con un lock por cobro y por IP).
//
// Las RPC _card_attempt_begin / _card_attempt_finish son SECURITY DEFINER y
// sólo las ejecuta service_role (migración 20270130100000_sec64_card_attempts).
//
// Puro salvo por `admin` (cliente supabase-js que recibe por parámetro): sin
// Deno.*, lo usan las Edges y los tests de Vitest.
// =============================================================================

/** Límites del tope persistente (la RPC los valida en rango). */
export const CARD_ATTEMPT_LIMITS = {
  /** Intentos fallidos por cobro (toda su vida) antes de bloquear la tarjeta. */
  perIntent: 5,
  /** Intentos fallidos por IP, sumando todos los cobros, dentro de la ventana. */
  perIp: 20,
  /** Ventana del tope por IP: 1 hora. */
  ipWindowSeconds: 60 * 60,
} as const;

/** Pepper por defecto si no está el secret CARD_ATTEMPTS_IP_PEPPER. */
export const DEFAULT_IP_PEPPER = "ninjapos-sec64-card-attempts";

export type CardAttemptProvider = "getnet" | "payway";

/**
 * Cómo terminó un intento. Cuentan para el tope: rejected (rechazo del
 * emisor) y error (datos de tarjeta / token inválidos). No cuentan: approved,
 * review (en revisión o sin respuesta: el intent queda reservado), gateway
 * (credenciales del comercio, procesador caído) y mismatch (el intent se
 * rechaza entero).
 */
export type CardAttemptOutcome = "approved" | "rejected" | "error" | "review" | "gateway" | "mismatch";

/** Espejo de la lista de la RPC: lo que suma al tope ('pending' = en curso). */
export const COUNTED_OUTCOMES: readonly string[] = ["pending", "rejected", "error"];

/**
 * Un intento 'pending' (en curso) suma sólo estos minutos: si la Edge murió
 * antes de cerrarlo no bloquea el cobro para siempre. Espejo de la RPC.
 */
export const PENDING_COUNTS_MINUTES = 10;

export function countsAsFailure(outcome: string): boolean {
  return COUNTED_OUTCOMES.includes(outcome);
}

/** Resultado de getnet_api.classifyApiPayResponse → intento. */
export function getnetAttemptOutcome(o: { kind: string; reason?: string | null }): CardAttemptOutcome {
  switch (o.kind) {
    case "approved":
      return "approved";
    case "rejected":
      return "rejected";
    case "pending":
      return "review";
    case "amount_mismatch":
      return "mismatch";
    default:
      // card_data cuenta; credentials / not_enabled / gateway son del comercio
      // o del procesador.
      return o.reason === "card_data" ? "error" : "gateway";
  }
}

/** Resultado de payway.classifyPayResponse → intento. */
export function paywayAttemptOutcome(o: { kind: string; reason?: string | null }): CardAttemptOutcome {
  switch (o.kind) {
    case "approved":
      return "approved";
    case "rejected":
      return "rejected";
    case "pending":
      return "review";
    case "amount_mismatch":
      return "mismatch";
    default:
      // api_error = procesador caído; token / card_data / unknown = lo que
      // mandó el cliente (token inválido o tarjeta mal cargada).
      return o.reason === "gateway" ? "gateway" : "error";
  }
}

/** sha256(pepper + IP) en hex; null si la IP no se conoce (no se limita por IP). */
export async function hashIp(ip: string, pepper: string = DEFAULT_IP_PEPPER): Promise<string | null> {
  const clean = ip.trim();
  if (!clean || clean === "unknown") return null;
  const data = new TextEncoder().encode(`${pepper || DEFAULT_IP_PEPPER}|${clean}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type BeginDecision =
  | { kind: "allowed"; attemptId: string; remaining: number }
  | { kind: "blocked"; scope: "intent" | "ip" }
  /** La RPC todavía no existe (Edge desplegada antes que la migración). */
  | { kind: "unavailable" }
  | { kind: "error" };

type RpcError = { code?: string; message?: string } | null;

/** Interpreta la respuesta de _card_attempt_begin. */
export function decideBegin(data: unknown, error: RpcError): BeginDecision {
  if (error) return error.code === "PGRST202" || error.code === "42883" ? { kind: "unavailable" } : { kind: "error" };
  if (!data || typeof data !== "object") return { kind: "error" };
  const d = data as Record<string, unknown>;
  if (d.ok === true && typeof d.attempt_id === "string") {
    return { kind: "allowed", attemptId: d.attempt_id, remaining: Math.max(0, Number(d.remaining) || 0) };
  }
  if (d.ok === false && (d.scope === "intent" || d.scope === "ip")) return { kind: "blocked", scope: d.scope };
  return { kind: "error" };
}

/** Cuerpo y estado HTTP cuando el tope corta el cobro. */
export function blockedResponse(scope: "intent" | "ip"): { status: number; body: Record<string, unknown> } {
  return { status: 429, body: { ok: false, error: "card_attempts_exceeded", scope } };
}

// Cliente mínimo: lo que usan estas funciones de supabase-js.
type RpcClient = {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: RpcError }>;
};

/** Reserva un intento (chequea el tope por cobro y por IP y lo incrementa). */
export async function beginCardAttempt(
  admin: RpcClient,
  args: { intentId: string; provider: CardAttemptProvider; ipHash: string | null },
): Promise<BeginDecision> {
  try {
    const { data, error } = await admin.rpc("_card_attempt_begin", {
      p_intent: args.intentId,
      p_provider: args.provider,
      p_ip_hash: args.ipHash,
      p_intent_limit: CARD_ATTEMPT_LIMITS.perIntent,
      p_ip_limit: CARD_ATTEMPT_LIMITS.perIp,
      p_ip_window_seconds: CARD_ATTEMPT_LIMITS.ipWindowSeconds,
    });
    return decideBegin(data, error);
  } catch {
    return { kind: "error" };
  }
}

/** Cierra el intento con su resultado (best-effort: si falla, queda contando). */
export async function finishCardAttempt(
  admin: RpcClient,
  attemptId: string | null,
  outcome: CardAttemptOutcome,
): Promise<void> {
  if (!attemptId) return;
  try {
    const { error } = await admin.rpc("_card_attempt_finish", {
      p_attempt: attemptId,
      p_outcome: outcome,
      p_intent_limit: CARD_ATTEMPT_LIMITS.perIntent,
    });
    if (error) console.error(JSON.stringify({ fn: "card_attempts", step: "finish", attempt: attemptId, code: error.code }));
  } catch {
    console.error(JSON.stringify({ fn: "card_attempts", step: "finish", attempt: attemptId, code: "network" }));
  }
}
