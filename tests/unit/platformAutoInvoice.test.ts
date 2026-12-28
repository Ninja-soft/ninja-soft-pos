// FIS-053 (ADR-245): facturación automática de la plataforma. PDF en el
// servidor (pdf-lib inyectado) y orquestación del worker con fakes.
import { describe, expect, it, vi } from "vitest";
import * as PDFLib from "pdf-lib";
import {
  formatArsCents,
  formatDayAr,
  pdfSafeText,
  renderDocumentPdf,
  wrapText,
  type DocumentPdfModel,
  type PdfLib,
} from "@/supabase/functions/_shared/pdf/documentPdf";
import {
  NON_FISCAL_LEGEND,
  autoDocAttachmentRef,
  autoDocPath,
  buildAutoDocumentModel,
  formatCuitDigits,
  runAutoInvoiceBatch,
  type AutoDocItem,
  type AutoInvoiceDeps,
} from "@/supabase/functions/_shared/platformAutoInvoice";
import { ATTACHMENT_BUCKETS } from "@/supabase/functions/_shared/emailAttachments";

const lib = PDFLib as unknown as PdfLib;
const TENANT = "11111111-1111-4111-8111-111111111111";

function item(over: Partial<AutoDocItem> = {}): AutoDocItem {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    tenant_id: TENANT,
    source: "payment",
    trigger: "on_payment",
    amount_cents: 9_000_000,
    number: "NS-22222222AB",
    issued_on: "2026-12-28",
    document_id: null,
    tenant: { name: "Kiosco Ñandú", slug: "kiosco" },
    recipient: {
      razon_social: "Kiosco Ñandú SRL",
      doc_tipo: 80,
      doc_nro: "30712345679",
      iva_condition: "responsable_inscripto",
      domicilio: "Calle Falsa 123, Rosario",
    },
    issuer: {
      razon_social: "Ninja Soft",
      cuit: null,
      iva_condition: null,
      domicilio: null,
      environment: "homologation",
    },
    payment: {
      id: "p1",
      method: "transfer",
      provider: null,
      amount_cents: 9_000_000,
      paid_at: "2026-12-27T15:00:00Z",
      reference: "TRF-1",
    },
    charges: [
      {
        id: "c1",
        description: "Plan Pro · diciembre",
        kind: "subscription_period",
        period_start: "2026-12-01",
        period_end: "2026-12-31",
        due_date: "2026-12-10",
        total_cents: 9_000_000,
        applied_cents: 9_000_000,
        lines: [],
      },
    ],
    recipients: ["owner@test.local"],
    ...over,
  };
}

describe("utilidades del PDF", () => {
  it("formatea pesos y fechas al estilo argentino", () => {
    expect(formatArsCents(123456)).toBe("$ 1.234,56");
    expect(formatArsCents(5)).toBe("$ 0,05");
    expect(formatArsCents(-100000000)).toBe("-$ 1.000.000,00");
    expect(formatDayAr("2026-12-01")).toBe("01/12/2026");
    expect(formatDayAr("2026-12-27T15:00:00Z")).toBe("27/12/2026");
    expect(formatCuitDigits("30712345679")).toBe("30-71234567-9");
  });

  it("deja sólo texto que la fuente estándar puede dibujar", () => {
    expect(pdfSafeText("Ñandú · año\nnuevo")).toBe("Ñandú · año nuevo");
    expect(pdfSafeText("Pago 🚀 ok")).toBe("Pago ? ok");
    expect(pdfSafeText("€ “citas” — guion")).toBe("€ “citas” — guion");
    expect(pdfSafeText(null)).toBe("");
  });

  it("corta renglones por ancho, también palabras larguísimas", () => {
    const measure = (s: string) => s.length;
    expect(wrapText("uno dos tres cuatro", 8, measure)).toEqual(["uno dos", "tres", "cuatro"]);
    expect(wrapText("abcdefghij", 4, measure)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrapText("", 4, measure)).toEqual([""]);
  });
});

describe("renderDocumentPdf", () => {
  it("genera un PDF válido de una página con el modelo del pago", async () => {
    const model = buildAutoDocumentModel(item(), new Date("2026-12-28T12:00:00Z"));
    const bytes = await renderDocumentPdf(lib, model);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const doc = await PDFLib.PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getTitle()).toBe("Comprobante de pago NS-22222222AB");
    expect(bytes.length).toBeLessThan(5 * 1024 * 1024);
  });

  it("pagina cuando hay muchas líneas y acepta CAE (para FIS-003 / FIS-049)", async () => {
    const model: DocumentPdfModel = {
      title: "Factura",
      letter: "B",
      code: "COD. 006",
      number: "0003-00000042",
      issuedOn: "28/12/2026",
      issuer: { name: "Negocio de prueba", lines: ["CUIT 30-71234567-9"] },
      recipient: { name: "Consumidor Final" },
      lines: Array.from({ length: 120 }, (_, i) => ({
        description: `Producto ${i + 1} con una descripción bastante larga para que corte el renglón en dos`,
        qty: 2,
        unitCents: 1500,
        amountCents: 3000,
      })),
      totals: [{ label: "Total", cents: 360000, strong: true }],
      fiscal: { cae: "76123456789012", caeDue: "07/01/2027", qrUrl: "https://www.afip.gob.ar/fe/qr/?p=eyJ2ZXIiOjF9" },
      legend: null,
    };
    const bytes = await renderDocumentPdf(lib, model);
    const doc = await PDFLib.PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });
});

