// =============================================================================
// _shared/aiPendingAction.ts (PLT-02 · H88 · ADR-321)
//
// Acción pendiente que la IA PROPONE y el usuario confirma después (PLT-03).
// La Edge ai_assistant la devuelve en `pending_action`; nunca la ejecuta.
//
//   * sig = base64url(HMAC-SHA256(clave, canonical(payload))), donde payload =
//     {kind, proposal_id, tenant_id, user_id, patch, expires_at}. Atar tenant y
//     usuario impide reusar la propuesta en otro negocio o con otra persona.
//   * clave = HKDF-SHA256 de SUPABASE_SERVICE_ROLE_KEY con info
//     "ai-pending-action-v1" (no hace falta un secret nuevo).
//   * Vence a los 10 minutos (PENDING_ACTION_TTL_MS).
//
// WebCrypto: corre igual en Deno (Edge) y en Node (tests).
// =============================================================================
import { timingSafeEqualStr } from "./deliveryChannels/signature.ts";

export const PENDING_ACTION_TTL_MS = 10 * 60 * 1000;
export const PENDING_ACTION_INFO = "ai-pending-action-v1";

const enc = new TextEncoder();

export interface PendingActionPayload {
  kind: "invoice_style";
  proposal_id: string;
  tenant_id: string;
  user_id: string;
  patch: Record<string, unknown>;
  expires_at: string;
}

/** JSON con las claves ordenadas (la firma no depende del orden de inserción). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Clave HMAC derivada de la service role key. */
export async function resolvePendingActionSecret(serviceRoleKey: string | null | undefined): Promise<Uint8Array> {
  const srk = (serviceRoleKey ?? "").trim();
  if (!srk) throw new Error("pending_action_secret_missing");
  const base = await crypto.subtle.importKey("raw", enc.encode(srk), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(PENDING_ACTION_INFO) },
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

export async function signPendingAction(payload: PendingActionPayload, secret: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secret as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(canonicalJson(payload)))));
}

/** true si la firma es la del payload y todavía no venció. */
export async function verifyPendingAction(
  payload: PendingActionPayload,
  sig: string | null | undefined,
  secret: Uint8Array,
  now = Date.now(),
): Promise<boolean> {
  if (!sig) return false;
  const exp = Date.parse(payload.expires_at);
  if (!Number.isFinite(exp) || exp <= now) return false;
  return timingSafeEqualStr(await signPendingAction(payload, secret), sig);
}

/**
 * PLT-03 (ADR-322): como verifyPendingAction pero dice POR QUÉ falla. La firma
 * se mira primero: una propuesta falsificada responde "bad_signature" aunque
 * también esté vencida.
 */
export async function pendingActionStatus(
  payload: PendingActionPayload,
  sig: string | null | undefined,
  secret: Uint8Array,
  now = Date.now(),
): Promise<"ok" | "bad_signature" | "expired"> {
  if (!sig || !timingSafeEqualStr(await signPendingAction(payload, secret), sig)) return "bad_signature";
  const exp = Date.parse(payload.expires_at);
  if (!Number.isFinite(exp) || exp <= now) return "expired";
  return "ok";
}

/** Payload nuevo con vencimiento a 10 minutos. */
export function newPendingAction(
  input: Omit<PendingActionPayload, "expires_at">,
  now = Date.now(),
): PendingActionPayload {
  return { ...input, expires_at: new Date(now + PENDING_ACTION_TTL_MS).toISOString() };
}
