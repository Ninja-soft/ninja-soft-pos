// Plantillas de los recordatorios automáticos (PRD-26 motor, PRD-27 pantalla ·
// ADR-337 / ADR-338). Espejo en TypeScript de _reminder_default_templates,
// _reminder_escape, _reminder_fill y _reminder_render
// (20270219120000_prd26_recordatorios.sql) para la vista previa: el cuerpo se
// escapa ENTERO y después se insertan los valores escapados, igual que el
// servidor. La vista previa nunca interpreta HTML del usuario. El email real lo
// arma siempre el servidor.

export type ReminderKind = "appointment" | "birthday" | "winback";
export const REMINDER_KINDS: ReminderKind[] = ["appointment", "birthday", "winback"];

export type ReminderTemplate = { subject: string; body: string };
export type ReminderTemplates = Partial<Record<ReminderKind, ReminderTemplate>>;

export const SUBJECT_MAX = 150;
export const BODY_MAX = 2000;

export const KIND_LABEL: Record<ReminderKind, string> = {
  appointment: "Turnos",
  birthday: "Cumpleaños",
  winback: "Te extrañamos",
};

export const KIND_HINT: Record<ReminderKind, string> = {
  appointment: "Unas horas antes de cada turno reservado o confirmado.",
  birthday: "El día del cumpleaños, desde la hora elegida.",
  winback: "A quien hace un tiempo no compra (uno por ausencia).",
};

// Mismo texto que _reminder_default_templates() (la base manda los suyos en
// reminder_settings_status.defaults; éstos son el respaldo offline y de tests).
export const DEFAULT_TEMPLATES: Record<ReminderKind, ReminderTemplate> = {
  appointment: {
    subject: "Recordatorio de tu turno en {{negocio}}",
    body: "Hola {{cliente}}:\n\nTe recordamos tu turno de {{servicio}} el {{fecha}} a las {{hora}}{{con_profesional}}.\n\nSi no podés venir, avisanos así lo reprogramamos.\n\n{{negocio}}",
  },
  birthday: {
    subject: "¡Feliz cumpleaños, {{cliente}}!",
    body: "Hola {{cliente}}:\n\nTodo el equipo de {{negocio}} te desea un muy feliz cumpleaños. ¡Te esperamos para festejarlo!\n\n{{negocio}}",
  },
  winback: {
    subject: "Te extrañamos en {{negocio}}",
    body: "Hola {{cliente}}:\n\nHace un tiempo que no te vemos por {{negocio}}. Cuando quieras, te esperamos.\n\n{{negocio}}",
  },
};

export type ReminderVar = { key: string; label: string };

// Variables que el motor completa por tipo (reminders_tick).
export const KIND_VARS: Record<ReminderKind, ReminderVar[]> = {
  appointment: [
    { key: "cliente", label: "Cliente" },
    { key: "negocio", label: "Negocio" },
    { key: "servicio", label: "Servicio" },
    { key: "fecha", label: "Fecha" },
    { key: "hora", label: "Hora" },
    { key: "profesional", label: "Profesional" },
    { key: "con_profesional", label: "“ con …” (profesional)" },
  ],
  birthday: [
    { key: "cliente", label: "Cliente" },
    { key: "negocio", label: "Negocio" },
  ],
  winback: [
    { key: "cliente", label: "Cliente" },
    { key: "negocio", label: "Negocio" },
    { key: "dias", label: "Días sin comprar" },
  ],
};

/** Valores de ejemplo para la vista previa. */
export function sampleVars(kind: ReminderKind, business: string, winbackDays = 60): Record<string, string> {
  const base = { cliente: "Ana Pérez", negocio: business || "Tu negocio" };
  if (kind === "appointment") {
    return { ...base, servicio: "Corte y color", fecha: "15/03/2027", hora: "10:30", profesional: "Sofía", con_profesional: " con Sofía" };
  }
  if (kind === "winback") return { ...base, dias: String(winbackDays) };
  return base;
}

