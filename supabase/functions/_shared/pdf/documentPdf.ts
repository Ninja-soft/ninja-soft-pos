// =============================================================================
// PDF de un comprobante en el servidor (FIS-053 · ADR-245).
//
// Arma una hoja A4 con: emisor, título (y letra / código si es fiscal), número
// y fecha, receptor, datos de la operación, líneas, totales, CAE + QR (si es
// fiscal) y una leyenda. Reutilizable para cualquier comprobante:
//   · platform_auto_invoice (FIS-053): comprobante de pago / de cargo de la
//     plataforma, NO fiscal mientras no exista platform_documents (FIS-048/049);
//   · el reenvío con CAE del comprobante del negocio (FIS-003) o el worker de
//     platform_invoicing (FIS-049): pasan `fiscal` con el CAE y el PNG del QR.
//
// pdf-lib se INYECTA (`lib`): la Edge pasa `npm:pdf-lib@1.17.1` y los tests de
// vitest el paquete `pdf-lib` de node_modules. Así este módulo no importa nada
// de npm:/esm.sh y lo comparten Deno y Node.
// Fuentes estándar (Helvetica, WinAnsi): todo texto pasa por pdfSafeText.
// =============================================================================

// --- Interfaz mínima de pdf-lib que usamos --------------------------------------
export interface PdfFont {
  widthOfTextAtSize(text: string, size: number): number;
}
export interface PdfImage {
  width: number;
  height: number;
}
export interface PdfColor {
  readonly type?: unknown;
}
export interface PdfPage {
  getSize(): { width: number; height: number };
  drawText(
    text: string,
    opts: { x: number; y: number; size: number; font: PdfFont; color?: PdfColor },
  ): void;
  drawLine(opts: {
    start: { x: number; y: number };
    end: { x: number; y: number };
    thickness?: number;
    color?: PdfColor;
  }): void;
  drawRectangle(opts: {
    x: number;
    y: number;
    width: number;
    height: number;
    borderColor?: PdfColor;
    borderWidth?: number;
    color?: PdfColor;
  }): void;
  drawImage(image: PdfImage, opts: { x: number; y: number; width: number; height: number }): void;
}
export interface PdfDoc {
  addPage(size?: [number, number]): PdfPage;
  embedFont(name: string): Promise<PdfFont>;
  embedPng(png: Uint8Array): Promise<PdfImage>;
  setTitle(t: string): void;
  setAuthor(a: string): void;
  setProducer(p: string): void;
  setCreator(c: string): void;
  setCreationDate(d: Date): void;
  setModificationDate(d: Date): void;
  save(opts?: { useObjectStreams?: boolean }): Promise<Uint8Array>;
}
export interface PdfLib {
  PDFDocument: { create(): Promise<PdfDoc> };
  StandardFonts: { Helvetica: string; HelveticaBold: string };
  rgb(r: number, g: number, b: number): PdfColor;
}

// --- Modelo ------------------------------------------------------------------------
export interface DocumentPdfParty {
  name: string;
  /** Renglones debajo del nombre: CUIT, condición de IVA, domicilio. */
  lines?: Array<string | null | undefined>;
}

export interface DocumentPdfLine {
  description: string;
  detail?: string | null;
  qty?: number | null;
  unitCents?: number | null;
  amountCents: number;
}

export interface DocumentPdfTotal {
  label: string;
  cents: number;
  strong?: boolean;
}

export interface DocumentPdfFiscal {
  cae: string;
  /** Vencimiento del CAE, DD/MM/AAAA. */
  caeDue: string;
  /** URL del QR de ARCA (se imprime si no hay PNG). */
  qrUrl?: string | null;
  /** PNG del QR ya renderizado. */
  qrPng?: Uint8Array | null;
  /**
   * FIS-049: módulos del QR (modules[y][x] = oscuro), dibujados como
   * rectángulos vectoriales cuando no hay PNG (encodeQr de qrcode.ts).
   */
  qrModules?: boolean[][] | null;
}

export interface DocumentPdfModel {
  /** "Recibo de pago", "Factura", "Nota de crédito"… */
  title: string;
  /** Letra fiscal (A / B / C) o X; null = sin recuadro. */
  letter?: string | null;
  /** "COD. 011" debajo de la letra. */
  code?: string | null;
  number: string;
  /** DD/MM/AAAA */
  issuedOn: string;
  issuer: DocumentPdfParty;
  recipient: DocumentPdfParty;
  /** Pares etiqueta / valor (período, vencimiento, medio de pago…). */
  meta?: Array<[string, string]>;
  lines: DocumentPdfLine[];
  totals: DocumentPdfTotal[];
  fiscal?: DocumentPdfFiscal | null;
  /** Leyenda destacada (p. ej. "Documento no válido como factura"). */
  legend?: string | null;
  footer?: string | null;
  /** Fecha fija para los metadatos (tests reproducibles). */
  createdAt?: Date;
}

// --- Utilidades puras ------------------------------------------------------------
// Caracteres de cp1252 fuera de Latin-1 que la fuente estándar sí codifica.
const CP1252_EXTRA = new Set(
  "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ".split(""),
);