describe("buildAutoDocumentModel", () => {
  it("pago: una línea por deuda imputada, leyenda no fiscal y letra X", () => {
    const m = buildAutoDocumentModel(item());
    expect(m.title).toBe("Comprobante de pago");
    expect(m.letter).toBe("X");
    expect(m.legend).toBe(NON_FISCAL_LEGEND);
    expect(m.lines).toHaveLength(1);
    expect(m.lines[0]!.amountCents).toBe(9_000_000);
    expect(m.lines[0]!.detail).toContain("01/12/2026 al 31/12/2026");
    expect(m.totals.at(-1)).toEqual({ label: "Total pagado", cents: 9_000_000, strong: true });
    expect(m.recipient.lines).toContain("CUIT 30-71234567-9");
    expect(m.recipient.lines).toContain("IVA Responsable Inscripto");
    expect(m.meta).toContainEqual(["Medio de pago", "Transferencia"]);
  });

  it("pago parcial y pago con saldo a favor", () => {
    const m = buildAutoDocumentModel(
      item({
        amount_cents: 12_000_000,
        payment: { id: "p1", method: "cash", provider: null, amount_cents: 12_000_000, paid_at: null, reference: null },
        charges: [{ ...item().charges[0]!, total_cents: 15_000_000, applied_cents: 12_000_000 }],
      }),
    );
    expect(m.lines[0]!.detail).toContain("Pago parcial de $ 150.000,00");
    expect(m.totals.at(-1)!.cents).toBe(12_000_000);
    const surplus = buildAutoDocumentModel(
      item({ payment: { ...item().payment!, amount_cents: 10_000_000 }, amount_cents: 10_000_000 }),
    );
    expect(surplus.totals[0]).toEqual({ label: "Imputado a deudas", cents: 9_000_000 });
  });

  it("cargo: detalla las líneas del cargo", () => {
    const m = buildAutoDocumentModel(
      item({
        source: "charge",
        trigger: "on_charge",
        payment: null,
        charges: [
          {
            ...item().charges[0]!,
            applied_cents: null,
            lines: [
              { description: "Plan Pro", qty: 1, unit_cents: 10_000_000, amount_cents: 10_000_000 },
              { description: "Descuento", qty: null, unit_cents: null, amount_cents: -1_000_000 },
            ],
          },
        ],
      }),
    );
    expect(m.title).toBe("Comprobante de cargo");
    expect(m.lines.map((l) => l.amountCents)).toEqual([10_000_000, -1_000_000]);
    expect(m.totals).toEqual([{ label: "Total", cents: 9_000_000, strong: true }]);
  });

  it("con documento fiscal enlazado (FIS-048) no lleva la leyenda no fiscal", () => {
    const m = buildAutoDocumentModel(item({ document_id: "33333333-3333-4333-8333-333333333333" }));
    expect(m.legend).toBeNull();
    expect(m.letter).toBeNull();
  });

  it("el adjunto va a la carpeta del negocio en el bucket de la cola (ADR-236)", () => {
    const ref = autoDocAttachmentRef(item());
    expect(ATTACHMENT_BUCKETS).toContain(ref.bucket);
    expect(ref.path).toBe(`${TENANT}/platform-billing/22222222-2222-4222-8222-222222222222.pdf`);
    expect(autoDocPath(item())).toBe(ref.path);
    expect(ref.filename).toBe("comprobante-de-pago-NS-22222222AB.pdf");
    expect(ref.content_type).toBe("application/pdf");
  });
});

describe("runAutoInvoiceBatch", () => {
  function fakes(items: AutoDocItem[], over: Partial<AutoInvoiceDeps> = {}) {
    const d = {
      claim: vi.fn(async () => ({ items })),
      renderPdf: vi.fn(async (m: DocumentPdfModel) => renderDocumentPdf(lib, m)),
      upload: vi.fn(async () => undefined),
      complete: vi.fn(async () => ({ status: "sent", emails: 1 })),
      fail: vi.fn(async () => "scheduled"),
      ...over,
    };
    return d;
  }

  it("arma, sube y encola un email por documento", async () => {
    const d = fakes([item(), item({ id: "44444444-4444-4444-8444-444444444444" })]);
    const r = await runAutoInvoiceBatch(d, 5);
    expect(d.claim).toHaveBeenCalledWith(5);
    expect(r).toMatchObject({ claimed: 2, sent: 2, emails: 2, failed: 0, errors: [] });
    expect(d.upload).toHaveBeenCalledTimes(2);
    const [ref, bytes] = (d.upload as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [{ path: string }, Uint8Array];
    expect(ref.path).toBe(autoDocPath(item()));
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    expect(d.complete).toHaveBeenCalledWith(item().id, autoDocAttachmentRef(item()));
  });

  it("si falla la subida, reintenta por platform_auto_invoice_fail y sigue con el resto", async () => {
    let n = 0;
    const d = fakes([item(), item({ id: "55555555-5555-4555-8555-555555555555" })], {
      upload: vi.fn(async () => {
        if (n++ === 0) throw new Error("upload_failed: boom");
      }),
    });
    const r = await runAutoInvoiceBatch(d);
    expect(d.fail).toHaveBeenCalledWith(item().id, "upload_failed: boom");
    expect(d.complete).toHaveBeenCalledTimes(1);
    expect(r.sent).toBe(1);
    expect(r.errors).toEqual([{ id: item().id, error: "upload_failed: boom" }]);
  });

  it("cuenta los cancelados mientras se armaba el PDF y el interruptor apagado", async () => {
    const d = fakes([item()], { complete: vi.fn(async () => ({ status: "cancelled", emails: 0 })) });
    expect((await runAutoInvoiceBatch(d)).cancelled).toBe(1);
    const off = fakes([], { claim: vi.fn(async () => ({ items: [], skipped: "disabled" })) });
    expect(await runAutoInvoiceBatch(off)).toMatchObject({ skipped: "disabled", claimed: 0 });
    expect(off.renderPdf).not.toHaveBeenCalled();
  });
});
