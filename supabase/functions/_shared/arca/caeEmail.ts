// =============================================================================
// FIS-003 (ADR-244): reenvío automático del comprobante con CAE por email.
//
// Cuando arca_apply_result aprueba la factura de una venta cuyo comprobante ya
// se le había mandado al cliente SIN CAE (provisorio), el worker llama a
// resendOnCae: la base decide y encola (arca_cae_email_enqueue: flag
// email_on_cae, envío previo, producción, idempotencia cae:{doc_id}) y acá se
// arma y se manda el email con el proveedor del negocio.
//
// Sin dependencias de Supabase ni de red: la cola, el mailer y el cierre se
// inyectan (los tests usan un mailer falso). El PDF se arma en el navegador,
// así que este email no lo adjunta: lleva los datos de la factura y el enlace
// de verificación de ARCA.
// TODO(FIS-053 · ADR-245): cuando exista el helper de PDF de factura del
// servidor, sumar el adjunto en `send` (arca_wsfe/caeEmailDeps): SendArgs ya
// acepta `attachments` (sendTenantEmail) y FIS-052 (ADR-236) dejó la cola con
// adjuntos (_shared/emailAttachments.ts). La idempotencia y la cola no cambian.
// =============================================================================

export interface CaeEmailPayload {
  email_id: string;
  idempotency_key: string;
  document_id: string;
  tenant_id: string;
  store_id?: string | null;
  sale_id: string;
  sale_number: number | string | null;
  to: string;
  cbte_letter: string | null;
  cbte_tipo: number | null;
  pto_vta: number | null;
  cbte_nro: number | null;
  cbte_fch: string | null;
  imp_total: number | string | null;
  cae: string;
  cae_vto: string | null;
  qr_url: string | null;
}

export type EnqueueResult = ({ queued: true } & CaeEmailPayload) | { queued: false; reason: string };

export type CaeEmailOutcome =
  | { outcome: "enviado"; email_id: string }
  | { outcome: "fallido"; email_id: string; error: string }
  | { outcome: "omitido"; reason: string };

export interface CaeEmailDeps {
  /** arca_cae_email_enqueue: decide, encola y reserva la idempotencia. */
  enqueue(documentId: string): Promise<EnqueueResult>;
  /** Manda el email con el proveedor del negocio (lanza si falla). */
  send(p: CaeEmailPayload): Promise<void>;
  /** Cierra la cola: system_emails, evento fiscal y auditoría. */
  finish(p: CaeEmailPayload, r: { ok: true } | { ok: false; error: string }): Promise<void>;
}

/**
 * Reenvío del comprobante con CAE de un documento recién aprobado. Nunca lanza:
 * el email jamás afecta la factura.
 */
export async function resendOnCae(deps: CaeEmailDeps, documentId: string): Promise<CaeEmailOutcome> {
  let q: EnqueueResult;
  try {
    q = await deps.enqueue(documentId);
  } catch (e) {
    return { outcome: "omitido", reason: `cola: ${String(e instanceof Error ? e.message : e).slice(0, 200)}` };
  }
  if (!q.queued) return { outcome: "omitido", reason: q.reason };
  const { queued: _q, ...payload } = q;
  let result: CaeEmailOutcome;
  try {
    await deps.send(payload);
    result = { outcome: "enviado", email_id: payload.email_id };
  } catch (e) {
    result = { outcome: "fallido", email_id: payload.email_id, error: String(e instanceof Error ? e.message : e).slice(0, 500) };
  }
  try {
    await deps.finish(payload, result.outcome === "enviado" ? { ok: true } : { ok: false, error: (result as { error: string }).error });
  } catch {
    // El cierre es bitácora: si falla, el email ya salió (o no) igual.
  }
  return result;
}

// ---------------------------------------------------------------------------
// Contenido
// ---------------------------------------------------------------------------
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = "#09051C";

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** "Factura B 0001-00000123". */
export function cbteLabel(p: Pick<CaeEmailPayload, "cbte_letter" | "pto_vta" | "cbte_nro">): string {
  const letter = (p.cbte_letter ?? "").trim().toUpperCase();
  const num = `${String(p.pto_vta ?? 0).padStart(4, "0")}-${String(p.cbte_nro ?? 0).padStart(8, "0")}`;
  return `Factura${letter ? ` ${letter}` : ""} ${num}`;
}

