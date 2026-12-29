// =============================================================================
// Adjuntos de la cola de emails de sistema (FIS-052 · ADR-236).
//
// system_emails.attachments guarda REFERENCIAS a Storage, nunca el binario:
//   [{ bucket, path, filename, content_type }]
// process_pending_emails las resuelve al despachar: descarga con service_role,
// codifica en base64 y las pasa a Resend / SMTP. Tope: 5 MB por email (suma de
// los archivos). Si un archivo no existe, falla la descarga o se pasa del tope,
// el email sale igual SIN ese adjunto, con un link firmado (si se puede firmar)
// y un evento de error (ops_incidents, source 'edge').
//
// Sólo buckets privados de la lista ATTACHMENT_BUCKETS: aunque la columna la
// escriben service_role y funciones definer, el despachador lee con
// service_role y no debe servir de puente a cualquier bucket.
//
// Módulo puro (sin npm:/esm.sh): lo importan la Edge y los tests de vitest.
// =============================================================================

// deno-lint-ignore no-explicit-any
type Admin = any;

/** Buckets desde los que la cola puede adjuntar (todos privados). */
export const ATTACHMENT_BUCKETS: readonly string[] = [
  "system-email-attachments",
];
/** Tope de bytes adjuntos por email (suma, antes de base64). */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** Tope de adjuntos por email (también lo exige el CHECK de la columna). */
export const MAX_ATTACHMENTS = 10;
/** Validez del link firmado que reemplaza a un adjunto que no salió (72 h:
 * es un token al portador, se acota). */
export const SIGNED_URL_TTL_S = 72 * 3600;
/** Tipos que se declaran al proveedor (los mismos que acepta el bucket). */
export const ATTACHMENT_CONTENT_TYPES: readonly string[] = [
  "application/pdf",
  "application/xml",
  "text/xml",
  "text/plain",
  "text/csv",
  "image/png",
  "image/jpeg",
];

export interface AttachmentRef {
  bucket: string;
  path: string;
  filename: string;
  content_type: string;
}

export interface ResolvedAttachment {
  filename: string;
  /** base64 crudo (sin prefijo data:). */
  content: string;
  contentType: string;
}

export interface AttachmentProblem {
  filename: string;
  bucket: string;
  path: string;
  reason:
    | "invalid_ref"
    | "bucket_not_allowed"
    | "foreign_path"
    | "not_found"
    | "too_large";
  signedUrl: string | null;
}

export interface ResolveResult {
  attachments: ResolvedAttachment[];
  problems: AttachmentProblem[];
}

// deno-lint-ignore no-control-regex
const CTRL = /[\x00-\x1f\x7f]/;