/** Deja sólo lo que la fuente estándar (WinAnsi) puede dibujar. */
export function pdfSafeText(s: string | null | undefined): string {
  let out = "";
  for (const ch of String(s ?? "").normalize("NFC")) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === "\n" || ch === "\r" || ch === "\t") out += " ";
    else if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || CP1252_EXTRA.has(ch)) out += ch;
    else out += "?";
  }
  return out.replace(/ {2,}/g, " ").trim();
}

/** $ 1.234,56 (centavos → pesos, formato argentino). */
export function formatArsCents(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(Math.round(cents));
  const int = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const dec = (abs % 100).toString().padStart(2, "0");
  return `${neg ? "-" : ""}$ ${int},${dec}`;
}

/** AAAA-MM-DD (o ISO con hora) → DD/MM/AAAA. Cualquier otra cosa queda igual. */
export function formatDayAr(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso ?? "");
}

/** Corta un texto en renglones que entran en `maxWidth`. */
export function wrapText(text: string, maxWidth: number, measure: (s: string) => number): string[] {
  const words = text.split(" ").filter((w) => w !== "");
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (measure(next) <= maxWidth) {
      cur = next;
      continue;
    }
    if (cur) lines.push(cur);
    // Palabra más larga que el renglón: se corta por caracteres.
    let piece = w;
    while (measure(piece) > maxWidth && piece.length > 1) {
      let n = piece.length - 1;
      while (n > 1 && measure(piece.slice(0, n)) > maxWidth) n--;
      lines.push(piece.slice(0, n));
      piece = piece.slice(n);
    }
    cur = piece;
  }
  if (cur) lines.push(cur);
  return lines.length > 0 ? lines : [""];
}

// --- Render -----------------------------------------------------------------------
const A4: [number, number] = [595.28, 841.89];
const M = 40; // margen

