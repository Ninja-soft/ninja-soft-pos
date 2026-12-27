// =============================================================================
// Auditoría desde las Edges de plataforma (SEC-33 · ADR-204, CLAUDE.md §3).
//
// Las Edges del panel interno y los crons que escriben con service_role dejan
// una fila en audit_logs ANTES de responder. `edgeAuditRow` arma la fila (pura,
// testeable en tests/unit/edgeAudit.test.ts); `writeEdgeAudit` la inserta y,
// si falla, deja el error en el log de la función sin romper la respuesta.
//
// Actor: el user.id de quien disparó la acción; sin usuario (cron) queda
// actor_user_id = null y after_data.actor = "system:<edge>".
// =============================================================================

type Json = Record<string, unknown>;

export interface EdgeAuditInput {
  /** Nombre de la Edge (va a after_data.actor cuando no hay usuario). */
  edge: string;
  actorUserId: string | null;
  tenantId?: string | null;
  entityType: string;
  entityId?: string | null;
  action: string;
  before?: Json | null;
  after?: Json | null;
  reason?: string | null;
}

export interface AuditLogRow {
  tenant_id: string | null;
  actor_user_id: string | null;
  entity_type: string;
  entity_id: string | null;
  action: string;
  before_data: Json | null;
  after_data: Json;
  reason: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOrNull = (v: string | null | undefined): string | null => (v && UUID.test(v) ? v : null);

export function edgeAuditRow(i: EdgeAuditInput): AuditLogRow {
  const actor = uuidOrNull(i.actorUserId);
  return {
    tenant_id: uuidOrNull(i.tenantId ?? null),
    actor_user_id: actor,
    entity_type: i.entityType,
    // entity_id es uuid en la tabla: un id que no lo sea va a after_data.
    entity_id: uuidOrNull(i.entityId ?? null),
    action: i.action,
    before_data: i.before ?? null,
    after_data: { ...(i.after ?? {}), edge: i.edge, ...(actor ? {} : { actor: `system:${i.edge}` }) },
    reason: i.reason ? i.reason.slice(0, 500) : null,
  };
}

/** Cliente mínimo (el de supabase-js con service_role). */
export interface AuditInsertClient {
  from(table: "audit_logs"): { insert(row: AuditLogRow): PromiseLike<{ error: { message: string } | null }> };
}

export async function writeEdgeAudit(admin: AuditInsertClient, row: AuditLogRow): Promise<boolean> {
  try {
    const { error } = await admin.from("audit_logs").insert(row);
    if (error) {
      console.error(JSON.stringify({ fn: row.after_data.edge, step: "audit_logs", action: row.action, error: error.message }));
      return false;
    }
    return true;
  } catch (e) {
    console.error(JSON.stringify({ fn: row.after_data.edge, step: "audit_logs", action: row.action, error: String(e) }));
    return false;
  }
}
