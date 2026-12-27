// =============================================================================
// Cifrado de secretos en reposo (SEC-35 · ADR-206). AES-256-GCM con WebCrypto
// (Deno y Node 18+, sin dependencias).
//
// Formato sellado: "enc:v1:<iv_b64url>:<ct_b64url>"
//   * iv: 12 bytes aleatorios por valor.
//   * ct: cifrado || tag de 16 bytes (lo que devuelve WebCrypto).
//   * sin AAD en v1 (ver ADR-206: el valor no queda atado a la fila).
//
// La clave es el secret de Edge SECRETS_ENC_KEY: 32 bytes en base64 (generar
// con `openssl rand -base64 32`). Nunca llega a la base ni al front.
//
// Compatibilidad (la aceptación de SEC-35):
//   * open() acepta texto plano heredado: si el valor no empieza con
//     "enc:v1:" lo devuelve tal cual. Los lectores leen los dos formatos.
//   * Sin SECRETS_ENC_KEY los escritores guardan en claro (como siempre) y
//     avisan una vez por isolate con console.warn. Ningún cambio de
//     comportamiento sin la clave.
//   * Un valor sellado sin clave, con otra clave o alterado LANZA
//     SecretBoxError (nunca se usa el texto sellado como si fuera el secreto).
//
// Secretos jsonb (payment_secrets, platform_secrets, shipping_secrets,
// credenciales de delivery): se sella CADA VALOR string de las claves
// sensibles, no el JSON entero. Así la base sigue viendo el mismo objeto:
// `secrets ->> 'access_token' <> ''`, `jsonb_object_keys`, la búsqueda por
// `secrets->>merchant_id` / `mp_user_id`, `device_serials` y los merges
// parciales (`{...prev, ...patch}`) siguen andando. Ver sealFields().
//
// Las funciones puras no usan Deno: las importa Vitest.
// =============================================================================

export const SEALED_PREFIX = "enc:v1:";
export const SECRETS_ENC_KEY_ENV = "SECRETS_ENC_KEY";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export type SecretBoxErrorCode =
  | "invalid_key"
  | "missing_key"
  | "invalid_format"
  | "decrypt_failed";

