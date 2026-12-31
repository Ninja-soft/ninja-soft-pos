// =============================================================================
// Verificación de la cadena de auditoría desde la ficha del negocio (SEC-41).
// Normaliza el jsonb de internal_audit_chain_verify (cadena ADR-083 + ancla
// SEC-40 / ADR-207) a un objeto tipado y tolerante a campos faltantes.
// =============================================================================

export type ChainIssueKind =
  | "gap"
  | "link_broken"
  | "altered"
  | "hash_mismatch"
  | "tail_missing"
  | "altered_unsealed"
  | "bad_genesis";

export type AnchorIssueKind = "digest_mismatch" | "anchor_missing" | "anchor_mismatch" | "head_regressed";

export interface ChainIssueRow {
  id: string;
  seq: number | null;
  createdAt: string | null;
  action: string | null;
  entityType: string | null;
}

export interface ChainIssue {
  kind: string;
  seq: number | null;
  expected: number | null;
  id: string | null;
  row: ChainIssueRow | null;
}

export interface AnchorIssue {
  kind: string;
  seq: number | null;
  headSeq: number | null;
}

export interface AuditChainAnchor {
  anchorDate: string;
  createdAt: string | null;
  digest: string;
  /** El ancla entera verifica (todos los negocios). */
  ok: boolean;
  /** Lo anclado de este negocio (y el digest) sigue en la cadena. */
  tenantOk: boolean;
  head: { seq: number; hash: string | null } | null;
  issues: AnchorIssue[];
  issuesTotal: number;
  destinations: { email: boolean | null; storage: boolean | null };
}

export interface AuditChainResult {
  ok: boolean;
  verifiedAt: string | null;
  chain: {
    ok: boolean;
    checked: number;
    lastSeq: number | null;
    headSeq: number | null;
    unsealed: number;
    issues: ChainIssue[];
  };
  anchor: AuditChainAnchor | null;
}

/** Tope de filas por verificación (p_limit de audit_chain_verify). */
export const AUDIT_CHAIN_PAGE = 20000;

export const CHAIN_ISSUE_LABELS: Record<ChainIssueKind, { title: string; hint: string }> = {
  gap: { title: "Falta un eslabón", hint: "Hay un salto en la numeración: una fila sellada desapareció." },
  link_broken: { title: "Enlace roto", hint: "La fila no apunta al hash de la anterior." },
  altered: { title: "Fila alterada", hint: "El contenido de la fila no coincide con su hash." },
  hash_mismatch: { title: "Hash no coincide", hint: "El hash encadenado no cierra con el anterior y el propio." },
  tail_missing: { title: "Falta el final de la cadena", hint: "La cabeza registrada está más adelante que la última fila." },
  altered_unsealed: { title: "Fila sin sellar alterada", hint: "Una fila todavía sin sellar cambió después de grabarse." },
  bad_genesis: { title: "Inicio inválido", hint: "La primera fila de la cadena apunta a una anterior." },
};

export const ANCHOR_ISSUE_LABELS: Record<AnchorIssueKind, string> = {
  digest_mismatch: "El digest guardado no coincide con el contenido del ancla",
  anchor_missing: "La fila anclada ya no está en la cadena",
  anchor_mismatch: "La fila anclada cambió de hash",
  head_regressed: "La cabeza actual está por detrás de lo anclado",
};

export function chainIssueLabel(kind: string): { title: string; hint: string } {
  return CHAIN_ISSUE_LABELS[kind as ChainIssueKind] ?? { title: kind, hint: "" };
}

export function anchorIssueLabel(kind: string): string {
  return ANCHOR_ISSUE_LABELS[kind as AnchorIssueKind] ?? kind;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
const destOk = (v: unknown): boolean | null => {
  const o = obj(v);
  return typeof o.ok === "boolean" ? o.ok : null;
};

function parseRow(v: unknown): ChainIssueRow | null {
  const r = obj(v);
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    seq: numOrNull(r.seq),
    createdAt: str(r.created_at),
    action: str(r.action),
    entityType: str(r.entity_type),
  };
}

export function parseAuditChainResult(raw: unknown): AuditChainResult {
  const r = obj(raw);
  const c = obj(r.chain);
  const a = r.anchor && typeof r.anchor === "object" ? obj(r.anchor) : null;
  const issues: ChainIssue[] = arr(c.issues).map((x) => {
    const i = obj(x);
    return {
      kind: str(i.kind) ?? "unknown",
      seq: numOrNull(i.seq),
      expected: numOrNull(i.expected),
      id: str(i.id),
      row: parseRow(i.row),
    };
  });
  let anchor: AuditChainAnchor | null = null;
  if (a) {
    const head = a.head && typeof a.head === "object" ? obj(a.head) : null;
    const dest = obj(a.destinations);
    anchor = {
      anchorDate: str(a.anchor_date) ?? "",
      createdAt: str(a.created_at),
      digest: str(a.digest) ?? "",
      ok: a.ok === true,
      tenantOk: a.tenant_ok === true,
      head: head && numOrNull(head.seq) !== null ? { seq: numOrNull(head.seq)!, hash: str(head.hash) } : null,
      issues: arr(a.issues).map((x) => {
        const i = obj(x);
        return { kind: str(i.kind) ?? "unknown", seq: numOrNull(i.seq), headSeq: numOrNull(i.head_seq) };
      }),
      issuesTotal: numOrNull(a.issues_total) ?? 0,
      destinations: { email: destOk(dest.email), storage: destOk(dest.storage) },
    };
  }
  return {
    ok: r.ok === true,
    verifiedAt: str(r.verified_at),
    chain: {
      ok: c.ok === true,
      checked: numOrNull(c.checked) ?? 0,
      lastSeq: numOrNull(c.last_seq),
      headSeq: numOrNull(c.head_seq),
      unsealed: numOrNull(c.unsealed) ?? 0,
      issues,
    },
    anchor,
  };
}

/** La verificación cubrió sólo el primer tramo (tope de filas). */
export function isPartialCheck(res: AuditChainResult): boolean {
  return res.chain.checked >= AUDIT_CHAIN_PAGE;
}
