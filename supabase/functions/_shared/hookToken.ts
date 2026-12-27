// =============================================================================
// _shared/hookToken.ts (SEC-29 · ADR-199)
//
// Token HMAC por recurso en las URLs de notificación de los proveedores que NO
// firman sus webhooks (Ualá Bis, Talo, Viumi). Los webhooks nunca confiaron en
// el cuerpo (re-consultan con la credencial del negocio), pero cada POST
// anónimo con un `?intent=` válido disparaba esa consulta saliente: consumía
// el rate limit del proveedor a nombre del comercio y llenaba webhook_events.
// Ahora la Edge que crea el cobro agrega `&t=<token>` a la URL y el webhook
// sólo re-consulta si el token verifica.
//
//   * token = base64url(HMAC-SHA256(secreto, id)) truncado a 22 caracteres
//     (132 bits). El id es el del intent (o el de la devolución en Ualá).
//   * secreto = HOOK_URL_SECRET si está; si no, HKDF-SHA256 de
//     SUPABASE_SERVICE_ROLE_KEY con info "hook-url-v1" (no hace falta un
//     secret nuevo). Rotar la service role key invalida los tokens de los
//     cobros en curso: el POS (poll) y el cron de cobros en espera son el
//     respaldo.
//   * verify compara en tiempo constante.
//   * decideHookToken (pura): token ok → "ok"; token presente e inválido →
//     "bad_token" siempre; sin token → "legacy" sólo si el recurso es anterior
//     a HOOK_TOKEN_SINCE, si no "bad_token".
//
// WebCrypto: corre igual en Deno (Edge) y en Node (tests/unit/hookToken.test.ts).
// =============================================================================
import { timingSafeEqualStr } from "./deliveryChannels/signature.ts";

export const HOOK_TOKEN_LEN = 22;
export const HOOK_TOKEN_INFO = "hook-url-v1";
/**
 * Transición: los cobros creados antes de este deploy tienen una URL sin `t`.
 * Se aceptan sin token si su created_at es anterior a esta fecha. Los cobros
 * viven minutos/horas. La fecha da margen para desplegar las Edges de
 * creación antes del corte (un cobro nuevo sin `t` creado por una Edge vieja
 * se sigue aceptando hasta acá). Pasados 7 días del corte (2027-01-10) se puede quitar la
 * excepción (borrar el camino "legacy" de decideHookToken).
 */
export const HOOK_TOKEN_SINCE = "2027-01-03T03:00:00Z";

const enc = new TextEncoder();
const TOKEN_RE = /^[A-Za-z0-9_-]+$/;

export interface HookSecretEnv {
  HOOK_URL_SECRET?: string | null;
  SUPABASE_SERVICE_ROLE_KEY?: string | null;
}

/** Bytes de la clave HMAC: HOOK_URL_SECRET o HKDF de la service role key. */
export async function resolveHookSecret(env: HookSecretEnv): Promise<Uint8Array> {
  const explicit = (env.HOOK_URL_SECRET ?? "").trim();
  if (explicit) return enc.encode(explicit);
  const srk = (env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
  if (!srk) throw new Error("hook_secret_missing");
  const base = await crypto.subtle.importKey("raw", enc.encode(srk), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(HOOK_TOKEN_INFO) },
    base,
    256,
  );
  return new Uint8Array(bits);
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let envSecret: Promise<Uint8Array> | null = null;
function secretFromEnv(): Promise<Uint8Array> {
  if (!envSecret) {
    const env = (globalThis as { Deno?: { env: { get(k: string): string | undefined } } }).Deno?.env;
    envSecret = resolveHookSecret({
      HOOK_URL_SECRET: env?.get("HOOK_URL_SECRET"),
      SUPABASE_SERVICE_ROLE_KEY: env?.get("SUPABASE_SERVICE_ROLE_KEY"),
    });
    envSecret.catch(() => {
      envSecret = null;
    });
  }
  return envSecret;
}

/** Token de la URL de notificación del recurso `id` (intent o devolución). */
export async function signHookToken(id: string, secret?: Uint8Array): Promise<string> {
  const keyBytes = secret ?? (await secretFromEnv());
  const key = await crypto.subtle.importKey("raw", keyBytes as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(id)));
  return base64url(mac).slice(0, HOOK_TOKEN_LEN);
}

/** true si `token` es el de `id`. Vacío, largo distinto o caracteres raros → false. */
export async function verifyHookToken(
  id: string,
  token: string | null | undefined,
  secret?: Uint8Array,
): Promise<boolean> {
  if (!id || !token || token.length !== HOOK_TOKEN_LEN || !TOKEN_RE.test(token)) return false;
  const expected = await signHookToken(id, secret);
  return timingSafeEqualStr(expected, token);
}

export type HookTokenDecision = "ok" | "legacy" | "bad_token";

/**
 * Decisión del webhook (pura). `token` = el `t` de la query (null/"" si no
 * vino), `tokenValid` = resultado de verifyHookToken, `createdAt` = del
 * recurso. "ok" y "legacy" procesan; "bad_token" responde 200 vacío sin
 * re-consultar al proveedor.
 */
export function decideHookToken(input: {
  token: string | null | undefined;
  tokenValid: boolean;
  createdAt: string | null | undefined;
  since?: string;
}): HookTokenDecision {
  if (input.token) return input.tokenValid ? "ok" : "bad_token";
  const created = Date.parse(String(input.createdAt ?? ""));
  const since = Date.parse(input.since ?? HOOK_TOKEN_SINCE);
  if (Number.isFinite(created) && Number.isFinite(since) && created < since) return "legacy";
  return "bad_token";
}

/** verify + decide para el webhook (`t` de la query y created_at del recurso). */
export async function checkHookToken(
  id: string,
  token: string | null | undefined,
  createdAt: string | null | undefined,
  secret?: Uint8Array,
): Promise<HookTokenDecision> {
  const tokenValid = token ? await verifyHookToken(id, token, secret) : false;
  return decideHookToken({ token, tokenValid, createdAt });
}

/** URL de notificación con el token: agrega `t` con `?` o `&` según haga falta. */
export async function withHookToken(url: string, id: string, secret?: Uint8Array): Promise<string> {
  const t = await signHookToken(id, secret);
  return `${url}${url.includes("?") ? "&" : "?"}t=${t}`;
}