/** AAAA-MM-DD → DD/MM/AAAA (cualquier otra cosa, tal cual). */
export function fmtDate(iso: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? "");
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso ?? "");
}

export function fmtMoney(v: number | string | null): string {
  const n = Number(v ?? 0);
  return `$ ${new Intl.NumberFormat("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number.isFinite(n) ? n : 0)}`;
}

/** Sólo el enlace de verificación oficial de ARCA (https, dominio afip/arca). */
export function safeArcaUrl(u: string | null): string | null {
  if (!u) return null;
  try {
    const url = new URL(u);
    if (url.protocol !== "https:") return null;
    return /(^|\.)(afip\.gob\.ar|arca\.gob\.ar)$/.test(url.hostname) ? url.toString() : null;
  } catch {
    return null;
  }
}

export interface CaeEmailBrand {
  /** Nombre del negocio (sin escapar). */
  name: string;
  accent?: string | null;
  logoUrl?: string | null;
}

export function buildCaeEmail(p: CaeEmailPayload, brand: CaeEmailBrand): { subject: string; html: string; text: string } {
  // deno-lint-ignore no-control-regex
  const name = (brand.name || "").replace(/[\x00-\x1f\x7f]+/g, " ").trim() || "NinjaSoft POS";
  const accent = /^#[0-9a-fA-F]{6}$/.test(brand.accent ?? "") ? String(brand.accent).toLowerCase() : "#111827";
  const label = cbteLabel(p);
  const verify = safeArcaUrl(p.qr_url);
  const rows: [string, string][] = [
    ["Comprobante", label],
    ["Fecha", fmtDate(p.cbte_fch)],
    ["Total", fmtMoney(p.imp_total)],
    ["CAE", p.cae],
    ["Vencimiento del CAE", fmtDate(p.cae_vto)],
  ];
  const intro =
    "Te habíamos enviado el comprobante de tu compra antes de que ARCA autorizara la factura. Ya está autorizada: estos son sus datos.";
  const subject = `Tu factura de ${name} ya tiene CAE (${label})`;
  const text = [
    `${name}`,
    "",
    intro,
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    ...(verify ? ["", `Verificala en ARCA: ${verify}`] : []),
  ].join("\n");
  const safeLogo = brand.logoUrl && /^https:\/\//.test(brand.logoUrl) ? escapeHtml(brand.logoUrl) : "";
  const head = safeLogo
    ? `<img src="${safeLogo}" alt="${escapeHtml(name)}" height="48" style="display:block;margin:0 auto;height:48px;width:auto;max-width:200px;border:0" />`
    : "";
  const table = rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:8px 0;font-size:13px;color:#6b7280">${escapeHtml(k)}</td>` +
        `<td style="padding:8px 0;font-size:14px;font-weight:600;color:${INK};text-align:right">${escapeHtml(v)}</td></tr>`,
    )
    .join("");
  const button = verify
    ? `<p style="margin:24px 0 0;text-align:center"><a href="${escapeHtml(verify)}" target="_blank" style="display:inline-block;padding:12px 20px;border-radius:10px;background:${accent};color:#ffffff;font-weight:700;font-size:14px;text-decoration:none">Verificar en ARCA</a></p>`
    : "";
  const html =
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(name)}</title></head>` +
    `<body style="margin:0;padding:0;background:#f3f2f8">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f2f8"><tr><td align="center" style="padding:28px 12px 40px">` +
    `<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;font-family:${FONT}">` +
    `<tr><td height="6" style="height:6px;line-height:6px;font-size:6px;background:${accent};border-radius:20px 20px 0 0">&nbsp;</td></tr>` +
    `<tr><td style="background:#ffffff;border-radius:0 0 20px 20px;padding:32px 36px;text-align:center">` +
    head +
    `<p style="margin:14px 0 0;font-size:19px;font-weight:800;color:${INK}">${escapeHtml(name)}</p>` +
    `<p style="margin:20px 0 8px;font-size:12px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#6b7280">Factura autorizada por ARCA</p>` +
    `<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#374151">${escapeHtml(intro)}</p>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #f0eff5;border-bottom:1px solid #f0eff5">${table}</table>` +
    button +
    `</td></tr>` +
    `<tr><td align="center" style="padding:24px 0 0;font-size:12px;color:#9ca3af">Enviado con NinjaPos</td></tr>` +
    `</table></td></tr></table></body></html>`;
  return { subject, html, text };
}
