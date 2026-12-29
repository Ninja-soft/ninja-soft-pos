// Documentos fiscales de la plataforma (FIS-048 · ADR-250 · spec
// docs/40-cobranza-saas.md §6.4, §7 y §16). PURO. Espejo de la migración
// 20270207160000_fis048_platform_documents:
//   · claves de idempotencia (inv:{charge_id});
//   · tipo de comprobante por letra y clase (arca_cbte_tipo);
//   · IVA incluido: neto = total / 1,21 redondeado y el IVA es el resto (A y B);
//   · tope de NC: Σ NC de un comprobante ≤ su total + Σ ND asociadas (§16.3);
//   · un comprobante en vuelo por serie (environment, pto_vta, cbte_tipo);
//   · checklist del emisor (§16.1).
// La base es la que manda (trigger y RPC); esto sirve a la UI y a los tests.

export type PlatformDocKind = "invoice" | "credit_note" | "debit_note";
export type PlatformDocLetter = "A" | "B" | "C";
export type PlatformDocStatus =
  | "draft"
  | "scheduled"
  | "pending"
  | "sending"
  | "approved"
  | "rejected"
  | "requires_action"
  | "cancelled";
export type PlatformEnvironment = "homologacion" | "produccion";

export const PLATFORM_DOC_STATUS_LABEL: Record<PlatformDocStatus, string> = {
  draft: "Borrador",
  scheduled: "Programado",
  pending: "Pendiente",
  sending: "Enviando a ARCA",
  approved: "Aprobado",
  rejected: "Rechazado",
  requires_action: "Requiere acción",
  cancelled: "Cancelado",
};

/** Estados que cuentan para el tope de NC (todo lo que no se descartó). */
const LIVE: ReadonlySet<PlatformDocStatus> = new Set([
  "draft",
  "scheduled",
  "pending",
  "sending",
  "approved",
  "requires_action",
]);

export function invoiceKey(chargeId: string): string {
  return `inv:${chargeId}`;
}

const TIPOS: Record<PlatformDocLetter, Record<PlatformDocKind, number>> = {
  A: { invoice: 1, debit_note: 2, credit_note: 3 },
  B: { invoice: 6, debit_note: 7, credit_note: 8 },
  C: { invoice: 11, debit_note: 12, credit_note: 13 },
};

export function platformCbteTipo(letter: PlatformDocLetter | null | undefined, kind: PlatformDocKind): number | null {
  return letter ? TIPOS[letter][kind] : null;
}

/** IVA incluido en el total (§7.4): A y B discriminan al 21 %; la C no. */
export function splitIncludedIva(
  totalCents: number,
  letter: PlatformDocLetter | null | undefined,
): { netCents: number; ivaCents: number } {
  if (letter === "A" || letter === "B") {
    const net = Math.round((totalCents * 100) / 121);
    return { netCents: net, ivaCents: totalCents - net };
  }
  return { netCents: totalCents, ivaCents: 0 };
}

export interface AssocChild {
  id: string;
  kind: PlatformDocKind;
  status: PlatformDocStatus;
  totalCents: number;
}

/** Lo que todavía se puede acreditar sobre un comprobante (sin contar `exceptId`). */
export function creditNoteRoom(assocTotalCents: number, children: AssocChild[], exceptId?: string): number {
  let nc = 0;
  let nd = 0;
  for (const c of children) {
    if (c.id === exceptId || !LIVE.has(c.status)) continue;
    if (c.kind === "credit_note") nc += c.totalCents;
    else if (c.kind === "debit_note") nd += c.totalCents;
  }
  return assocTotalCents + nd - nc;
}

export function creditNoteFits(assocTotalCents: number, children: AssocChild[], amountCents: number): boolean {
  return amountCents > 0 && amountCents <= creditNoteRoom(assocTotalCents, children);
}

export interface ClaimCandidate {
  id: string;
  status: PlatformDocStatus;
  environment: PlatformEnvironment | null;
  ptoVta: number | null;
  cbteTipo: number | null;
  letter: PlatformDocLetter | null;
  nextAttemptAt: string;
  claimedAt: string | null;
  createdAt: string;
  /** Estado del asociado (NC / ND), o null si no tiene. */
  assocStatus: PlatformDocStatus | null;
  hasAssoc: boolean;
}

export const CLAIM_LEASE_MS = 3 * 60 * 1000;
export const MAX_ATTEMPTS = 10;

export function seriesKey(d: Pick<ClaimCandidate, "environment" | "ptoVta" | "cbteTipo">): string {
  return `${d.environment}:${d.ptoVta}:${d.cbteTipo}`;
}

/**
 * Espejo de platform_doc_claim: en el ambiente activo, primero las
 * recuperaciones (sending con lease vencido), después los pendientes por
 * antigüedad; uno por serie y nunca una serie que ya tiene otro en vuelo.
 */
