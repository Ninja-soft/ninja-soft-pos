// =============================================================================
// MODO · cliente HTTP único (PAY-02) para `modo_create_qr` y `modo_webhook`.
// Arma los pedidos con _shared/modo.ts (puro) y hace la I/O con el `fetch` que
// le pasan (en tests, uno falso). Sin imports de URL ni Deno.*.
//
// Token de /middleman/token cacheado por instancia (ADR-048, "QR más rápido"):
// clave ambiente + usuario + contraseña; vence con el `exp` del JWT (techo de
// 10 min). Un 401/403 de MODO invalida el token cacheado.
// =============================================================================
import {
  buildPaymentIntention,
  buildTokenRequest,
  modoAuthHeaders,
  type ModoCredentials,
  type ModoHttpRequest,
  parseTokenResponse,
} from "./modo.ts";

export type ModoFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Tope del token y de la consulta (la creación no se corta). */
export const MODO_TIMEOUT_MS = 8000;

/** Error de MODO: `unreachable` (red/timeout), `http` (no-2xx), `no_token`. */
export class ModoApiError extends Error {
  constructor(
    readonly kind: "unreachable" | "http" | "no_token",
    readonly status: number | null,
    readonly detail: string,
  ) {
    super(`modo_${kind}${status ? ` ${status}` : ""}: ${detail}`);
  }
}

export interface ModoClientOptions {
  fetch: ModoFetch;
  timeoutMs?: number;
  /** Caché de tokens (por defecto, la de la instancia). */
  cache?: Map<string, { token: string; exp: number }>;
  now?: () => number;
}

const instanceCache = new Map<string, { token: string; exp: number }>();

export interface ModoClient {
  /** Token vigente (de la caché si hay). `cached` = no hizo la ronda. */
  token(): Promise<{ token: string; cached: boolean }>;
  /** Borra el token cacheado (tras un 401/403). */
  invalidate(): void;
  /** POST /ecommerce/payment-intention → Response cruda (el caller la lee). */
  createIntention(input: Parameters<typeof buildPaymentIntention>[0]): Promise<Response>;
  /** GET /ecommerce/payment-intention/{id} → Response cruda. */
  getIntention(modoIntentId: string): Promise<Response>;
}

export function createModoClient(base: string, creds: ModoCredentials, opts: ModoClientOptions): ModoClient {
  const cache = opts.cache ?? instanceCache;
  const now = opts.now ?? Date.now;
  const ms = opts.timeoutMs ?? MODO_TIMEOUT_MS;
  // Clave con la contraseña (sólo en memoria): otro negocio con el mismo
  // usuario y otra contraseña no reusa un token ajeno.
  const key = `${base}|${creds.username}|${creds.password}`;

  // `timeout: false` en la creación: cortar un POST que MODO pudo haber
  // procesado dejaría una intención pagable con el intent local rechazado.
  const send = async (req: ModoHttpRequest, timeout = true): Promise<Response> => {
    const ctrl = new AbortController();
    const timer = timeout ? setTimeout(() => ctrl.abort(), ms) : undefined;
    try {
      return await opts.fetch(req.url, {
        method: req.method,
        headers: req.headers,
        ...(req.body !== undefined ? { body: req.body } : {}),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new ModoApiError("unreachable", null, String(e).slice(0, 200));
    } finally {
      clearTimeout(timer);
    }
  };

  const client: ModoClient = {
    async token() {
      const hit = cache.get(key);
      if (hit && hit.exp > now()) return { token: hit.token, cached: true };
      const res = await send(buildTokenRequest(base, creds));
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 300);
        throw new ModoApiError("http", res.status, detail);
      }
      const tok = parseTokenResponse(await res.json().catch(() => null), now());
      if (!tok) throw new ModoApiError("no_token", null, "MODO no devolvió accessToken");
      cache.set(key, { token: tok.token, exp: tok.expiresAt });
      return { token: tok.token, cached: false };
    },
    invalidate() {
      cache.delete(key);
    },
    async createIntention(input) {
      const { token } = await client.token();
      const res = await send({
        url: `${base}/ecommerce/payment-intention`,
        method: "POST",
        headers: modoAuthHeaders(token),
        body: JSON.stringify(buildPaymentIntention(input)),
      }, false);
      if (res.status === 401 || res.status === 403) client.invalidate();
      return res;
    },
    async getIntention(modoIntentId) {
      const { token } = await client.token();
      const res = await send({
        url: `${base}/ecommerce/payment-intention/${encodeURIComponent(modoIntentId)}`,
        method: "GET",
        headers: modoAuthHeaders(token),
      });
      if (res.status === 401 || res.status === 403) client.invalidate();
      return res;
    },
  };
  return client;
}