/** Error sin el valor: nunca lleva el texto (ni sellado ni en claro). */
export class SecretBoxError extends Error {
  readonly code: SecretBoxErrorCode;
  constructor(code: SecretBoxErrorCode, detail?: string) {
    const msg: Record<SecretBoxErrorCode, string> = {
      invalid_key:
        "SECRETS_ENC_KEY inválida: tienen que ser 32 bytes en base64",
      missing_key:
        "hay un secreto sellado (enc:v1) y falta SECRETS_ENC_KEY en los secrets de Edge",
      invalid_format:
        "secreto sellado con formato inválido (se esperaba enc:v1:<iv>:<ct>)",
      decrypt_failed:
        "no se pudo abrir el secreto sellado: clave errónea o dato alterado",
    };
    super(detail ? `${msg[code]} (${detail})` : msg[code]);
    this.name = "SecretBoxError";
    this.code = code;
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// ── base64 / base64url ──────────────────────────────────────────────────────

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toB64url(bytes: Uint8Array): string {
  return bytesToB64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export function fromB64url(s: string): Uint8Array {
  if (!B64URL_RE.test(s) || s.length % 4 === 1)
    throw new SecretBoxError("invalid_format");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return b64ToBytes(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

// ── clave ───────────────────────────────────────────────────────────────────

/** Importa la clave (32 bytes en base64 estándar o base64url). */
export async function importSecretKey(keyB64: string): Promise<CryptoKey> {
  const clean = String(keyB64 ?? "").replace(/\s+/g, "");
  let raw: Uint8Array;
  try {
    raw = b64ToBytes(clean.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    throw new SecretBoxError("invalid_key");
  }
  if (raw.length !== KEY_BYTES)
    throw new SecretBoxError("invalid_key", `${raw.length} bytes`);
  return await crypto.subtle.importKey(
    "raw",
    raw as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

type KeyInput = CryptoKey | string;
const asKey = (k: KeyInput): Promise<CryptoKey> =>
  typeof k === "string" ? importSecretKey(k) : Promise.resolve(k);

// ── valor ───────────────────────────────────────────────────────────────────

/** ¿El valor ya está sellado con este formato? */
export function isSealed(v: unknown): v is string {
  return typeof v === "string" && v.startsWith(SEALED_PREFIX);
}

/**
 * Sella un string. `opts.iv` sólo para vectores de prueba: en producción el
 * IV es aleatorio por valor (repetirlo con la misma clave rompe GCM).
 */
export async function seal(
  plain: string,
  key: KeyInput,
  opts: { iv?: Uint8Array } = {},
): Promise<string> {
  if (typeof plain !== "string")
    throw new TypeError("seal: se esperaba un string");
  const k = await asKey(key);
  const iv = opts.iv ?? crypto.getRandomValues(new Uint8Array(IV_BYTES));
  if (iv.length !== IV_BYTES)
    throw new TypeError("seal: el IV tiene que ser de 12 bytes");
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      k,
      enc.encode(plain) as BufferSource,
    ),
  );
  return `${SEALED_PREFIX}${toB64url(iv)}:${toB64url(ct)}`;
}

/** Partes de un valor sellado; lanza invalid_format si no cierra. */
export function parseSealed(value: string): { iv: Uint8Array; ct: Uint8Array } {
  if (!isSealed(value)) throw new SecretBoxError("invalid_format");
  const parts = value.slice(SEALED_PREFIX.length).split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1])
    throw new SecretBoxError("invalid_format");
  const iv = fromB64url(parts[0]);
  const ct = fromB64url(parts[1]);
  if (iv.length !== IV_BYTES || ct.length < TAG_BYTES)
    throw new SecretBoxError("invalid_format");
  return { iv, ct };
}

/**
 * Abre un valor. Texto plano heredado (sin "enc:v1:") → tal cual, aunque no
 * haya clave. Sellado sin clave → missing_key; clave errónea o alterado →
 * decrypt_failed; prefijo con formato roto → invalid_format.
 */
export async function open(
  value: string,
  key: KeyInput | null | undefined,
): Promise<string> {
  if (!isSealed(value)) return value;
  const { iv, ct } = parseSealed(value);
  if (!key) throw new SecretBoxError("missing_key");
  const k = await asKey(key);
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      k,
      ct as BufferSource,
    );
    return dec.decode(pt);
  } catch {
    throw new SecretBoxError("decrypt_failed");
  }
}

// ── objetos jsonb ───────────────────────────────────────────────────────────

/**
 * Claves que se sellan en los objetos de secretos (payment_secrets,
 * platform_secrets). Lo demás queda en claro porque la base o la UI lo leen:
 * `merchant_id`, `mp_user_id`, `device_serials`, `point_pos_ids`, `client_id`,
 * `public_key`, `expires_at`, `via`, `environment`, URLs, montos, etc.
 */
const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|api_?key|private_?key|_pass$|^pass$|^pin$)/i;

export function isSensitiveKey(k: string): boolean {
  return SENSITIVE_KEY_RE.test(k);
}

export type Secrets = Record<string, unknown>;
export type SealScope = "sensitive" | "all";

/**
 * Sella los valores string no vacíos (y no sellados) de primer nivel:
 * `scope: "sensitive"` (default) sólo las claves de isSensitiveKey();
 * `scope: "all"` todas (tablas donde todo es secreto, p. ej. shipping_secrets).
 * Números, booleanos, arrays y objetos anidados quedan como están.
 */
export async function sealFields<T extends Secrets>(
  obj: T,
  key: KeyInput,
  scope: SealScope = "sensitive",
): Promise<T> {
  const k = await asKey(key);
  const out: Secrets = { ...obj };
  for (const [name, v] of Object.entries(obj)) {
    if (typeof v !== "string" || v === "" || isSealed(v)) continue;
    if (scope === "sensitive" && !isSensitiveKey(name)) continue;
    out[name] = await seal(v, k);
  }
  return out as T;
}

/** Abre todo valor string sellado de primer nivel (cualquier clave). */
export async function openFields<T extends Secrets>(
  obj: T,
  key: KeyInput | null | undefined,
): Promise<T> {
  let out: Secrets | null = null;
  let k: CryptoKey | null = null;
  for (const [name, v] of Object.entries(obj)) {
    if (!isSealed(v)) continue;
    if (!key) throw new SecretBoxError("missing_key", name);
    k ??= await asKey(key);
    out ??= { ...obj };
    out[name] = await open(v, k);
  }
  return (out ?? obj) as T;
}

// ── caja ligada a una clave (o a ninguna) ───────────────────────────────────

export interface SecretBox {
  /** true si hay clave: los escritores sellan. */
  readonly enabled: boolean;
  sealValue(v: string): Promise<string>;
  sealValue(v: string | null | undefined): Promise<string | null | undefined>;
  openValue(v: string): Promise<string>;
  openValue(v: string | null | undefined): Promise<string | null | undefined>;
  sealFields<T extends Secrets>(obj: T, scope?: SealScope): Promise<T>;
  sealFields<T extends Secrets>(
    obj: T | null | undefined,
    scope?: SealScope,
  ): Promise<T | null | undefined>;
  openFields<T extends Secrets>(obj: T): Promise<T>;
  openFields<T extends Secrets>(
    obj: T | null | undefined,
  ): Promise<T | null | undefined>;
}

/**
 * Caja con una clave en base64 (o sin clave). Sin clave: seal* devuelve el
 * valor en claro y llama a `onPlainWrite` una sola vez (warn por isolate);
 * open* acepta texto plano y lanza missing_key ante un valor sellado.
 */
export function createSecretBox(
  keyB64: string | null | undefined,
  opts: { onPlainWrite?: () => void } = {},
): SecretBox {
  const raw = String(keyB64 ?? "").trim();
  const keyP: Promise<CryptoKey> | null = raw ? importSecretKey(raw) : null;
  // Evita un unhandled rejection si la clave es inválida y nadie la usa todavía.
  keyP?.catch(() => null);
  let warned = false;
  const plainWrite = () => {
    if (warned) return;
    warned = true;
    opts.onPlainWrite?.();
  };
  const box = {
    enabled: keyP !== null,
    async sealValue(v: string | null | undefined) {
      if (typeof v !== "string" || v === "" || isSealed(v)) return v;
      if (!keyP) {
        plainWrite();
        return v;
      }
      return await seal(v, await keyP);
    },
    async openValue(v: string | null | undefined) {
      if (!isSealed(v)) return v;
      return await open(v, keyP ? await keyP : null);
    },
    async sealFields<T extends Secrets>(
      obj: T | null | undefined,
      scope: SealScope = "sensitive",
    ) {
      if (!obj || typeof obj !== "object") return obj;
      if (!keyP) {
        if (
          Object.entries(obj).some(
            ([n, v]) =>
              typeof v === "string" &&
              v !== "" &&
              (scope === "all" || isSensitiveKey(n)),
          )
        ) {
          plainWrite();
        }
        return obj;
      }
      return await sealFields(obj, await keyP, scope);
    },
    async openFields<T extends Secrets>(obj: T | null | undefined) {
      if (!obj || typeof obj !== "object") return obj;
      if (!Object.values(obj).some(isSealed)) return obj;
      return await openFields(obj, keyP ? await keyP : null);
    },
  };
  return box as SecretBox;
}

// ── caja del isolate (Edge) ─────────────────────────────────────────────────

let isolateBox: SecretBox | null = null;

function envKey(): string | null {
  const g = globalThis as {
    Deno?: { env?: { get(k: string): string | undefined } };
  };
  try {
    return g.Deno?.env?.get(SECRETS_ENC_KEY_ENV) ?? null;
  } catch {
    return null;
  }
}

/** Caja con SECRETS_ENC_KEY de los secrets de Edge (memo por isolate). */
export function secretBox(): SecretBox {
  isolateBox ??= createSecretBox(envKey(), {
    onPlainWrite: () =>
      console.warn(
        JSON.stringify({
          evt: "secrets_enc_key_missing",
          msg: "SECRETS_ENC_KEY no configurada: el secreto se guarda en claro (ADR-206)",
        }),
      ),
  });
  return isolateBox;
}

/** Sólo tests: reinicia la caja del isolate. */
export function __resetSecretBoxForTests(): void {
  isolateBox = null;
}

// Atajos para los lectores / escritores de Edge (usan la caja del isolate).
export function sealSecret(v: string): Promise<string>;
export function sealSecret(
  v: string | null | undefined,
): Promise<string | null | undefined>;
export function sealSecret(v: string | null | undefined) {
  return secretBox().sealValue(v);
}
export function openSecret(v: string): Promise<string>;
export function openSecret(
  v: string | null | undefined,
): Promise<string | null | undefined>;
export function openSecret(v: string | null | undefined) {
  return secretBox().openValue(v);
}
export const sealSecrets = <T extends Secrets>(
  obj: T | null | undefined,
  scope: SealScope = "sensitive",
) => secretBox().sealFields(obj, scope);
export const openSecrets = <T extends Secrets>(obj: T | null | undefined) =>
  secretBox().openFields(obj);

/**
 * `secrets` abierto de una fila leída con `.select("secrets")` (null si no hay
 * fila o no hay objeto). Para los lectores de platform_secrets.
 */
export async function openRowSecrets(row: unknown): Promise<Secrets | null> {
  const s = (row as { secrets?: unknown } | null | undefined)?.secrets;
  if (!s || typeof s !== "object" || Array.isArray(s)) return null;
  return (await openSecrets(s as Secrets)) ?? null;
}