export function pickClaimable(
  docs: ClaimCandidate[],
  env: PlatformEnvironment,
  now: Date,
  limit = 5,
): { id: string; recovering: boolean }[] {
  const t = now.getTime();
  const stale = (d: ClaimCandidate) =>
    d.status === "sending" && d.claimedAt !== null && Date.parse(d.claimedAt) < t - CLAIM_LEASE_MS;
  const eligible = docs
    .filter((d) => d.environment === env)
    .filter(
      (d) =>
        stale(d) ||
        (d.status === "pending" &&
          Date.parse(d.nextAttemptAt) <= t &&
          d.letter !== null &&
          d.cbteTipo !== null &&
          d.ptoVta !== null),
    )
    .filter((d) => !d.hasAssoc || d.assocStatus === "approved")
    .sort((a, b) => Number(stale(b)) - Number(stale(a)) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const taken = new Set<string>();
  const out: { id: string; recovering: boolean }[] = [];
  for (const d of eligible) {
    const k = seriesKey(d);
    if (taken.has(k)) continue;
    if (d.status === "pending" && docs.some((o) => o.id !== d.id && o.status === "sending" && seriesKey(o) === k)) continue;
    taken.add(k);
    out.push({ id: d.id, recovering: d.status === "sending" });
    if (out.length >= Math.max(1, Math.min(limit, 50))) break;
  }
  return out;
}

/** Estado después de un intento (espejo de platform_doc_apply_result). */
export function nextStatusAfter(
  outcome: "approved" | "rejected" | "retry" | "requires_action",
  attempts: number,
): { status: PlatformDocStatus; deadLetter: boolean } {
  if (outcome === "retry") {
    return attempts >= MAX_ATTEMPTS ? { status: "requires_action", deadLetter: true } : { status: "pending", deadLetter: false };
  }
  return { status: outcome, deadLetter: false };
}

/** Saca Token y Sign de un XML de WSAA / WSFE antes de guardarlo. */
export function redactArcaXml(xml: string | null | undefined): string | null {
  if (xml == null) return null;
  return xml
    .replace(/<(\w+:)?Token>[^<]*<\/(\w+:)?Token>/g, "<Token>***</Token>")
    .replace(/<(\w+:)?Sign>[^<]*<\/(\w+:)?Sign>/g, "<Sign>***</Sign>");
}

export interface IssuerChecklistInput {
  environment: PlatformEnvironment;
  isActive: boolean;
  cuit: string | null;
  razonSocial: string | null;
  ivaCondition: string | null;
  domicilio: string | null;
  ptoVta: number | null;
  ptoVtaCheckedAt: string | null;
  certificateReady: boolean;
  certificateNotAfter: string | null;
  servicesCheckedAt: string | null;
  prodProbeAt: string | null;
  homologationApproved: { invoice: number; credit_note: number; debit_note: number };
}

export interface ChecklistItem {
  key: string;
  label: string;
  ok: boolean;
}

const filled = (s: string | null) => Boolean(s && s.trim().length > 0);
const DAY = 24 * 60 * 60 * 1000;

/** Espejo de _platform_issuer_checklist (§16.1). */
export function issuerChecklist(i: IssuerChecklistInput, now: Date): { ok: boolean; items: ChecklistItem[] } {
  const t = now.getTime();
  const items: ChecklistItem[] = [
    { key: "issuer_active", label: `Emisor activo en ${i.environment}`, ok: i.isActive },
    { key: "issuer_cuit", label: "CUIT de NinjaSoft cargado", ok: /^\d{11}$/.test(i.cuit ?? "") },
    {
      key: "issuer_data",
      label: "Razón social, condición de IVA y domicilio",
      ok: filled(i.razonSocial) && filled(i.ivaCondition) && filled(i.domicilio),
    },
    { key: "pto_vta", label: "Punto de venta exclusivo dado de alta en ARCA", ok: i.ptoVta !== null && i.ptoVtaCheckedAt !== null },
    {
      key: "certificate",
      label: "Certificado vigente",
      ok: i.certificateReady && (i.certificateNotAfter === null || Date.parse(i.certificateNotAfter) > t),
    },
    { key: "services", label: "wsfe y ws_sr_constancia_inscripcion autorizados", ok: i.servicesCheckedAt !== null },
  ];
  if (i.environment === "produccion") {
    const h = i.homologationApproved;
    items.push(
      {
        key: "homologation",
        label: "Homologación: 3 facturas, 1 NC y 1 ND aprobadas",
        ok: h.invoice >= 3 && h.credit_note >= 1 && h.debit_note >= 1,
      },
      {
        key: "prod_probe",
        label: "Prueba de producción de los últimos 7 días",
        ok: i.prodProbeAt !== null && Date.parse(i.prodProbeAt) > t - 7 * DAY,
      },
    );
  }
  return { ok: items.every((x) => x.ok), items };
}
