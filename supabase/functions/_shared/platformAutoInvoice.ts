// =============================================================================
// Facturación automática de la plataforma (FIS-053 · ADR-245): lógica pura del
// worker platform_auto_invoice.
//
//   claim (platform_auto_invoice_claim) → por cada documento:
//     modelo del PDF (buildAutoDocumentModel) → renderDocumentPdf →
//     subida a system-email-attachments/<tenant>/platform-billing/<id>.pdf →
//     platform_auto_invoice_complete(id, ref) encola el email con el adjunto.
//   Un error en un documento llama a platform_auto_invoice_fail (reintento con
//   espera) y no frena a los demás.
//
// Mientras no exista el documento fiscal (FIS-048/049: platform_documents con
// CAE) el PDF es el comprobante NO fiscal de la operación y lo dice.
// Sin dependencias de Deno: lo importan la Edge y vitest (con fakes).
// =============================================================================
import { ATTACHMENT_BUCKETS, type AttachmentRef } from "./emailAttachments.ts";
import {
  formatArsCents,
  formatDayAr,
  type DocumentPdfLine,
  type DocumentPdfModel,
} from "./pdf/documentPdf.ts";

export const AUTO_DOC_BUCKET = ATTACHMENT_BUCKETS[0] ?? "system-email-attachments";
export const NON_FISCAL_LEGEND = "Documento no válido como factura.";

export interface AutoDocCharge {
  id: string | null;
  description: string | null;
  kind: string | null;
  period_start: string | null;
  period_end: string | null;
  due_date: string | null;
  total_cents: number | null;
  applied_cents: number | null;
  lines: Array<{ description: string; qty: number | null; unit_cents: number | null; amount_cents: number }>;
}

export interface AutoDocItem {
  id: string;
  tenant_id: string;
  source: "payment" | "charge";
  trigger: "on_payment" | "on_charge";
  amount_cents: number;
  number: string;
  issued_on: string;
  document_id: string | null;
  tenant: { name: string | null; slug: string | null };
  recipient: {
    razon_social: string | null;
    doc_tipo: number | null;
    doc_nro: string | null;
    iva_condition: string | null;
    domicilio: string | null;
  };
  issuer: {
    razon_social: string | null;
    cuit: string | null;
    iva_condition: string | null;
    domicilio: string | null;
    environment: string | null;
  };
  payment: {
    id: string;
    method: string | null;
    provider: string | null;
    amount_cents: number;
    paid_at: string | null;
    reference: string | null;
  } | null;
  charges: AutoDocCharge[];
  recipients: string[];
}

const IVA_LABELS: Record<string, string> = {
  responsable_inscripto: "IVA Responsable Inscripto",
  monotributo: "Responsable Monotributo",
  monotributo_social: "Monotributista Social",
  exento: "IVA Sujeto Exento",
  consumidor_final: "Consumidor Final",
  no_responsable: "IVA No Responsable",
  no_categorizado: "Sujeto No Categorizado",
  no_alcanzado: "IVA No Alcanzado",
  iva_liberado: "IVA Liberado",
  exterior: "Cliente del Exterior",
};

const METHOD_LABELS: Record<string, string> = {
  mp_preapproval: "Mercado Pago (débito automático)",
  mp_checkout: "Mercado Pago",
  transfer: "Transferencia",
  cash: "Efectivo",
  other: "Otro",
};

export function ivaLabel(v: string | null | undefined): string | null {
  if (!v) return null;
  return IVA_LABELS[v] ?? v.replace(/_/g, " ");
}

/** 20123456789 → 20-12345678-9 */
export function formatCuitDigits(v: string | null | undefined): string | null {
  const d = String(v ?? "").replace(/\D/g, "");
  if (d.length !== 11) return v ? String(v) : null;
  return `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}`;
}

function docLabel(tipo: number | null, nro: string | null): string | null {
  if (!nro) return null;
  if (tipo === 80 || String(nro).replace(/\D/g, "").length === 11) return `CUIT ${formatCuitDigits(nro)}`;
  if (tipo === 96) return `DNI ${nro}`;
  return `Documento ${nro}`;
}

function periodLabel(c: AutoDocCharge): string | null {
  if (!c.period_start && !c.period_end) return null;
  return `${formatDayAr(c.period_start)} al ${formatDayAr(c.period_end)}`;
}

/** Ruta del PDF dentro del bucket (la carpeta del negocio, ADR-236). */
export function autoDocPath(item: Pick<AutoDocItem, "tenant_id" | "id">): string {
  return `${item.tenant_id}/platform-billing/${item.id}.pdf`;
}

export function autoDocFilename(item: Pick<AutoDocItem, "source" | "number">): string {
  const kind = item.source === "payment" ? "comprobante-de-pago" : "comprobante-de-cargo";
  return `${kind}-${item.number.replace(/[^A-Za-z0-9-]/g, "")}.pdf`;
}

export function autoDocTitle(item: Pick<AutoDocItem, "source">): string {
  return item.source === "payment" ? "Comprobante de pago" : "Comprobante de cargo";
}

