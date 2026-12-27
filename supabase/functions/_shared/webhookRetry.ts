// =============================================================================
// _shared/webhookRetry.ts (PAY-29, ADR-225)
//
// Respuesta "reintentá" de los webhooks de Getnet, Payway y Mobbex ante fallas
// TRANSITORIAS (el proveedor respondió 5xx / 429 / 408, la red falló o la
// re-consulta venció, o la base falló): 503 con Retry-After, para que el
// proveedor reintente el aviso en vez de que el cobro dependa sólo del poll
// del POS. Los casos permanentes (token `t` inválido, aviso forjado, intent
// desconocido, 4xx del proveedor, sin credencial) siguen en 200. Mismo
// criterio que mp_webhook (PAY-27, ADR-188) y nave_webhook.
//
// Sin imports de URL ni Deno.*: lo importan los handlers testeados con Vitest.
// =============================================================================

/** Tope de cada re-consulta al proveedor dentro del webhook. */
export const WEBHOOK_PROVIDER_TIMEOUT_MS = 6000;

/** HTTP del proveedor que vale la pena reintentar (0 = sin respuesta / red). */
export function isTransientHttp(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

/** 503 con Retry-After. `body` respeta el formato de cada webhook. */
export function retryLater(body: "text" | "json" = "text"): Response {
  return body === "json"
    ? new Response(JSON.stringify({ ok: false, retry: true }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Retry-After": "60" },
    })
    : new Response("retry", { status: 503, headers: { "Retry-After": "60" } });
}

/** fetch con tope: un proveedor colgado da AbortError (= red, transitorio). */
export function withTimeout(
  fetchImpl: (input: string, init: RequestInit) => Promise<Response>,
  ms: number,
): (input: string, init?: RequestInit) => Promise<Response> {
  return (input, init) => {
    const timeout = AbortSignal.timeout(ms);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetchImpl(input, { ...(init ?? {}), signal });
  };
}
