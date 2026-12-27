// =============================================================================
// _shared/brokerLockout.ts (SEC-32 · ADR-200)
//
// Decisión pura de acceso de mp_token_broker para una clave que SÍ existe
// (fila de mp_token_broker_keys encontrada por su SHA-256). Una clave
// inexistente no tiene fila: ahí sólo frena el límite por IP (requestGuard).
//
//   locked    → la clave está bloqueada: la Edge responde 401 invalid_key,
//               IGUAL que a una clave inexistente (no permite enumerar ni
//               saber que está bloqueada) y no suma fallos.
//   ip_denied → IP fuera de allowed_ips: 403 y se suma un fallo
//               (_mp_token_broker_register_failure).
//   ok        → se entrega el token y se reinicia el contador.
//
// nextFailureState es el espejo en TS de _mp_token_broker_register_failure
// (migración 20270131100000_sec32_broker_lockout.sql): la fuente de verdad
// es la RPC (atómica); esto sólo documenta y testea la regla.
//
// Puro (sin Deno.*): lo usan la Edge y los tests de Vitest.
// =============================================================================

export const BROKER_MAX_FAILED_ATTEMPTS = 10;
export const BROKER_LOCK_SECONDS = 15 * 60;

export type BrokerDecision = "locked" | "ip_denied" | "ok";

export function isBrokerKeyLocked(lockedUntil: string | null | undefined, nowMs: number): boolean {
  if (!lockedUntil) return false;
  const t = Date.parse(lockedUntil);
  return Number.isFinite(t) && t > nowMs;
}

export function decideBrokerAccess(input: {
  lockedUntil: string | null | undefined;
  allowedIps: readonly string[] | null | undefined;
  ip: string | null;
  nowMs: number;
}): BrokerDecision {
  if (isBrokerKeyLocked(input.lockedUntil, input.nowMs)) return "locked";
  const allowed = input.allowedIps ?? [];
  if (allowed.length > 0 && (!input.ip || !allowed.includes(input.ip))) return "ip_denied";
  return "ok";
}

export interface BrokerFailureState {
  failedAttempts: number;
  /** ISO o null. */
  lockedUntil: string | null;
}

export function nextFailureState(
  cur: BrokerFailureState,
  nowMs: number,
  maxFailures = BROKER_MAX_FAILED_ATTEMPTS,
  lockSeconds = BROKER_LOCK_SECONDS,
): BrokerFailureState & { lockedNow: boolean } {
  // Bloqueada: no suma ni extiende.
  if (isBrokerKeyLocked(cur.lockedUntil, nowMs)) return { ...cur, lockedNow: false };
  // Bloqueo vencido (o nunca hubo): arranca de nuevo si había uno.
  const base = cur.lockedUntil ? 0 : cur.failedAttempts;
  const failedAttempts = base + 1;
  if (failedAttempts >= maxFailures) {
    return {
      failedAttempts,
      lockedUntil: new Date(nowMs + lockSeconds * 1000).toISOString(),
      lockedNow: true,
    };
  }
  return { failedAttempts, lockedUntil: null, lockedNow: false };
}

/** Lo que escribe la Edge tras un éxito: contador a 0 y sin bloqueo. */
export function successReset(): BrokerFailureState {
  return { failedAttempts: 0, lockedUntil: null };
}
