// FIS-050 (ADR-251): reglas puras de las pantallas de comprobantes de plataforma.
import { describe, it, expect } from "vitest";
import {
  canDownloadPlatformDoc,
  canRetryPlatformDoc,
  checklistItemLight,
  checklistLight,
  issuingNotice,
  platformDocStatusLabel,
  platformDocStatusTone,
  platformDocTitle,
} from "@/lib/billing/platformDocumentsUi";

describe("platformDocTitle", () => {
  it("arma el número con PV de 4 y número de 8 dígitos", () => {
    expect(platformDocTitle({ kind: "invoice", letter: "B", pto_vta: 4, cbte_nro: 123 })).toBe("Factura B 0004-00000123");
    expect(platformDocTitle({ kind: "credit_note", letter: "C", pto_vta: 12, cbte_nro: 9 })).toBe("Nota de crédito C 0012-00000009");
  });
  it("sin número todavía lo dice", () => {
    expect(platformDocTitle({ kind: "debit_note", letter: null, pto_vta: null, cbte_nro: null })).toBe("Nota de débito (sin número)");
  });
});

describe("estados", () => {
  it("etiqueta y tono por estado, con fallback", () => {
    expect(platformDocStatusLabel("requires_action")).toBe("Requiere acción");
    expect(platformDocStatusTone("approved")).toBe("success");
    expect(platformDocStatusTone("rejected")).toBe("danger");
    expect(platformDocStatusLabel("otro")).toBe("otro");
    expect(platformDocStatusTone("otro")).toBe("neutral");
  });
  it("sólo se reintenta un rechazado o un requiere acción (espejo del servidor)", () => {
    expect(canRetryPlatformDoc("rejected")).toBe(true);
    expect(canRetryPlatformDoc("requires_action")).toBe(true);
    for (const s of ["draft", "scheduled", "pending", "sending", "approved", "cancelled"]) expect(canRetryPlatformDoc(s)).toBe(false);
  });
  it("PDF: hace falta el archivo; el dueño sólo baja aprobados", () => {
    expect(canDownloadPlatformDoc({ status: "approved", pdf_path: null }, true)).toBe(false);
    expect(canDownloadPlatformDoc({ status: "rejected", pdf_path: "t/x.pdf" }, true)).toBe(true);
    expect(canDownloadPlatformDoc({ status: "rejected", pdf_path: "t/x.pdf" }, false)).toBe(false);
    expect(canDownloadPlatformDoc({ status: "approved", pdf_path: "t/x.pdf" }, false)).toBe(true);
  });
});

describe("semáforo del checklist", () => {
  it("rojo si falta algo, amarillo con avisos, verde todo listo", () => {
    expect(checklistItemLight({ key: "a", label: "A", ok: false })).toBe("rojo");
    expect(checklistItemLight({ key: "a", label: "A", ok: true, warning: true })).toBe("amarillo");
    expect(checklistItemLight({ key: "a", label: "A", ok: true })).toBe("verde");
    expect(checklistLight([])).toBe("rojo");
    expect(checklistLight([{ key: "a", label: "A", ok: true }, { key: "b", label: "B", ok: false }])).toBe("rojo");
    expect(checklistLight([{ key: "a", label: "A", ok: true }, { key: "b", label: "B", ok: true, warning: true }])).toBe("amarillo");
    expect(checklistLight([{ key: "a", label: "A", ok: true }])).toBe("verde");
  });
});

describe("aviso de la emisión", () => {
  it("sin CUIT (hoy): Facturación pendiente", () => {
    const n = issuingNotice({ active_environment: null, has_cuit: false, ready: false });
    expect(n.tone).toBe("info");
    expect(n.title).toBe("Facturación pendiente: NinjaSoft todavía no emite facturas");
    expect(issuingNotice(null).title).toBe(n.title);
  });
  it("con CUIT sin el emisor listo: emisión apagada", () => {
    expect(issuingNotice({ active_environment: "homologacion", has_cuit: true, ready: false }).title).toBe("La emisión está apagada");
  });
  it("homologación lista: avisa que no es fiscal; producción lista: sin aviso", () => {
    expect(issuingNotice({ active_environment: "homologacion", has_cuit: true, ready: true }).title).toBe("Emitiendo en homologación");
    expect(issuingNotice({ active_environment: "produccion", has_cuit: true, ready: true }).tone).toBeNull();
  });
});
