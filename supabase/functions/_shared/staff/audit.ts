// =============================================================================
// Fila de audit_logs de staff_payouts (SEC-33 · ADR-204). Pura: la testea
// tests/unit/edgeAudit.test.ts.
//
// mp_lookup consulta una operación en la cuenta de Mercado Pago de NinjaSoft y
// la guarda en staff_mp_lookups (de ahí la toma la RPC de pago). Se audita cada
// consulta con lo mínimo para reconstruir quién miró qué y qué dio el control,
// sin datos del pagador (email, documento) ni el token.
// =============================================================================
import { edgeAuditRow, type AuditLogRow } from "../edgeAudit.ts";
import type { MpPayoutCheck, MpPayoutSummary } from "./mpPayout.ts";

export interface MpLookupAuditInput {
  actorUserId: string;
  operationId: string;
  expectedCents: number;
  lookupId: string | null;
  /** null si MP no devolvió la operación o no se pudo leer. */
  summary: MpPayoutSummary | null;
  check: MpPayoutCheck | null;
  error: string | null;
  account: { id: string | number | null; nickname: string | null } | null;
}

export function mpLookupAuditRow(i: MpLookupAuditInput): AuditLogRow {
  return edgeAuditRow({
    edge: "staff_payouts",
    actorUserId: i.actorUserId,
    tenantId: null,
    entityType: "staff_mp_lookup",
    entityId: i.lookupId,
    action: "staff_mp_lookup",
    after: {
      operation_id: i.operationId,
      expected_cents: i.expectedCents,
      ok: i.error === null,
      error: i.error,
      lookup_id: i.lookupId,
      status: i.summary?.status ?? null,
      amount_cents: i.summary?.amount_cents ?? null,
      currency: i.summary?.currency ?? null,
      check_ok: i.check?.ok ?? null,
      direction: i.check?.direction ?? null,
      issues: i.check?.issues ?? [],
      account: i.account?.nickname ?? null,
    },
  });
}