/** Modelo del PDF a partir de lo que devuelve el claim. */
export function buildAutoDocumentModel(item: AutoDocItem, createdAt?: Date): DocumentPdfModel {
  const lines: DocumentPdfLine[] = [];
  for (const c of item.charges) {
    const period = periodLabel(c);
    const detailParts = [period ? `Período ${period}` : null, c.due_date ? `Vence ${formatDayAr(c.due_date)}` : null];
    if (item.source === "payment") {
      // Un renglón por deuda cancelada (lo imputado de este pago).
      if (c.total_cents != null && c.applied_cents != null && c.applied_cents < c.total_cents) {
        detailParts.push(`Pago parcial de ${formatArsCents(c.total_cents)}`);
      }
      lines.push({
        description: c.description ?? "Deuda",
        detail: detailParts.filter(Boolean).join(" · ") || null,
        amountCents: c.applied_cents ?? 0,
      });
    } else {
      const detailed = c.lines.length > 0;
      if (detailed) {
        c.lines.forEach((l, i) =>
          lines.push({
            description: l.description,
            detail: i === 0 ? detailParts.filter(Boolean).join(" · ") || null : null,
            qty: l.qty,
            unitCents: l.unit_cents,
            amountCents: l.amount_cents,
          }),
        );
      } else {
        lines.push({
          description: c.description ?? "Cargo",
          detail: detailParts.filter(Boolean).join(" · ") || null,
          amountCents: c.total_cents ?? 0,
        });
      }
    }
  }
  const applied = lines.reduce((s, l) => s + l.amountCents, 0);
  const totals =
    item.source === "payment"
      ? [
          ...(item.payment && item.payment.amount_cents !== applied
            ? [{ label: "Imputado a deudas", cents: applied }]
            : []),
          { label: "Total pagado", cents: item.payment?.amount_cents ?? item.amount_cents, strong: true },
        ]
      : [{ label: "Total", cents: item.amount_cents, strong: true }];

  const meta: Array<[string, string]> = [];
  if (item.payment) {
    if (item.payment.paid_at) meta.push(["Fecha de pago", formatDayAr(item.payment.paid_at)]);
    const method = item.payment.method ? METHOD_LABELS[item.payment.method] ?? item.payment.method : null;
    if (method) meta.push(["Medio de pago", method]);
    if (item.payment.reference) meta.push(["Referencia", item.payment.reference]);
  }
  meta.push(["Negocio", item.tenant.name ?? "-"]);

  const fiscalPending = !item.document_id;
  return {
    title: autoDocTitle(item),
    letter: fiscalPending ? "X" : null,
    code: null,
    number: item.number,
    issuedOn: formatDayAr(item.issued_on),
    issuer: {
      name: item.issuer.razon_social ?? "NinjaSoft",
      lines: [
        item.issuer.cuit ? `CUIT ${formatCuitDigits(item.issuer.cuit)}` : null,
        ivaLabel(item.issuer.iva_condition),
        item.issuer.domicilio,
      ],
    },
    recipient: {
      name: item.recipient.razon_social ?? item.tenant.name ?? "Cliente",
      lines: [
        docLabel(item.recipient.doc_tipo, item.recipient.doc_nro),
        ivaLabel(item.recipient.iva_condition),
        item.recipient.domicilio,
      ],
    },
    meta,
    lines,
    totals,
    fiscal: null,
    legend: fiscalPending ? NON_FISCAL_LEGEND : null,
    footer:
      "Importes en pesos argentinos con IVA incluido. Ves el detalle de tu cuenta en pos.soft.ninja, en Mi suscripción > Estado de cuenta.",
    createdAt,
  };
}

export function autoDocAttachmentRef(item: AutoDocItem): AttachmentRef {
  return {
    bucket: AUTO_DOC_BUCKET,
    path: autoDocPath(item),
    filename: autoDocFilename(item),
    content_type: "application/pdf",
  };
}

// --- Orquestación (inyectable) -----------------------------------------------------
export interface AutoInvoiceDeps {
  claim(limit: number): Promise<{ items: AutoDocItem[]; skipped?: string }>;
  renderPdf(model: DocumentPdfModel): Promise<Uint8Array>;
  upload(ref: AttachmentRef, bytes: Uint8Array): Promise<void>;
  complete(id: string, ref: AttachmentRef): Promise<{ status: string; emails: number }>;
  fail(id: string, error: string): Promise<string>;
  now?: () => Date;
}

export interface AutoInvoiceRunResult {
  skipped?: string;
  claimed: number;
  sent: number;
  emails: number;
  failed: number;
  cancelled: number;
  errors: Array<{ id: string; error: string }>;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

export async function runAutoInvoiceBatch(deps: AutoInvoiceDeps, limit = 20): Promise<AutoInvoiceRunResult> {
  const out: AutoInvoiceRunResult = { claimed: 0, sent: 0, emails: 0, failed: 0, cancelled: 0, errors: [] };
  const { items, skipped } = await deps.claim(limit);
  if (skipped) out.skipped = skipped;
  out.claimed = items.length;
  for (const item of items) {
    try {
      const model = buildAutoDocumentModel(item, deps.now?.());
      const bytes = await deps.renderPdf(model);
      const ref = autoDocAttachmentRef(item);
      await deps.upload(ref, bytes);
      const r = await deps.complete(item.id, ref);
      if (r.status === "sent") {
        out.sent++;
        out.emails += r.emails;
      } else if (r.status === "cancelled") out.cancelled++;
      else if (r.status === "failed") out.failed++;
    } catch (e) {
      const msg = errText(e);
      out.errors.push({ id: item.id, error: msg });
      try {
        const st = await deps.fail(item.id, msg);
        if (st === "failed") out.failed++;
      } catch (e2) {
        out.errors.push({ id: item.id, error: `fail_rpc: ${errText(e2)}` });
      }
    }
  }
  return out;
}
