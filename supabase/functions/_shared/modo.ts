// =============================================================================
// MODO · lógica pura compartida por `modo_create_qr` (create/status) y
// `modo_webhook` (vía _shared/modoWebhookHandler.ts). Sin imports ni Deno.*:
// corre igual en Deno (Edge) y en Node (tests/unit/modo.test.ts + fixtures
// tests/fixtures/payments/modo/). La I/O (token cacheado, GET/POST) vive en
// _shared/modo_server.ts.
//
// PAY-02 · DIALECTO REAL, el del SDK del plugin oficial de WooCommerce
// "paga-con-modo" v1.1.0 (Ecomerciar\MODO\Sdk\MODOSdk + Orders\Webhooks):
//   * Token:  POST {base}/middleman/token  {username, password} → {accessToken}
//             (JWT; vence en su claim `exp`). Se manda "Bearer <jwt>".
//   * Crear:  POST {base}/ecommerce/payment-intention
//             {productName, price, quantity, terminalId:'123', storeId?,
//              externalIntentionId, currency:'ARS'} → {status:'CREATED', id, qr, deeplink}
//   * Estado: GET  {base}/ecommerce/payment-intention/{id} → {status}
//             (CREATED · ACCEPTED · REJECTED · CANCELLED).
//   * Aviso:  callback account-level (PATCH {base}/middleman/ {callbackUrl})
//             con {id, external_intention_id, status: ACCEPTED|REJECTED|CANCELLED}.
//             El plugin re-consulta GET …/{id} y sólo aplica ese estado.
// Bases: producción https://merchants.playdigital.com.ar/merchants · preprod
// https://merchants.preprod.playdigital.com.ar/merchants.
//
// Regla conservadora: sólo se acredita con ACCEPTED re-consultado y `price`
// igual al monto del intent (tolerancia 0,01, comparado en centavos). Un
// campo que el SDK no garantiza (p. ej. el monto en el GET) si falta NO
// acredita: el intent queda pending.
// =============================================================================

export const MODO_BASE_PROD = "https://merchants.playdigital.com.ar/merchants";
export const MODO_BASE_PREPROD = "https://merchants.preprod.playdigital.com.ar/merchants";
/** Techo del token cacheado (aunque el JWT dure más). */
export const MODO_TOKEN_TTL_MS = 10 * 60 * 1000;
/** Margen antes del vencimiento del JWT. */
export const MODO_TOKEN_MARGIN_MS = 60 * 1000;

export interface ModoBaseEnv {
  /** Override de producción (env MODO_API_BASE). */
  prod?: string | null;
  /** Override de preprod (env MODO_API_BASE_PREPROD). */
  preprod?: string | null;
}

/** Base de la API según el switch Sandbox del medio (overrides por env). */
export function modoBase(sandbox: boolean | null | undefined, env: ModoBaseEnv = {}): string {
  const base = sandbox ? env.preprod || MODO_BASE_PREPROD : env.prod || MODO_BASE_PROD;
  return base.replace(/\/+$/, "");
}

export interface ModoSecretsRaw {
  username?: string;
  password?: string;
  /** Keys históricas, previas al dialecto real. */
  client_id?: string;
  client_secret?: string;
  store_id?: string;
  processor_code?: string;
}

export interface ModoCredentials {
  username: string;
  password: string;
  storeId: string | null;
}

/** Credencial del comercio (keys nuevas o históricas). null si falta algo. */
export function modoCredentials(sec: ModoSecretsRaw | null | undefined): ModoCredentials | null {
  const username = sec?.username || sec?.client_id || "";
  const password = sec?.password || sec?.client_secret || "";
  if (!username || !password) return null;
  return { username, password, storeId: sec?.store_id || null };
}

export interface ModoHttpRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

/** POST {base}/middleman/token con {username, password}. */
export function buildTokenRequest(base: string, creds: Pick<ModoCredentials, "username" | "password">): ModoHttpRequest {
  return {
    url: `${base}/middleman/token`,
    method: "POST",
    headers: { "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({ username: creds.username, password: creds.password }),
  };
}

function jwtExpMs(jwt: string): number | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    const exp = Number(payload.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export interface ModoToken {
  /** JWT sin el prefijo "Bearer ". */
  token: string;
  /** Hasta cuándo se usa desde la caché (ms epoch). */
  expiresAt: number;
}

/**
 * Lee la respuesta de /middleman/token. Vencimiento: `exp` del JWT (como el
 * SDK) menos un minuto, con techo de MODO_TOKEN_TTL_MS. null sin accessToken.
 */
export function parseTokenResponse(body: unknown, now: number = Date.now()): ModoToken | null {
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const raw = typeof o.accessToken === "string" ? o.accessToken.trim() : "";
  const token = raw.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const cap = now + MODO_TOKEN_TTL_MS;
  const exp = jwtExpMs(token);
  // Piso de 5 s: un JWT por vencer igual sirve para las llamadas de este pedido.
  const expiresAt = exp == null ? cap : Math.min(cap, Math.max(now + 5000, exp - MODO_TOKEN_MARGIN_MS));
  return { token, expiresAt };
}

export function modoAuthHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    accept: "application/json",
  };
}

export interface ModoPaymentIntentionBody {
  productName: string;
  price: number;
  quantity: 1;
  terminalId: string;
  storeId?: string;
  externalIntentionId: string;
  currency: "ARS";
}