function cleanFilename(name: string): string {
  // deno-lint-ignore no-control-regex
  return name
    .replace(/[\x00-\x1f\x7f"\\/]+/g, "_")
    .trim()
    .slice(0, 200);
}

/**
 * Valida la lista cruda de la columna. Devuelve las referencias válidas y las
 * inválidas como problema (el email no se frena por una referencia mala).
 * La primera carpeta de la ruta tiene que ser el negocio de la fila
 * (`tenantId`) o `platform`: el despachador lee con service_role y no puede
 * mandar el archivo de un negocio en el email de otro.
 */
export function parseAttachmentRefs(
  raw: unknown,
  tenantId: string | null = null,
): {
  refs: AttachmentRef[];
  invalid: AttachmentProblem[];
} {
  const refs: AttachmentRef[] = [];
  const invalid: AttachmentProblem[] = [];
  if (!Array.isArray(raw)) return { refs, invalid };
  for (const item of raw.slice(0, MAX_ATTACHMENTS)) {
    const o = (item ?? {}) as Record<string, unknown>;
    const bucket = typeof o.bucket === "string" ? o.bucket.trim() : "";
    const path = typeof o.path === "string" ? o.path.trim() : "";
    const filename =
      typeof o.filename === "string" ? cleanFilename(o.filename) : "";
    const ctRaw =
      typeof o.content_type === "string"
        ? o.content_type.trim().toLowerCase()
        : "";
    const ct = ATTACHMENT_CONTENT_TYPES.includes(ctRaw)
      ? ctRaw
      : "application/octet-stream";
    const badPath =
      !path ||
      path.length > 500 ||
      path.startsWith("/") ||
      path.split("/").some((seg) => seg === ".." || seg === ".") ||
      CTRL.test(path);
    if (!bucket || badPath || !filename) {
      invalid.push({
        filename: filename || "adjunto",
        bucket,
        path,
        reason: "invalid_ref",
        signedUrl: null,
      });
      continue;
    }
    if (!ATTACHMENT_BUCKETS.includes(bucket)) {
      invalid.push({
        filename,
        bucket,
        path,
        reason: "bucket_not_allowed",
        signedUrl: null,
      });
      continue;
    }
    const owner = path.split("/")[0];
    if (owner !== "platform" && (!tenantId || owner !== tenantId)) {
      invalid.push({
        filename,
        bucket,
        path,
        reason: "foreign_path",
        signedUrl: null,
      });
      continue;
    }
    refs.push({ bucket, path, filename, content_type: ct });
  }
  return { refs, invalid };
}

/** base64 de bytes, por bloques (btoa existe en Deno y en Node 16+). */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

async function signedUrlOrNull(
  admin: Admin,
  ref: AttachmentRef,
): Promise<string | null> {
  try {
    const { data, error } = await admin.storage
      .from(ref.bucket)
      .createSignedUrl(ref.path, SIGNED_URL_TTL_S, { download: ref.filename });
    if (error || !data?.signedUrl) return null;
    return String(data.signedUrl);
  } catch (_) {
    return null;
  }
}

/**
 * Descarga las referencias con el cliente service_role. Lo que no se puede
 * adjuntar vuelve en `problems` con su link firmado (o null).
 */
export async function resolveAttachments(
  admin: Admin,
  raw: unknown,
  tenantId: string | null,
  maxBytes = MAX_ATTACHMENT_BYTES,
): Promise<ResolveResult> {
  const { refs, invalid } = parseAttachmentRefs(raw, tenantId);
  const attachments: ResolvedAttachment[] = [];
  const problems: AttachmentProblem[] = [...invalid];
  let total = 0;
  for (const ref of refs) {
    let bytes: Uint8Array | null = null;
    try {
      const { data, error } = await admin.storage
        .from(ref.bucket)
        .download(ref.path);
      if (!error && data)
        bytes = new Uint8Array(await (data as Blob).arrayBuffer());
    } catch (_) {
      bytes = null;
    }
    if (!bytes) {
      problems.push({
        ...pick(ref),
        reason: "not_found",
        signedUrl: await signedUrlOrNull(admin, ref),
      });
      continue;
    }
    if (total + bytes.length > maxBytes) {
      problems.push({
        ...pick(ref),
        reason: "too_large",
        signedUrl: await signedUrlOrNull(admin, ref),
      });
      continue;
    }
    total += bytes.length;
    attachments.push({
      filename: ref.filename,
      content: bytesToBase64(bytes),
      contentType: ref.content_type,
    });
  }
  return { attachments, problems };
}

function pick(ref: AttachmentRef) {
  return { filename: ref.filename, bucket: ref.bucket, path: ref.path };
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Agrega al HTML un bloque con los adjuntos que no salieron: link firmado si
 * existe, o el aviso de que no está disponible. Va antes de </body> si lo hay.
 */
export function appendAttachmentNotice(
  html: string,
  problems: AttachmentProblem[],
): string {
  if (!problems.length) return html;
  const items = problems
    .map((p) =>
      p.signedUrl
        ? `<li><a href="${esc(p.signedUrl)}">${esc(p.filename)}</a></li>`
        : `<li>${esc(p.filename)} (no disponible; pedilo respondiendo este email)</li>`,
    )
    .join("");
  const block =
    `<div style="margin:16px 0;padding:12px;border:1px solid #ddd;border-radius:8px;font-family:sans-serif;font-size:14px">` +
    `<p style="margin:0 0 8px">Algunos archivos no se pudieron adjuntar. Descargalos acá (link válido por 72 horas):</p>` +
    `<ul style="margin:0;padding-left:20px">${items}</ul></div>`;
  const i = html.toLowerCase().lastIndexOf("</body>");
  return i >= 0 ? html.slice(0, i) + block + html.slice(i) : html + block;
}

/** Cuerpo JSON de POST https://api.resend.com/emails. */
export function buildResendBody(
  from: string,
  args: {
    to: string;
    subject: string;
    html: string;
    attachments?: ResolvedAttachment[];
  },
): Record<string, unknown> {
  return {
    from,
    to: args.to,
    subject: args.subject,
    html: args.html,
    ...(args.attachments?.length
      ? {
          attachments: args.attachments.map((a) => ({
            filename: a.filename,
            content: a.content,
            content_type: a.contentType,
          })),
        }
      : {}),
  };
}

/** Pedido HTTP a Resend (la Edge lo pasa a fetch; el test lo inspecciona). */
export function resendRequest(
  apiKey: string,
  from: string,
  args: {
    to: string;
    subject: string;
    html: string;
    attachments?: ResolvedAttachment[];
  },
): [string, RequestInit] {
  return [
    "https://api.resend.com/emails",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildResendBody(from, args)),
    },
  ];
}

/** Adjuntos en el formato de nodemailer.sendMail. */
export function toNodemailerAttachments(
  atts: ResolvedAttachment[] | undefined,
) {
  return (atts ?? []).map((a) => ({
    filename: a.filename,
    content: a.content,
    encoding: "base64",
    contentType: a.contentType,
  }));
}
