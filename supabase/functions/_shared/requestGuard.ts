// =============================================================================
// _shared/requestGuard.ts (F1.5 · ADR-098)
//
// Barreras baratas para las Edge Functions PÚBLICAS (verify_jwt = false, lista
// en supabase/config.toml y scripts/deploy-check.mjs):
//
//   • readJsonLimited: lee el cuerpo con tope de bytes (por Content-Length y
//     contando lo leído, para cuerpos chunked) y lo parsea. Lanza
//     BodyTooLargeError o el SyntaxError de JSON.parse: los llamadores ya
//     envuelven `req.json()` en try/catch, así que se reemplaza 1 a 1.
//   • createIpLimiter: ventana fija por clave (IP) EN MEMORIA DEL ISOLATE. Es
//     best-effort (cada isolate cuenta por separado y se reinicia en frío): la
//     barrera real sigue siendo la propia validación de cada función (monto
//     fijado por el servidor, re-consulta al proveedor, límite por email en la
//     base). Sirve para frenar ráfagas desde una misma IP.
//
// Puro (sin Deno.*): lo usan las Edge y los tests de Vitest.
// =============================================================================

/** 64 KB: holgado para cualquier notificación de procesador o checkout. */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

export class BodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`body_too_large: más de ${maxBytes} bytes`);
    this.name = "BodyTooLargeError";
  }
}

export async function readTextLimited(req: Request, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError(maxBytes);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

// deno-lint-ignore no-explicit-any
export async function readJsonLimited<T = any>(req: Request, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<T> {
  return JSON.parse(await readTextLimited(req, maxBytes)) as T;
}

/**
 * IP del cliente según Cloudflare (SEC-51, ADR-216): `cf-connecting-ip`, que el
 * gateway de Supabase fija con la IP que abrió la conexión (un solo valor).
 * Nunca `x-forwarded-for` ni `x-real-ip`: el primero llega a la Edge tal cual lo
 * mandó quien llama y del segundo no hay garantía documentada.
 */
export function trustedClientIp(headers: Headers): string | null {
  const v = headers.get("cf-connecting-ip")?.trim();
  return v && v.length <= 64 && !v.includes(",") ? v : null;
}

/** Clave de `clientIp` sin cabecera confiable; los limitadores no la cuentan. */
export const UNKNOWN_IP = "unknown";

/** IP del cliente para límites y hashes; `UNKNOWN_IP` si no hay cabecera confiable. */
export function clientIp(req: Request): string {
  return trustedClientIp(req.headers) ?? UNKNOWN_IP;
}

export interface IpLimiter {
  /** true = se permite; false = pasó el límite en la ventana actual. */
  hit(key: string, nowMs?: number): boolean;
}

export function createIpLimiter(limit: number, windowMs: number, maxKeys = 5_000): IpLimiter {
  const hits = new Map<string, { start: number; count: number }>();
  return {
    hit(key, nowMs = Date.now()) {
      // SEC-51: sin IP confiable no hay tope por IP (un bucket compartido por
      // todos frenaría webhooks legítimos); quedan los límites por clave/token.
      if (key === UNKNOWN_IP) return true;
      const cur = hits.get(key);
      if (!cur || nowMs - cur.start >= windowMs) {
        // Tope de memoria: si se llena, se descartan las ventanas vencidas y,
        // si no alcanza, todo (best-effort, nunca crece sin límite).
        if (!cur && hits.size >= maxKeys) {
          for (const [k, v] of hits) if (nowMs - v.start >= windowMs) hits.delete(k);
          if (hits.size >= maxKeys) hits.clear();
        }
        hits.set(key, { start: nowMs, count: 1 });
        return true;
      }
      cur.count += 1;
      return cur.count <= limit;
    },
  };
}

// -----------------------------------------------------------------------------
// SEC-32 (ADR-200): umbral y reacción por tipo de Edge pública.
//
//   webhook        120/min · al pasarse responde 200 SIN procesar: el
//                  proveedor no reintenta en loop y no se dispara la
//                  re-consulta saliente con la credencial del negocio.
//   oauthCallback   20/min · 429 (lo llama el front tras el redirect).
//   tokenBroker     30/min · 429 (servidor a servidor, con su clave).
//
// Ventana fija de 60 s, en memoria por isolate (best-effort, ver arriba).
// -----------------------------------------------------------------------------
export const IP_LIMIT_WINDOW_MS = 60_000;

export const IP_LIMITS = {
  webhook: 120,
  oauthCallback: 20,
  tokenBroker: 30,
} as const;

export type IpLimitKind = keyof typeof IP_LIMITS;

/** "ignore" = 200 sin procesar (webhooks); "reject" = 429. */
export type IpLimitAction = "ignore" | "reject";

export function ipLimitAction(kind: IpLimitKind): IpLimitAction {
  return kind === "webhook" ? "ignore" : "reject";
}

/** Código corto para el log / webhook_events cuando se corta por IP. */
export const IP_RATE_LIMITED_NOTE = "ip_rate_limited";
