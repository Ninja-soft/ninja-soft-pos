// Pantallas de comprobantes de plataforma (FIS-050 · ADR-251). PURO: textos,
// tonos y reglas de la UI sobre los datos de FIS-048 (platform_documents) y
// el checklist del emisor (§16.1). El servidor es el que manda: el reintento
// lo valida internal_platform_doc_retry y el PDF, la policy del bucket.

import { PLATFORM_DOC_STATUS_LABEL, type PlatformDocKind, type PlatformDocLetter, type PlatformDocStatus } from "./platformDocuments";

export type DocTone = "success" | "warning" | "danger" | "info" | "neutral";

export const PLATFORM_DOC_KIND_LABEL: Record<PlatformDocKind, string> = {
  invoice: "Factura",
  credit_note: "Nota de crédito",
  debit_note: "Nota de débito",
};

export const PLATFORM_DOC_STATUS_TONE: Record<PlatformDocStatus, DocTone> = {
  draft: "neutral",
  scheduled: "info",
  pending: "info",
  sending: "info",
  approved: "success",
  rejected: "danger",
  requires_action: "warning",
  cancelled: "neutral",
};

export function platformDocStatusLabel(status: string): string {
  return PLATFORM_DOC_STATUS_LABEL[status as PlatformDocStatus] ?? status;
}

export function platformDocStatusTone(status: string): DocTone {
  return PLATFORM_DOC_STATUS_TONE[status as PlatformDocStatus] ?? "neutral";
}

/** "Factura B 0004-00000123"; sin número todavía: "Factura B (sin número)". */
export function platformDocTitle(d: {
  kind: PlatformDocKind;
  letter: PlatformDocLetter | null;
  pto_vta: number | null;
  cbte_nro: number | null;
}): string {
  const head = [PLATFORM_DOC_KIND_LABEL[d.kind] ?? d.kind, d.letter].filter(Boolean).join(" ");
  if (d.pto_vta == null || d.cbte_nro == null) return `${head} (sin número)`;
  return `${head} ${String(d.pto_vta).padStart(4, "0")}-${String(d.cbte_nro).padStart(8, "0")}`;
}

/** Espejo de internal_platform_doc_retry: sólo rechazados o "requiere acción". */
export function canRetryPlatformDoc(status: string): boolean {
  return status === "rejected" || status === "requires_action";
}

/** El staff descarga cualquier PDF; el dueño, sólo el de un aprobado. */
export function canDownloadPlatformDoc(d: { status: string; pdf_path: string | null }, staff: boolean): boolean {
  if (!d.pdf_path) return false;
  return staff || d.status === "approved";
}

export interface ChecklistEntry {
  key: string;
  label: string;
  ok: boolean;
  warning?: boolean;
  expires_at?: string | null;
}

export type Semaforo = "verde" | "amarillo" | "rojo";

/** Semáforo de un ítem: verde OK, amarillo OK con aviso (certificado por vencer), rojo falta. */
export function checklistItemLight(i: ChecklistEntry): Semaforo {
  if (!i.ok) return "rojo";
  return i.warning ? "amarillo" : "verde";
}

/** Semáforo del ambiente: rojo si falta algo, amarillo si todo OK con avisos, verde si todo OK. */
export function checklistLight(items: ChecklistEntry[]): Semaforo {
  if (items.length === 0 || items.some((i) => !i.ok)) return "rojo";
  return items.some((i) => i.warning) ? "amarillo" : "verde";
}

export const SEMAFORO_TONE: Record<Semaforo, DocTone> = { verde: "success", amarillo: "warning", rojo: "danger" };
export const SEMAFORO_LABEL: Record<Semaforo, string> = { verde: "Listo", amarillo: "Listo, con avisos", rojo: "Incompleto" };

export interface IssuingState {
  active_environment: "homologacion" | "produccion" | null;
  has_cuit: boolean;
  ready: boolean;
}

/**
 * Aviso de la pestaña (decisión por defecto de FIS-050): mientras NinjaSoft no
 * tenga CUIT, "Facturación pendiente"; con CUIT pero sin el emisor listo, el
 * checklist; en homologación, que lo emitido no es válido fiscalmente.
 */
export function issuingNotice(s: IssuingState | null | undefined): { tone: "info" | "warning" | null; title: string; body: string } {
  if (!s || !s.has_cuit) {
    return {
      tone: "info",
      title: "Facturación pendiente: NinjaSoft todavía no emite facturas",
      body: "Hasta tener la CUIT, el punto de venta y el certificado de ARCA no se emite ningún comprobante fiscal. Los cobros siguen igual y los avisos y comprobantes no fiscales se mandan por email.",
    };
  }
  if (!s.ready) {
    return {
      tone: "warning",
      title: "La emisión está apagada",
      body: "Falta completar el checklist del emisor. Mientras tanto los comprobantes quedan pendientes y no se manda nada a ARCA.",
    };
  }
  if (s.active_environment === "homologacion") {
    return {
      tone: "warning",
      title: "Emitiendo en homologación",
      body: "Lo que se emite ahora es de prueba y no tiene validez fiscal. Los negocios no lo ven.",
    };
  }
  return { tone: null, title: "", body: "" };
}

/** Etiqueta del comprobante no fiscal de FIS-053. */
export const NON_FISCAL_STATUS_LABEL: Record<string, string> = {
  scheduled: "Programado",
  processing: "Generando",
  sent: "Enviado",
  cancelled: "Cancelado",
  failed: "Falló",
};
export const NON_FISCAL_STATUS_TONE: Record<string, DocTone> = {
  scheduled: "info",
  processing: "info",
  sent: "success",
  cancelled: "neutral",
  failed: "danger",
};

/** Validez de la URL firmada del PDF (§7): 10 minutos. */
export const PDF_URL_TTL_SECONDS = 600;