/** _reminder_escape: & < > " ' (en ese orden). */
export function escapeHtml(p: string | null | undefined): string {
  return String(p ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** _reminder_fill: reemplaza {{var}} y {{ var }} por su valor (escapado si p_escape). */
export function fillTemplate(text: string, vars: Record<string, string>, escape: boolean): string {
  let v = text ?? "";
  for (const [k, raw] of Object.entries(vars)) {
    const val = escape ? escapeHtml(raw) : (raw ?? "");
    v = v.split(`{{${k}}}`).join(val).split(`{{ ${k} }}`).join(val);
  }
  return v;
}

/** Plantilla efectiva: la del negocio o el default (como el servidor: vacío = default). */
export function effectiveTemplate(
  kind: ReminderKind,
  templates: ReminderTemplates | null | undefined,
  defaults: Record<ReminderKind, ReminderTemplate> = DEFAULT_TEMPLATES,
): ReminderTemplate {
  const t = templates?.[kind];
  const d = defaults[kind] ?? DEFAULT_TEMPLATES[kind];
  return {
    subject: t?.subject?.trim() ? t.subject.trim() : d.subject,
    body: t?.body?.trim() ? t.body.trim() : d.body,
  };
}

/** Asunto como lo arma el servidor: texto plano, sin caracteres de control, hasta 200. */
export function renderSubject(subject: string, vars: Record<string, string>): string {
  // eslint-disable-next-line no-control-regex
  return fillTemplate(subject, vars, false).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
}

/** Cuerpo HTML como el servidor: escapa la plantilla entera, inserta valores escapados, \n → <br>. */
export function renderBodyHtml(body: string, vars: Record<string, string>): string {
  return fillTemplate(escapeHtml(body), vars, true).split("\n").join("<br>");
}

export type ReminderBrand = { name: string; accent?: string | null; logo_url?: string | null };

/** Documento completo de la vista previa (mismo armado que _reminder_render). */
export function renderPreviewDocument(
  subject: string,
  body: string,
  vars: Record<string, string>,
  brand: ReminderBrand,
): { subject: string; html: string } {
  const name = brand.name?.trim() || "Tu negocio";
  const accent = /^#[0-9a-fA-F]{6}$/.test(brand.accent ?? "") ? (brand.accent as string) : "#111827";
  const logo = brand.logo_url?.trim() || null;
  const inner = renderBodyHtml(body, vars);
  const html =
    '<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;background:#ffffff">' +
    `<div style="background:${accent};padding:20px;text-align:center">` +
    (logo && /^https:\/\//.test(logo)
      ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(name)}" style="max-height:48px;display:inline-block">`
      : "") +
    `<div style="color:#ffffff;font-size:16px;font-weight:bold;margin-top:8px">${escapeHtml(name)}</div></div>` +
    `<div style="padding:24px;color:#111827;line-height:1.55;font-size:15px">${inner}</div>` +
    '<div style="padding:14px 24px;color:#6b7280;font-size:12px;border-top:1px solid #f1f5f9">' +
    `Recibís este email porque sos cliente de ${escapeHtml(name)}. ` +
    '<a href="#" style="color:#6b7280">No quiero recibir más recordatorios</a></div>' +
    '<div style="background:#09051C;padding:14px 12px;text-align:center;color:#9ca3af;font-size:11px">Enviado con NinjaPos</div>' +
    "</div>";
  return { subject: renderSubject(subject, vars), html };
}

/**
 * Modelo de la vista previa para React: los mismos datos que usa
 * renderPreviewDocument, pero el cuerpo va como TEXTO (valores sin escapar):
 * React lo escapa al pintarlo, que es lo mismo que hace el servidor con
 * _reminder_escape. La pantalla nunca inyecta HTML.
 */
export function previewModel(
  subject: string,
  body: string,
  vars: Record<string, string>,
  brand: ReminderBrand,
): { subject: string; bodyText: string; name: string; accent: string; logoUrl: string | null } {
  const logo = brand.logo_url?.trim() || null;
  return {
    subject: renderSubject(subject, vars),
    bodyText: fillTemplate(body, vars, false),
    name: brand.name?.trim() || "Tu negocio",
    accent: /^#[0-9a-fA-F]{6}$/.test(brand.accent ?? "") ? (brand.accent as string) : "#111827",
    logoUrl: logo && /^https:\/\//.test(logo) ? logo : null,
  };
}

/** Errores de una plantilla (mismos límites que reminder_settings_save). */
export function templateErrors(t: ReminderTemplate): { subject?: string; body?: string } {
  const e: { subject?: string; body?: string } = {};
  const s = t.subject.trim().length;
  const b = t.body.trim().length;
  if (s < 1) e.subject = "Escribí un asunto.";
  else if (s > SUBJECT_MAX) e.subject = `Hasta ${SUBJECT_MAX} caracteres.`;
  if (b < 1) e.body = "Escribí el mensaje.";
  else if (b > BODY_MAX) e.body = `Hasta ${BODY_MAX} caracteres.`;
  return e;
}

/** Variables {{x}} usadas que el tipo no completa (quedarían tal cual en el email). */
export function unknownVars(kind: ReminderKind, text: string): string[] {
  const known = new Set(KIND_VARS[kind].map((v) => v.key));
  const found = new Set<string>();
  for (const m of text.matchAll(/\{\{\s*([a-zA-Z_]+)\s*\}\}/g)) {
    if (!known.has(m[1]!)) found.add(m[1]!);
  }
  return [...found];
}

// ── Configuración ────────────────────────────────────────────────────────────

export interface ReminderSettings {
  enabled: boolean;
  appointments_enabled: boolean;
  appointment_hours_before: number;
  birthdays_enabled: boolean;
  send_hour: number;
  winback_enabled: boolean;
  winback_days: number;
  daily_cap: number;
  templates: ReminderTemplates;
  updated_at?: string | null;
}

export const DEFAULT_SETTINGS: ReminderSettings = {
  enabled: false,
  appointments_enabled: true,
  appointment_hours_before: 24,
  birthdays_enabled: true,
  send_hour: 10,
  winback_enabled: false,
  winback_days: 60,
  daily_cap: 200,
  templates: {},
};

export const RANGES = {
  appointment_hours_before: [1, 168],
  send_hour: [0, 23],
  winback_days: [7, 365],
  daily_cap: [1, 2000],
} as const;

export type NumericSetting = keyof typeof RANGES;

export function settingsErrors(s: ReminderSettings): Partial<Record<NumericSetting, string>> {
  const e: Partial<Record<NumericSetting, string>> = {};
  for (const k of Object.keys(RANGES) as NumericSetting[]) {
    const [lo, hi] = RANGES[k];
    const v = s[k];
    if (!Number.isInteger(v) || v < lo || v > hi) e[k] = `Entre ${lo} y ${hi}.`;
  }
  return e;
}

/**
 * Plantillas para reminder_settings_save: sólo las que difieren del default;
 * las iguales al default van como null (el servidor las borra y usa el default).
 */
export function templatesPayload(
  drafts: Record<ReminderKind, ReminderTemplate>,
  defaults: Record<ReminderKind, ReminderTemplate> = DEFAULT_TEMPLATES,
): Record<ReminderKind, ReminderTemplate | null> {
  const out = {} as Record<ReminderKind, ReminderTemplate | null>;
  for (const k of REMINDER_KINDS) {
    const d = drafts[k];
    const def = defaults[k] ?? DEFAULT_TEMPLATES[k];
    const same = d.subject.trim() === def.subject.trim() && d.body.trim() === def.body.trim();
    out[k] = same ? null : { subject: d.subject.trim(), body: d.body.trim() };
  }
  return out;
}

// ── Bitácora ─────────────────────────────────────────────────────────────────

export type ReminderStatus = "queued" | "sending" | "sent" | "failed" | "skipped";

export const STATUS_LABEL: Record<ReminderStatus, string> = {
  queued: "Encolado",
  sending: "Enviando",
  sent: "Enviado",
  failed: "Fallido",
  skipped: "Omitido",
};

export const STATUS_TONE: Record<ReminderStatus, "info" | "warning" | "success" | "danger" | "neutral"> = {
  queued: "info",
  sending: "warning",
  sent: "success",
  failed: "danger",
  skipped: "neutral",
};

const SKIP_REASON: Record<string, string> = {
  disabled: "Los recordatorios se apagaron antes del envío",
  opted_out: "El cliente se dio de baja",
  tenant_email_not_configured: "El negocio no tiene email configurado",
  expired: "Pasó demasiado tiempo en la cola",
};

export function skipReasonLabel(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return SKIP_REASON[reason] ?? reason;
}

/** Error de un envío fallido, legible. Los fallidos no se reintentan (ADR-337). */
export function failedErrorLabel(error: string | null | undefined): string | null {
  if (!error) return null;
  if (error === "interrupted") return "El envío se interrumpió y no se reintenta (pudo haber salido)";
  return error;
}

/** Mensajes de error de las RPC. */
export function reminderErrorMessage(e: unknown, fallback: string): string {
  const m = e instanceof Error ? e.message : String(e ?? "");
  if (m.includes("feature_not_in_plan")) return "Tu plan no incluye los recordatorios automáticos.";
  if (m.includes("forbidden") || m.includes("permission denied")) return "No tenés permiso para hacer este cambio.";
  if (m.includes("invalid_templates")) return "Revisá las plantillas: asunto de 1 a 150 y mensaje de 1 a 2000 caracteres.";
  if (m.includes("out_of_range") || m.includes("invalid_settings")) return "Revisá los valores: alguno está fuera de rango.";
  if (m.includes("not_found")) return "No encontramos al cliente.";
  return fallback;
}
