// =============================================================================
// _shared/tokenCache.ts (PAY-12, ADR-287): caché por instancia de los tokens
// OAuth de los proveedores de cobro (Getnet, Nave), como la de MODO.
// Lógica pura (sin Deno.* ni imports de URL) para que la prueben los tests de
// Vitest (tests/unit/tokenCache.test.ts).
//
// La clave lleva el ambiente, el client_id y un hash del client_secret (nunca
// el secreto en claro): otro negocio con el mismo client_id y otro secreto no
// reusa un token ajeno, y rotar el secreto invalida la entrada vieja. Ante un
// 401 del proveedor la Edge borra la entrada y pide un token nuevo una vez.
// =============================================================================

export type CachedToken<T = Record<string, never>> = { token: string; exp: number; meta: T };

/** Tope cuando el proveedor no informa expires_in (y techo general). */
export const TOKEN_TTL_DEFAULT_MS = 10 * 60_000;
/** Margen: el token se renueva este tiempo antes del vencimiento informado. */
export const TOKEN_RENEW_MARGIN_MS = 60_000;

/** FNV-1a de 32 bits en hex (no criptográfico: sólo separa entradas de caché). */
function fnv1a(s: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Hash corto de un secreto para usarlo dentro de una clave de caché. */
export function secretFingerprint(secret: string): string {
  return `${fnv1a(secret, 0x811c9dc5)}${fnv1a(secret, 0x2166136b)}${secret.length.toString(16)}`;
}

/** Clave de caché: partes públicas en claro + huella del secreto. */
export function credentialCacheKey(parts: (string | null | undefined)[], secret: string): string {
  return [...parts.map((p) => p ?? ""), secretFingerprint(secret)].join("|");
}

/** Vencimiento a partir del expires_in (segundos) del proveedor. */
export function tokenExpiry(now: number, expiresInSeconds?: unknown): number {
  const s = Number(expiresInSeconds);
  const ttl = Number.isFinite(s) && s > 0 ? Math.max(0, s * 1000 - TOKEN_RENEW_MARGIN_MS) : TOKEN_TTL_DEFAULT_MS;
  return now + Math.min(ttl, 24 * 3600_000);
}

export class TokenCache<T = Record<string, never>> {
  private readonly map = new Map<string, CachedToken<T>>();
  constructor(readonly now: () => number = Date.now) {}

  get(key: string): CachedToken<T> | null {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (hit.exp <= this.now()) {
      this.map.delete(key);
      return null;
    }
    return hit;
  }

  set(key: string, token: string, exp: number, meta: T): void {
    this.map.set(key, { token, exp, meta });
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }
}
