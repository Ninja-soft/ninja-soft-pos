// =============================================================================
// _shared/aiApplyInvoiceStyle.ts (PLT-03 · H88 · ADR-322)
//
// Aplica, con la confirmación explícita del usuario, el diseño de comprobante
// que la IA propuso (PLT-02, `pending_action` firmado). Lo usa la acción
// `apply_pending_action` de la Edge ai_assistant.
//
// Orden (todo falla cerrado):
//   1. Forma del pedido (kind, proposal_id uuid, patch con claves conocidas).
//   2. Firma HMAC sobre {kind, proposal_id, tenant_id, user_id, patch,
//      expires_at} con tenant y usuario RESUELTOS EN EL SERVIDOR: una propuesta
//      de otro negocio u otra persona no verifica. Después, el vencimiento.
//   3. Capacidad config.edit del usuario.
//   4. La propuesta existe en el historial propio (lectura con el cliente del
//      usuario: RLS ai_messages_select_own) y coincide con lo firmado.
//   5. Un solo uso: compare-and-swap applied:false → true sobre esa fila.
//   6. Escritura de tenant_branding.invoice_style con el cliente DEL USUARIO:
//      RLS owner/manager y el trigger tenant_branding_assert_invoice_style
//      (tenant_has_feature_for) siguen siendo la barrera real del plan. Si
//      falla, se libera la marca de aplicado.
//   7. audit_logs (invoice_style_applied_by_ai) antes de responder.
//
// Sin Deno.*: el núcleo se prueba en Vitest con dependencias falsas; el
// adaptador de supabase-js está abajo (supabaseApplyDeps).
// =============================================================================
import { canonicalJson, pendingActionStatus, type PendingActionPayload } from "./aiPendingAction.ts";
import { DEFAULT_INVOICE_STYLE, normalizeInvoiceStyle, type InvoiceStyleSettings } from "./invoiceStyle.ts";
import { edgeAuditRow, writeEdgeAudit, type AuditLogRow } from "./edgeAudit.ts";

export const AI_APPLY_AUDIT_ACTION = "invoice_style_applied_by_ai";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STYLE_KEYS = new Set(Object.keys(DEFAULT_INVOICE_STYLE));

type Json = Record<string, unknown>;

export interface StoredProposal {
  messageId: string;
  /** tool_summary completo de la fila (se reescribe entero en el CAS). */
  toolSummary: Json;
}

export interface ApplyDeps {
  tenantId: string;
  userId: string;
  secret: Uint8Array;
  now?: number;
  /** config.edit del usuario (user_has_capability). */
  canEdit(): Promise<boolean>;
  /** Fila del historial PROPIO que tiene la propuesta (cliente del usuario, RLS). */
  findProposal(proposalId: string): Promise<StoredProposal | null>;
  /** CAS: reescribe tool_summary sólo si la propuesta sigue applied:false. true = la tomó. */
  claim(messageId: string, proposalId: string, next: Json): Promise<boolean>;
  /** Devuelve tool_summary a su estado anterior (la escritura falló). */
  release(messageId: string, previous: Json): Promise<void>;
  /** Diseño guardado (cliente del usuario). exists=false si no hay fila. */
  readStyle(): Promise<{ exists: boolean; style: unknown }>;
  /** Escribe el diseño (cliente del usuario). rows = filas afectadas. */
  writeStyle(style: InvoiceStyleSettings, exists: boolean): Promise<{ rows: number; error: string | null }>;
  audit(row: AuditLogRow): Promise<boolean>;
}

export interface ApplyResult {
  status: number;
  body: Json;
}

const fail = (status: number, error: string, detail: string): ApplyResult => ({ status, body: { error, detail } });

/** Pedido del cliente: los campos firmados del pending_action. null si no cuadra. */
export function parseApplyRequest(raw: unknown): Omit<PendingActionPayload, "tenant_id" | "user_id"> & { sig: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Json;
  if (r.kind !== "invoice_style") return null;
  if (typeof r.proposal_id !== "string" || !UUID.test(r.proposal_id)) return null;
  if (typeof r.expires_at !== "string" || typeof r.sig !== "string" || r.sig.length < 16) return null;
  const patch = r.patch;
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  if (!Object.keys(patch).every((k) => STYLE_KEYS.has(k))) return null;
  return {
    kind: "invoice_style",
    proposal_id: r.proposal_id,
    patch: patch as Json,
    expires_at: r.expires_at,
    sig: r.sig,
  };
}

function storedEntry(summary: Json): Json | null {
  const e = summary.invoice_style_proposal;
  return e && typeof e === "object" && !Array.isArray(e) ? (e as Json) : null;
}

