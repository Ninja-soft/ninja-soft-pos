// =============================================================================
// FIS-003 (ADR-244): reenvío automático del comprobante con CAE por email.
//
// Cuando arca_apply_result aprueba la factura de una venta (o sale por CAEA)
// cuyo comprobante ya se le había mandado al cliente SIN CAE (provisorio), el
// worker llama a enqueueOnCae: la base decide y encola (arca_cae_email_enqueue:
// flag email_on_cae, envío previo, producción, idempotencia cae:{doc_id}).
// FIS-071 (ADR-256): el envío NO corre ahí. Al final del tick de arca_wsfe,
// sweepCaeEmails toma de a uno (arca_cae_email_claim: lease, revalida, encola lo
// que faltó), lo manda con el proveedor del negocio con timeout corto y lo
// cierra (arca_cae_email_finish: sent, o failed con backoff y tope).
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
  /** CAE, o el CAEA si el comprobante salió en contingencia (FIS-071). */
  cae: string;
  cae_vto: string | null;
  qr_url: string | null;
  /** FIS-071: 'CAE' (en línea) o 'CAEA' (contingencia). */
  emission_type?: string | null;
  /** FIS-071: intento que reservó arca_cae_email_claim (el cierre lo exige). */
  attempt?: number;
}

export type EnqueueResult = ({ queued: true } & CaeEmailPayload) | { queued: false; reason: string };

export type EnqueueOutcome = { outcome: "encolado"; email_id: string } | { outcome: "omitido"; reason: string };

/**
 * FIS-071: al aprobar (CAE o CAEA) el worker SÓLO encola (arca_cae_email_enqueue,
 * una llamada a la base). El envío lo hace el barrido (sweepCaeEmails) al final
 * del tick, con timeout corto: un SMTP colgado nunca demora la factura. Nunca lanza.
 */
export async function enqueueOnCae(
  deps: { enqueue(documentId: string): Promise<EnqueueResult> },
  documentId: string,
): Promise<EnqueueOutcome> {
  try {
    const q = await deps.enqueue(documentId);
    return q.queued ? { outcome: "encolado", email_id: q.email_id } : { outcome: "omitido", reason: q.reason };
  } catch (e) {
    return { outcome: "omitido", reason: `cola: ${errText(e, 200)}` };
  }
}

// ---------------------------------------------------------------------------
// Barrido (FIS-071)
// ---------------------------------------------------------------------------
/** Tope de intentos (espejo de c_max en arca_cae_email_claim / _finish). */
export const CAE_EMAIL_MAX_ATTEMPTS = 5;
/** Timeout de un envío: corto, para no comerse el tick de arca_wsfe. */
export const CAE_EMAIL_SEND_TIMEOUT_MS = 8_000;
/** Backoff después del intento n (espejo de arca_cae_email_finish): 2, 10, 30, 120 min. */
export function caeEmailBackoffMinutes(attempt: number): number {
  const steps = [2, 10, 30, 120];
  return steps[Math.min(Math.max(attempt, 1), steps.length) - 1]!;
}

export type FinishResult = { ok: true; subject?: string } | { ok: false; error: string };

export interface CaeSweepDeps {
  /** arca_cae_email_claim: encola lo que faltó, toma con lease y revalida. */
  claim(limit: number): Promise<CaeEmailPayload[]>;
  /** Manda el email con el proveedor del negocio (lanza si falla). Devuelve el asunto. */
  send(p: CaeEmailPayload): Promise<{ subject?: string } | void>;
  /** arca_cae_email_finish: sent, o failed con backoff / definitivo. */
  finish(p: CaeEmailPayload, r: FinishResult): Promise<void>;
}

export interface SweepSummary {
  claimed: number;
  sent: number;
  failed: number;
  error?: string;
}

function errText(e: unknown, n: number): string {
  return String(e instanceof Error ? e.message : e).slice(0, n);
}

export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, rej) => {
      t = setTimeout(() => rej(new Error(`${label}_timeout`)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

/**
 * Manda los reenvíos vencidos de a uno mientras quede presupuesto para un
 * envío completo (no toma uno que no llegue a cerrar: no gasta su intento).
 * Nunca lanza.
 */
export async function sweepCaeEmails(
  deps: CaeSweepDeps,
  opts: { deadline: number; now?: () => number; sendTimeoutMs?: number; max?: number },
): Promise<SweepSummary> {
  const now = opts.now ?? Date.now;
  const timeout = opts.sendTimeoutMs ?? CAE_EMAIL_SEND_TIMEOUT_MS;
  const max = opts.max ?? 20;
  const out: SweepSummary = { claimed: 0, sent: 0, failed: 0 };
  while (out.claimed < max && now() + timeout <= opts.deadline) {
    let batch: CaeEmailPayload[];
    try {
      batch = await deps.claim(1);
    } catch (e) {
      out.error = errText(e, 200);
      break;
    }
    if (!batch.length) break;
    for (const p of batch) {
      out.claimed++;
      let r: FinishResult;
      try {
        const res = await withTimeout(Promise.resolve(deps.send(p)), timeout, "cae_email_send");
        r = { ok: true, ...(res && res.subject ? { subject: res.subject } : {}) };
        out.sent++;
      } catch (e) {
        r = { ok: false, error: errText(e, 500) };
        out.failed++;
      }
      try {
        await deps.finish(p, r);
      } catch {
        // El cierre es bitácora: si falla, el lease vence y el claim lo cierra
        // o lo reintenta (puede duplicar un email ya entregado; ADR-256).
      }
    }
  }
  return out;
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
  // FIS-071: un comprobante de contingencia lleva CAEA.
  const code = String(p.emission_type ?? "").toUpperCase() === "CAEA" ? "CAEA" : "CAE";
  const rows: [string, string][] = [
    ["Comprobante", label],
    ["Fecha", fmtDate(p.cbte_fch)],
    ["Total", fmtMoney(p.imp_total)],
    [code, p.cae],
    [`Vencimiento del ${code}`, fmtDate(p.cae_vto)],
  ];
  const intro =
    "Te habíamos enviado el comprobante de tu compra antes de que ARCA autorizara la factura. Ya está autorizada: estos son sus datos.";
  const subject = `Tu factura de ${name} ya tiene ${code} (${label})`;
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