/** Body de POST {base}/ecommerce/payment-intention (externalIntentionId = intent). */
export function buildPaymentIntention(input: {
  intentId: string;
  amount: number;
  title?: string | null;
  storeId?: string | null;
}): ModoPaymentIntentionBody {
  return {
    productName: String(input.title ?? "Venta NinjaPos").slice(0, 120),
    price: Math.round(input.amount * 100) / 100,
    quantity: 1,
    // El plugin oficial manda un terminalId fijo para e-commerce.
    terminalId: "123",
    ...(input.storeId ? { storeId: input.storeId } : {}),
    externalIntentionId: input.intentId,
    currency: "ARS",
  };
}

export interface ModoCreatedIntention {
  id: string;
  /** Lo que el POS muestra como QR: deeplink (abre la app) o el qr. */
  initPoint: string;
}

/**
 * Respuesta de la creación. `error`: `not_created` (status ≠ CREATED o sin
 * id) o `no_checkout` (sin deeplink ni qr).
 */
export function parseCreatedIntention(
  body: unknown,
): { ok: true; intention: ModoCreatedIntention } | { ok: false; error: "not_created" | "no_checkout" } {
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const id = o.id == null ? "" : String(o.id);
  if (String(o.status ?? "").toUpperCase() !== "CREATED" || !id) return { ok: false, error: "not_created" };
  const initPoint = String(o.deeplink || o.qr || "");
  if (!initPoint) return { ok: false, error: "no_checkout" };
  return { ok: true, intention: { id, initPoint } };
}

export type ModoStatus = "approved" | "rejected" | "cancelled" | "pending";

export interface ModoIntentionView {
  /** Estado de MODO normalizado (MAYÚSCULAS; "" si no vino). */
  state: string;
  /** Monto informado (`price`, en pesos). null si no vino o no es número. */
  amount: number | null;
  /** externalIntentionId informado. null si no vino. */
  extRef: string | null;
  id: string | null;
}

/** Lee la intención re-consultada (GET). Acepta el objeto envuelto en `data`. */
export function parseIntentionStatus(body: unknown): ModoIntentionView {
  const outer = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const o =
    outer.data && typeof outer.data === "object" && !Array.isArray(outer.data)
      ? (outer.data as Record<string, unknown>)
      : outer;
  const priceRaw = o.price;
  const n = priceRaw === null || priceRaw === undefined || priceRaw === "" ? NaN : Number(priceRaw);
  const ext = o.externalIntentionId ?? o.external_intention_id;
  return {
    state: String(o.status ?? "").trim().toUpperCase(),
    amount: Number.isFinite(n) ? n : null,
    extRef: ext === null || ext === undefined || ext === "" ? null : String(ext),
    id: o.id === null || o.id === undefined || o.id === "" ? null : String(o.id),
  };
}

const CANCELLED_STATES = new Set(["CANCELLED", "CANCELED", "EXPIRED"]);

/** Estado de MODO → estado interno (sin mirar monto ni referencia). */
export function mapModoState(state: unknown): ModoStatus {
  const s = String(state ?? "").trim().toUpperCase();
  if (s === "ACCEPTED") return "approved";
  if (s === "REJECTED") return "rejected";
  if (CANCELLED_STATES.has(s)) return "cancelled";
  return "pending";
}

function cents(v: unknown): number {
  if (v === null || v === undefined || v === "") return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

/** Monto exacto con tolerancia de 0,01 (comparado en centavos). */
export function modoAmountMatches(paid: unknown, expected: unknown): boolean {
  const a = cents(paid);
  const b = cents(expected);
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

export interface ModoDecision {
  status: ModoStatus;
  state: string;
  reason?: "amount_mismatch" | "amount_missing" | "reference_mismatch" | "no_status";
}

/**
 * Decide el estado del intent con la intención RE-CONSULTADA a MODO (nunca
 * con el cuerpo del aviso).
 *   * externalIntentionId de otro intent → pending (no acredita).
 *   * ACCEPTED + price exacto → approved · price distinto → rejected
 *     (amount_mismatch) · sin price → pending (amount_missing).
 *   * REJECTED → rejected · CANCELLED/CANCELED/EXPIRED → cancelled.
 *   * sin estado → pending (no_status) · cualquier otro → pending.
 */
export function decideModo(input: {
  expectedAmount: unknown;
  intentId: string;
  remote: ModoIntentionView | null | undefined;
}): ModoDecision {
  const r = input.remote;
  const state = r?.state ?? "";
  if (r?.extRef && r.extRef !== input.intentId) return { status: "pending", state, reason: "reference_mismatch" };
  if (!state) return { status: "pending", state, reason: "no_status" };
  const mapped = mapModoState(state);
  if (mapped === "approved") {
    if (r?.amount == null) return { status: "pending", state, reason: "amount_missing" };
    if (!modoAmountMatches(r.amount, input.expectedAmount)) {
      return { status: "rejected", state, reason: "amount_mismatch" };
    }
  }
  return { status: mapped, state };
}

export interface ModoNotification {
  /** id de la intención en MODO (lo que se re-consulta). */
  id: string | null;
  /** externalIntentionId = id del intent local. */
  externalIntentionId: string | null;
  /** Estado que dice el aviso: sólo pista, nunca se aplica. */
  status: string | null;
}

/**
 * Aviso de MODO: {id, external_intention_id, status}. Tolera la variante
 * camelCase y el objeto envuelto en `data`. null si no es un objeto.
 */
export function parseNotification(body: unknown): ModoNotification | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const outer = body as Record<string, unknown>;
  const o =
    outer.data && typeof outer.data === "object" && !Array.isArray(outer.data)
      ? { ...outer, ...(outer.data as Record<string, unknown>) }
      : outer;
  const str = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
  const st = str(o.status);
  return {
    id: str(o.id),
    externalIntentionId: str(o.external_intention_id ?? o.externalIntentionId),
    status: st ? st.trim().toUpperCase() : null,
  };
}