export async function applyPendingInvoiceStyle(raw: unknown, deps: ApplyDeps): Promise<ApplyResult> {
  const req = parseApplyRequest(raw);
  if (!req) return fail(400, "invalid_pending_action", "La propuesta no es válida.");

  const payload: PendingActionPayload = {
    kind: req.kind,
    proposal_id: req.proposal_id,
    tenant_id: deps.tenantId,
    user_id: deps.userId,
    patch: req.patch,
    expires_at: req.expires_at,
  };
  const st = await pendingActionStatus(payload, req.sig, deps.secret, deps.now ?? Date.now());
  if (st === "bad_signature") return fail(403, "invalid_signature", "La propuesta no es de este negocio o fue modificada.");
  if (st === "expired") return fail(410, "proposal_expired", "La propuesta venció. Pedile al asistente una nueva.");

  if (!(await deps.canEdit())) return fail(403, "forbidden", "No tenés permiso para cambiar el diseño de comprobantes.");

  const stored = await deps.findProposal(req.proposal_id);
  const entry = stored ? storedEntry(stored.toolSummary) : null;
  if (!stored || !entry || entry.proposal_id !== req.proposal_id) {
    return fail(404, "proposal_not_found", "No encontré esa propuesta en tu historial.");
  }
  if (entry.applied === true) return fail(409, "already_applied", "Esa propuesta ya se aplicó.");
  if (canonicalJson(entry.patch ?? {}) !== canonicalJson(req.patch) || entry.expires_at !== req.expires_at) {
    return fail(409, "proposal_mismatch", "La propuesta no coincide con la guardada.");
  }

  const appliedAt = new Date(deps.now ?? Date.now()).toISOString();
  const claimed: Json = {
    ...stored.toolSummary,
    invoice_style_proposal: { ...entry, applied: true, applied_at: appliedAt, applied_by: deps.userId },
  };
  if (!(await deps.claim(stored.messageId, req.proposal_id, claimed))) {
    return fail(409, "already_applied", "Esa propuesta ya se aplicó.");
  }

  let before: unknown = null;
  let next: InvoiceStyleSettings;
  try {
    const current = await deps.readStyle();
    before = current.style ?? null;
    next = normalizeInvoiceStyle({ ...normalizeInvoiceStyle(current.style ?? {}), ...req.patch });
    const w = await deps.writeStyle(next, current.exists);
    if (w.error || w.rows === 0) {
      await deps.release(stored.messageId, stored.toolSummary);
      if (w.error && /feature_not_in_plan/.test(w.error)) {
        return fail(403, "feature_not_in_plan", "Tu plan no incluye una de las opciones de la propuesta.");
      }
      if (!w.error || /row-level security|permission denied|42501/i.test(w.error)) {
        return fail(403, "forbidden", "No tenés permiso para cambiar el diseño de comprobantes.");
      }
      return fail(500, "apply_failed", "No se pudo aplicar el diseño.");
    }
  } catch {
    await deps.release(stored.messageId, stored.toolSummary);
    return fail(500, "apply_failed", "No se pudo aplicar el diseño.");
  }

  await deps.audit(
    edgeAuditRow({
      edge: "ai_assistant",
      actorUserId: deps.userId,
      tenantId: deps.tenantId,
      entityType: "tenant_branding",
      entityId: deps.tenantId,
      action: AI_APPLY_AUDIT_ACTION,
      before: { invoice_style: before },
      after: { invoice_style: next, patch: req.patch, proposal_id: req.proposal_id },
    }),
  );

  return { status: 200, body: { ok: true, proposal_id: req.proposal_id, invoice_style: next } };
}

// ── Adaptador supabase-js ────────────────────────────────────────────────────
// deno-lint-ignore no-explicit-any
type Sb = any;

/**
 * `userClient` lleva el JWT del usuario (RLS); `admin` es service_role y sólo
 * se usa para la marca de un solo uso en ai_messages (sin grants de update
 * para authenticated) y para audit_logs. La decisión de plan y de permiso de
 * escritura NUNCA pasa por admin.
 */
export function supabaseApplyDeps(
  admin: Sb,
  userClient: Sb,
  base: Pick<ApplyDeps, "tenantId" | "userId" | "secret" | "canEdit">,
): ApplyDeps {
  const { tenantId } = base;
  return {
    ...base,
    async findProposal(proposalId) {
      const { data, error } = await userClient
        .from("ai_messages")
        .select("id, tool_summary")
        .eq("tenant_id", tenantId)
        .eq("role", "assistant")
        .eq("tool_summary->invoice_style_proposal->>proposal_id", proposalId)
        .limit(1)
        .maybeSingle();
      if (error || !data) return null;
      return { messageId: data.id as string, toolSummary: (data.tool_summary ?? {}) as Json };
    },
    async claim(messageId, proposalId, next) {
      const { data, error } = await admin
        .from("ai_messages")
        .update({ tool_summary: next })
        .eq("id", messageId)
        .eq("tenant_id", tenantId)
        .eq("tool_summary->invoice_style_proposal->>proposal_id", proposalId)
        .eq("tool_summary->invoice_style_proposal->>applied", "false")
        .select("id");
      return !error && Array.isArray(data) && data.length === 1;
    },
    async release(messageId, previous) {
      const { error } = await admin
        .from("ai_messages")
        .update({ tool_summary: previous })
        .eq("id", messageId)
        .eq("tenant_id", tenantId);
      if (error) console.error("apply_pending_action release failed:", error.message ?? error);
    },
    async readStyle() {
      const { data, error } = await userClient
        .from("tenant_branding")
        .select("invoice_style")
        .eq("tenant_id", tenantId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return { exists: data != null, style: data?.invoice_style ?? null };
    },
    async writeStyle(style, exists) {
      // Igual que la pantalla de Comprobantes: UPDATE si hay fila, INSERT si no.
      const q = exists
        ? userClient.from("tenant_branding").update({ invoice_style: style }).eq("tenant_id", tenantId).select("tenant_id")
        : userClient.from("tenant_branding").insert({ tenant_id: tenantId, invoice_style: style }).select("tenant_id");
      const { data, error } = await q;
      return { rows: Array.isArray(data) ? data.length : 0, error: error ? String(error.message ?? error) : null };
    },
    audit: (row) => writeEdgeAudit(admin, row),
  };
}