/** Renderiza el comprobante y devuelve los bytes del PDF. */
export async function renderDocumentPdf(lib: PdfLib, model: DocumentPdfModel): Promise<Uint8Array> {
  const doc = await lib.PDFDocument.create();
  const font = await doc.embedFont(lib.StandardFonts.Helvetica);
  const bold = await doc.embedFont(lib.StandardFonts.HelveticaBold);
  const ink = lib.rgb(0.035, 0.02, 0.11);
  const muted = lib.rgb(0.42, 0.45, 0.5);
  const rule = lib.rgb(0.85, 0.85, 0.88);
  const accent = lib.rgb(1, 0.35, 0.12);

  const title = pdfSafeText(model.title);
  const created = model.createdAt ?? new Date();
  doc.setTitle(`${title} ${pdfSafeText(model.number)}`);
  doc.setAuthor(pdfSafeText(model.issuer.name));
  doc.setProducer("NinjaPos");
  doc.setCreator("NinjaPos");
  doc.setCreationDate(created);
  doc.setModificationDate(created);

  let page = doc.addPage(A4);
  const { width, height } = page.getSize();
  const right = width - M;
  let y = height - M;

  const text = (s: string, x: number, size: number, f: PdfFont = font, color: PdfColor = ink) =>
    page.drawText(pdfSafeText(s), { x, y, size, font: f, color });
  const textRight = (s: string, xRight: number, size: number, f: PdfFont = font, color: PdfColor = ink) => {
    const t = pdfSafeText(s);
    page.drawText(t, { x: xRight - f.widthOfTextAtSize(t, size), y, size, font: f, color });
  };
  const hr = () => {
    page.drawLine({ start: { x: M, y }, end: { x: right, y }, thickness: 0.7, color: rule });
  };
  const ensure = (needed: number) => {
    if (y - needed >= M + 30) return;
    page = doc.addPage(A4);
    y = height - M;
  };

  // Encabezado: emisor a la izquierda, letra al centro, título a la derecha.
  const headTop = y;
  text(model.issuer.name, M, 14, bold);
  y -= 16;
  for (const l of model.issuer.lines ?? []) {
    if (!l) continue;
    text(l, M, 9, font, muted);
    y -= 12;
  }
  const leftBottom = y;

  y = headTop;
  if (model.letter) {
    const box = 40;
    const bx = width / 2 - box / 2;
    page.drawRectangle({ x: bx, y: y - box + 12, width: box, height: box, borderColor: ink, borderWidth: 1.2 });
    const letter = pdfSafeText(model.letter).slice(0, 1);
    page.drawText(letter, {
      x: width / 2 - bold.widthOfTextAtSize(letter, 24) / 2,
      y: y - 18,
      size: 24,
      font: bold,
      color: ink,
    });
    if (model.code) {
      const code = pdfSafeText(model.code);
      page.drawText(code, {
        x: width / 2 - font.widthOfTextAtSize(code, 7) / 2,
        y: y - box + 2,
        size: 7,
        font,
        color: muted,
      });
    }
  }
  textRight(title, right, 16, bold);
  y -= 18;
  textRight(`N° ${model.number}`, right, 10);
  y -= 13;
  textRight(`Fecha: ${model.issuedOn}`, right, 10, font, muted);
  y -= 13;

  y = Math.min(y, leftBottom) - 8;
  hr();
  y -= 16;

  // Receptor y datos de la operación.
  text("Cliente", M, 8, bold, muted);
  y -= 13;
  text(model.recipient.name, M, 11, bold);
  y -= 13;
  for (const l of model.recipient.lines ?? []) {
    if (!l) continue;
    text(l, M, 9, font, muted);
    y -= 12;
  }
  for (const [k, v] of model.meta ?? []) {
    text(`${k}:`, M, 9, bold, muted);
    text(v, M + 110, 9);
    y -= 12;
  }
  y -= 6;
  hr();
  y -= 16;

  // Líneas.
  const colAmount = right;
  const colUnit = right - 90;
  const colQty = right - 170;
  const descWidth = colQty - 20 - M;
  const showQty = model.lines.some((l) => l.qty != null && l.unitCents != null);
  text("Descripción", M, 8, bold, muted);
  if (showQty) {
    textRight("Cant.", colQty, 8, bold, muted);
    textRight("Unitario", colUnit, 8, bold, muted);
  }
  textRight("Importe", colAmount, 8, bold, muted);
  y -= 14;
  const measure = (s: string) => font.widthOfTextAtSize(s, 9.5);
  for (const line of model.lines) {
    const rows = wrapText(pdfSafeText(line.description), showQty ? descWidth : colAmount - 100 - M, measure);
    const detail = line.detail ? wrapText(pdfSafeText(line.detail), descWidth, (s) => font.widthOfTextAtSize(s, 8)) : [];
    ensure(12 * rows.length + 10 * detail.length + 6);
    rows.forEach((r, i) => {
      text(r, M, 9.5);
      if (i === 0) {
        if (showQty && line.qty != null && line.unitCents != null) {
          textRight(String(line.qty).replace(".", ","), colQty, 9.5);
          textRight(formatArsCents(line.unitCents), colUnit, 9.5);
        }
        textRight(formatArsCents(line.amountCents), colAmount, 9.5);
      }
      y -= 12;
    });
    for (const d of detail) {
      text(d, M + 8, 8, font, muted);
      y -= 10;
    }
    y -= 4;
  }
  ensure(20 + 16 * model.totals.length);
  hr();
  y -= 16;

  // Totales.
  for (const t of model.totals) {
    const size = t.strong ? 12 : 10;
    const f = t.strong ? bold : font;
    textRight(t.label, colUnit, size, f, t.strong ? ink : muted);
    textRight(formatArsCents(t.cents), colAmount, size, f);
    y -= size + 6;
  }
  y -= 8;

  // CAE + QR.
  if (model.fiscal) {
    ensure(110);
    const qrSize = 90;
    const modules = model.fiscal.qrModules && model.fiscal.qrModules.length > 0 ? model.fiscal.qrModules : null;
    const hasQr = Boolean((model.fiscal.qrPng && model.fiscal.qrPng.length > 0) || modules);
    if (model.fiscal.qrPng && model.fiscal.qrPng.length > 0) {
      const img = await doc.embedPng(model.fiscal.qrPng);
      page.drawImage(img, { x: M, y: y - qrSize, width: qrSize, height: qrSize });
    } else if (modules) {
      // Zona de silencio de 4 módulos dentro del recuadro (los lectores la necesitan).
      const n = modules.length;
      const mod = qrSize / (n + 8);
      const off = 4 * mod;
      for (let qy = 0; qy < n; qy++) {
        const row = modules[qy] ?? [];
        for (let qx = 0; qx < n; qx++) {
          if (!row[qx]) continue;
          page.drawRectangle({ x: M + off + qx * mod, y: y - off - (qy + 1) * mod, width: mod + 0.05, height: mod + 0.05, color: ink });
        }
      }
    }
    const tx = hasQr ? M + qrSize + 14 : M;
    const top = y;
    y -= 14;
    text(`CAE: ${model.fiscal.cae}`, tx, 10, bold);
    y -= 13;
    text(`Vencimiento del CAE: ${model.fiscal.caeDue}`, tx, 9, font, muted);
    y -= 13;
    if (!hasQr && model.fiscal.qrUrl) {
      for (const r of wrapText(pdfSafeText(model.fiscal.qrUrl), right - tx, (s) => font.widthOfTextAtSize(s, 7))) {
        text(r, tx, 7, font, muted);
        y -= 9;
      }
    }
    y = Math.min(y, top - qrSize) - 10;
  }

  // Leyenda y pie.
  if (model.legend) {
    const rows = wrapText(pdfSafeText(model.legend), right - M, (s) => bold.widthOfTextAtSize(s, 10));
    ensure(14 * rows.length + 4);
    for (const r of rows) {
      text(r, M, 10, bold, accent);
      y -= 14;
    }
  }
  if (model.footer) {
    const rows = wrapText(pdfSafeText(model.footer), right - M, (s) => font.widthOfTextAtSize(s, 8));
    ensure(10 * rows.length + 4);
    y -= 4;
    for (const r of rows) {
      text(r, M, 8, font, muted);
      y -= 10;
    }
  }

  return await doc.save({ useObjectStreams: false });
}
