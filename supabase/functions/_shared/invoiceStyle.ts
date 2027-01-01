// =============================================================================
// _shared/invoiceStyle.ts (PLT-02 · H88 · ADR-321)
//
// Diseño de comprobantes del lado del servidor, para el tool de la IA
// `propose_invoice_style`. Es una COPIA PURA (sin Deno.*, sin imports) de la
// parte de lib/invoices/style.ts y lib/invoices/models.ts que normaliza y
// recorta por plan `tenant_branding.invoice_style` (ADR-112, ADR-119). Un test
// de Vitest (tests/unit/plt02InvoiceStyleProposal.test.ts) compara que dé lo
// mismo que la versión del cliente: si cambia una, cambia la otra.
//
// El tool NUNCA escribe: arma una propuesta ({proposal, diff, needs_pro,
// blocked_fields, patch}). Si el plan no incluye una opción, la propuesta la
// marca como bloqueada (no la omite en silencio) y el `patch` aplicable la deja
// afuera. Aplicar es PLT-03 (confirmación del usuario, con su cliente y RLS; el
// trigger tenant_branding_assert_invoice_style sigue siendo la barrera real).
// =============================================================================

// ── Modelos (copia de lib/invoices/models.ts) ─────────────────────────────────
export const A4_MODEL_KEYS = [
  "clasico",
  "moderno",
  "minimal",
  "corporativo",
  "ejecutivo",
  "elegante",
  "bloques",
  "compacto",
  "catalogo",
] as const;
export const TICKET_MODEL_KEYS = ["clasico", "compacto", "destacado", "moderno", "minimal"] as const;
export type A4Model = (typeof A4_MODEL_KEYS)[number];
export type TicketModel = (typeof TICKET_MODEL_KEYS)[number];
/** Sólo "clasico" es BASE; el resto pide `tickets_pro`. */
const BASE_MODEL = "clasico";

export const isA4Model = (v: unknown): v is A4Model => (A4_MODEL_KEYS as readonly unknown[]).includes(v);
export const isTicketModel = (v: unknown): v is TicketModel => (TICKET_MODEL_KEYS as readonly unknown[]).includes(v);
export const a4ModelIsPro = (k: A4Model) => k !== BASE_MODEL;
export const ticketModelIsPro = (k: TicketModel) => k !== BASE_MODEL;

// ── Settings (copia de lib/invoices/style.ts) ────────────────────────────────
export const NINJA_POS_ACCENT = "#FF4B22";
const HEX = /^#[0-9a-fA-F]{6}$/;

export const INVOICE_FONTS = ["auto", "inter", "helvetica", "serif", "mono"] as const;
export type InvoiceFont = (typeof INVOICE_FONTS)[number];

export interface InvoiceStyleSettings {
  a4_model: A4Model;
  ticket_model: TicketModel;
  accent_mode: "brand" | "custom";
  accent_custom: string | null;
  logo_mode: "brand" | "custom" | "none";
  logo_custom_url: string | null;
  show_ninja_seal: boolean;
  legends: string;
  trade_name: string;
  show_payments: boolean;
  show_internal_ref: boolean;
  a4_copies: 1 | 2;
  email_format: "ticket" | "a4";
  pos_format: "auto" | "ticket" | "a4";
  font_family: InvoiceFont;
  density: "compacta" | "normal" | "amplia";
  corners: "rounded" | "square";
  logo_position: "auto" | "left" | "center" | "right";
  header_style: "color" | "neutral" | "filled";
  separators: "auto" | "dotted" | "solid" | "none";
  font_size: "sm" | "md" | "lg";
  show_contact: boolean;
  show_iva_breakdown: boolean;
  show_legends: boolean;
  show_sale_barcode: boolean;
  show_photos: boolean;
  ticket_photos: boolean;
}

export const DEFAULT_INVOICE_STYLE: InvoiceStyleSettings = {
  a4_model: "clasico",
  ticket_model: "clasico",
  accent_mode: "brand",
  accent_custom: null,
  logo_mode: "brand",
  logo_custom_url: null,
  show_ninja_seal: true,
  legends: "",
  trade_name: "",
  show_payments: true,
  show_internal_ref: true,
  a4_copies: 1,
  email_format: "a4",
  pos_format: "auto",
  font_family: "auto",
  density: "normal",
  corners: "rounded",
  logo_position: "auto",
  header_style: "color",
  separators: "auto",
  font_size: "md",
  show_contact: true,
  show_iva_breakdown: false,
  show_legends: true,
  show_sale_barcode: false,
  show_photos: false,
  ticket_photos: false,
};

const oneOf = <T extends string>(v: unknown, opts: readonly T[], d: T): T => (opts.includes(v as T) ? (v as T) : d);
const str = (v: unknown, max = 600) => (typeof v === "string" ? v.slice(0, max) : "");
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);

/** Normaliza lo guardado (jsonb libre) a settings completos y válidos. */
export function normalizeInvoiceStyle(raw: unknown): InvoiceStyleSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_INVOICE_STYLE;
  const accent = typeof r.accent_custom === "string" && HEX.test(r.accent_custom) ? r.accent_custom : null;
  const logo = typeof r.logo_custom_url === "string" && r.logo_custom_url.trim() ? r.logo_custom_url.trim() : null;
  return {
    a4_model: isA4Model(r.a4_model) ? r.a4_model : d.a4_model,
    ticket_model: isTicketModel(r.ticket_model) ? r.ticket_model : d.ticket_model,
    accent_mode: r.accent_mode === "custom" && accent ? "custom" : "brand",
    accent_custom: accent,
    logo_mode: r.logo_mode === "none" ? "none" : r.logo_mode === "custom" && logo ? "custom" : "brand",
    logo_custom_url: logo,
    show_ninja_seal: bool(r.show_ninja_seal, true),
    legends: str(r.legends),
    trade_name: str(r.trade_name, 120),
    show_payments: bool(r.show_payments, d.show_payments),
    show_internal_ref: bool(r.show_internal_ref, d.show_internal_ref),
    a4_copies: r.a4_copies === 2 ? 2 : 1,
    email_format: r.email_format === "ticket" ? "ticket" : "a4",
    pos_format: r.pos_format === "ticket" || r.pos_format === "a4" ? r.pos_format : "auto",
    font_family: oneOf(r.font_family, INVOICE_FONTS, d.font_family),
    density: oneOf(r.density, ["compacta", "normal", "amplia"] as const, d.density),
    corners: oneOf(r.corners, ["rounded", "square"] as const, d.corners),
    logo_position: oneOf(r.logo_position, ["auto", "left", "center", "right"] as const, d.logo_position),
    header_style: oneOf(r.header_style, ["color", "neutral", "filled"] as const, d.header_style),
    separators: oneOf(r.separators, ["auto", "dotted", "solid", "none"] as const, d.separators),
    font_size: oneOf(r.font_size, ["sm", "md", "lg"] as const, d.font_size),
    show_contact: bool(r.show_contact, d.show_contact),
    show_iva_breakdown: bool(r.show_iva_breakdown, d.show_iva_breakdown),
    show_legends: bool(r.show_legends, d.show_legends),
    show_sale_barcode: bool(r.show_sale_barcode, d.show_sale_barcode),
    show_photos: bool(r.show_photos, d.show_photos),
    ticket_photos: bool(r.ticket_photos, d.ticket_photos),
  };
}

export interface InvoiceEntitlements {
  /** `tickets_pro`. */
  pro: boolean;
  /** `comprobantes_sin_sello`. */
  unbranded: boolean;
}

/** ADR-119: aspecto distinto del default o fotos de producto. */
export function invoiceStyleLooksPro(s: InvoiceStyleSettings): boolean {
  return (
    s.font_family !== "auto" ||
    s.density !== "normal" ||
    s.corners !== "rounded" ||
    s.logo_position !== "auto" ||
    s.header_style !== "color" ||
    s.separators !== "auto" ||
    s.show_photos ||
    s.ticket_photos
  );
}

/** ¿La elección pide `tickets_pro`? */
export function invoiceStyleNeedsPro(s: InvoiceStyleSettings): boolean {
  return (
    a4ModelIsPro(s.a4_model) ||
    ticketModelIsPro(s.ticket_model) ||
    s.accent_mode === "custom" ||
    s.logo_mode === "custom" ||
    s.legends.trim() !== "" ||
    invoiceStyleLooksPro(s)
  );
}

/** Vuelve al default lo que el plan no incluye. */
export function clampInvoiceStyle(s: InvoiceStyleSettings, ent: InvoiceEntitlements): InvoiceStyleSettings {
  const out = { ...s };
  if (!ent.pro) {
    if (a4ModelIsPro(out.a4_model)) out.a4_model = "clasico";
    if (ticketModelIsPro(out.ticket_model)) out.ticket_model = "clasico";
    if (out.accent_mode === "custom") out.accent_mode = "brand";
    if (out.logo_mode === "custom") out.logo_mode = "brand";
    out.legends = "";
    out.font_family = "auto";
    out.density = "normal";
    out.corners = "rounded";
    out.logo_position = "auto";
    out.header_style = "color";
    out.separators = "auto";
    out.show_photos = false;
    out.ticket_photos = false;
  }
  if (!ent.unbranded) out.show_ninja_seal = true;
  return out;
}

// ── Color: acento legible sobre papel blanco ─────────────────────────────────
function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
export function contrastOnWhite(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05);
}
function darken(hex: string, t: number): string {
  return `#${rgb(hex)
    .map((c) => Math.max(0, Math.min(255, Math.round(c * t))).toString(16).padStart(2, "0"))
    .join("")}`;
}
/** Contraste mínimo del acento contra el papel (como texto grande / filete). */
export const MIN_ACCENT_CONTRAST = 3;

/** Oscurece un acento demasiado claro hasta que se lea sobre papel blanco. */
export function legibleAccent(hex: string): string {
  let out = hex.toUpperCase();
  for (let i = 0; i < 24 && contrastOnWhite(out) < MIN_ACCENT_CONTRAST; i++) out = darken(out, 0.9).toUpperCase();
  return out;
}

// ── Propuesta de la IA ───────────────────────────────────────────────────────
/** Parámetros que el modelo puede mandar a `propose_invoice_style`. */
export interface ProposeInvoiceStyleArgs {
  model?: unknown;
  ticket_model?: unknown;
  accent?: unknown;
  font?: unknown;
  rounded?: unknown;
  show_logo?: unknown;
  legend?: unknown;
  footer?: unknown;
}

export interface InvoiceStyleDiffEntry {
  field: keyof InvoiceStyleSettings;
  from: unknown;
  to: unknown;
  /** El plan no lo incluye: no entra en el patch aplicable. */
  blocked: boolean;
  /** Feature que falta cuando `blocked`. */
  feature?: "tickets_pro" | "comprobantes_sin_sello";
}

export interface InvoiceStyleAdjustment {
  field: string;
  from: unknown;
  to: unknown;
  reason: string;
}

export interface InvoiceStyleProposal {
  /** Diseño completo pedido (normalizado), tal como se vería con el plan que hace falta. */
  proposal: InvoiceStyleSettings;
  /** Campo a campo contra el diseño guardado. */
  diff: InvoiceStyleDiffEntry[];
  /** El diseño pedido necesita `tickets_pro`. */
  needs_pro: boolean;
  /** Campos que el plan no incluye (marcados, no omitidos). */
  blocked_fields: (keyof InvoiceStyleSettings)[];
  /** Cambios aplicables con el plan actual (lo que aplicaría PLT-03). */
  patch: Partial<InvoiceStyleSettings>;
  /** Lo que se corrigió del pedido (acento ilegible, modelo desconocido…). */
  adjusted: InvoiceStyleAdjustment[];
}

const FIELD_FEATURE_PRO = new Set<keyof InvoiceStyleSettings>([
  "a4_model",
  "ticket_model",
  "accent_mode",
  "accent_custom",
  "logo_mode",
  "logo_custom_url",
  "legends",
  "font_family",
  "density",
  "corners",
  "logo_position",
  "header_style",
  "separators",
  "show_photos",
  "ticket_photos",
]);

const MAX_LEGEND = 300;

/**
 * Arma la propuesta a partir del pedido del modelo, del diseño guardado, del
 * acento de la marca y del plan. PURA: no lee ni escribe la base.
 */
export function buildInvoiceStyleProposal(
  args: ProposeInvoiceStyleArgs,
  currentRaw: unknown,
  brandAccent: string | null | undefined,
  ent: InvoiceEntitlements,
): InvoiceStyleProposal {
  const a = (args && typeof args === "object" ? args : {}) as ProposeInvoiceStyleArgs;
  const current = normalizeInvoiceStyle(currentRaw);
  const next: InvoiceStyleSettings = { ...current };
  const adjusted: InvoiceStyleAdjustment[] = [];

  if (a.model !== undefined) {
    const m = typeof a.model === "string" ? a.model.trim().toLowerCase() : a.model;
    if (isA4Model(m)) next.a4_model = m;
    else adjusted.push({ field: "model", from: a.model, to: current.a4_model, reason: "modelo A4 desconocido" });
  }
  if (a.ticket_model !== undefined) {
    const m = typeof a.ticket_model === "string" ? a.ticket_model.trim().toLowerCase() : a.ticket_model;
    if (isTicketModel(m)) next.ticket_model = m;
    else adjusted.push({ field: "ticket_model", from: a.ticket_model, to: current.ticket_model, reason: "modelo de ticket desconocido" });
  }

  if (a.accent !== undefined) {
    const raw = typeof a.accent === "string" ? a.accent.trim() : "";
    const brand = brandAccent && HEX.test(brandAccent) ? brandAccent.toUpperCase() : null;
    if (raw.toLowerCase() === "brand" || raw.toLowerCase() === "marca") {
      next.accent_mode = "brand";
    } else if (!HEX.test(raw)) {
      // Fuera de formato: se ajusta al color de la marca.
      next.accent_mode = "brand";
      adjusted.push({ field: "accent", from: a.accent, to: brand ?? "marca", reason: "no es un color #rrggbb; se usa el de la marca" });
    } else if (brand && raw.toUpperCase() === brand) {
      // Es el de la marca: no hace falta un color propio (ni el plan Pro).
      next.accent_mode = "brand";
    } else {
      const legible = legibleAccent(raw);
      if (legible !== raw.toUpperCase()) {
        adjusted.push({ field: "accent", from: raw, to: legible, reason: "demasiado claro para leerse sobre papel blanco" });
      }
      next.accent_mode = "custom";
      next.accent_custom = legible;
    }
  }

  if (a.font !== undefined) {
    const f = typeof a.font === "string" ? a.font.trim().toLowerCase() : a.font;
    if ((INVOICE_FONTS as readonly unknown[]).includes(f)) next.font_family = f as InvoiceFont;
    else adjusted.push({ field: "font", from: a.font, to: current.font_family, reason: "tipografía desconocida" });
  }
  if (typeof a.rounded === "boolean") next.corners = a.rounded ? "rounded" : "square";
  if (typeof a.show_logo === "boolean") {
    if (!a.show_logo) next.logo_mode = "none";
    else if (current.logo_mode === "none") next.logo_mode = "brand";
  }

  // Leyenda y pie: ambos van a las leyendas propias (una por línea).
  const lines: string[] = [];
  const legend = typeof a.legend === "string" ? a.legend.trim().slice(0, MAX_LEGEND) : null;
  const footer = typeof a.footer === "string" ? a.footer.trim().slice(0, MAX_LEGEND) : null;
  if (legend !== null || footer !== null) {
    if (legend) lines.push(legend);
    if (footer) lines.push(footer);
    next.legends = lines.join("\n").replace(/\u2014/g, "-");
  }

  const proposal = normalizeInvoiceStyle(next);
  const applicable = clampInvoiceStyle(proposal, ent);

  const diff: InvoiceStyleDiffEntry[] = [];
  const patch: Partial<InvoiceStyleSettings> = {};
  const blocked: (keyof InvoiceStyleSettings)[] = [];
  for (const k of Object.keys(DEFAULT_INVOICE_STYLE) as (keyof InvoiceStyleSettings)[]) {
    if (proposal[k] === current[k]) continue;
    const isBlocked = applicable[k] !== proposal[k];
    const entry: InvoiceStyleDiffEntry = { field: k, from: current[k], to: proposal[k], blocked: isBlocked };
    if (isBlocked) {
      entry.feature = k === "show_ninja_seal" ? "comprobantes_sin_sello" : FIELD_FEATURE_PRO.has(k) ? "tickets_pro" : undefined;
      blocked.push(k);
    } else {
      (patch as Record<string, unknown>)[k] = proposal[k];
    }
    diff.push(entry);
  }

  return {
    proposal,
    diff,
    needs_pro: invoiceStyleNeedsPro(proposal),
    blocked_fields: blocked,
    patch,
    adjusted,
  };
}

// ── Declaración del tool (mismo formato que TOOL_DECLARATIONS) ───────────────
export const PROPOSE_INVOICE_STYLE_TOOL = {
  name: "propose_invoice_style",
  description:
    "Propone (NO aplica) un diseño de comprobante para el negocio: modelo A4, color de resalte, " +
    "tipografía, esquinas, logo y leyendas. Devuelve la propuesta, el cambio campo a campo y lo que el " +
    "plan no incluye (blocked_fields). Nunca guarda nada: después pedile al usuario que confirme.",
  parameters: {
    type: "object",
    properties: {
      model: { type: "string", enum: [...A4_MODEL_KEYS], description: "Modelo de la hoja A4. Sólo 'clasico' es del plan base." },
      ticket_model: { type: "string", enum: [...TICKET_MODEL_KEYS], description: "Modelo del ticket térmico (opcional)." },
      accent: { type: "string", description: "Color de resalte #rrggbb, o 'brand' para el de la marca." },
      font: { type: "string", enum: [...INVOICE_FONTS], description: "Tipografía ('auto' = la del modelo)." },
      rounded: { type: "boolean", description: "Cajas con esquinas redondeadas (false = rectas)." },
      show_logo: { type: "boolean", description: "Mostrar el logo en el comprobante." },
      legend: { type: "string", description: "Leyenda propia (una línea)." },
      footer: { type: "string", description: "Texto del pie (se suma a las leyendas)." },
    },
  },
};

// ── Handler del tool (cliente admin inyectado; sólo lecturas) ────────────────
type Rpc = (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>;
export interface InvoiceStyleToolClient {
  from: (t: string) => {
    select: (c: string) => {
      eq: (c: string, v: string) => { maybeSingle: () => PromiseLike<{ data: unknown; error: unknown }> };
    };
  };
  rpc: Rpc;
}

export interface InvoiceStyleToolOutput extends InvoiceStyleProposal {
  brand: { accent: string | null; logo_url: string | null };
}

/**
 * Lee el diseño guardado, la marca y el plan con el cliente admin (tenant
 * resuelto server-side) y arma la propuesta. SOLO LECTURA: no hay update,
 * insert ni upsert en este camino.
 */
export async function runProposeInvoiceStyle(
  admin: InvoiceStyleToolClient,
  tenantId: string,
  args: ProposeInvoiceStyleArgs,
): Promise<InvoiceStyleToolOutput> {
  const [{ data: row, error }, pro, unbranded] = await Promise.all([
    admin.from("tenant_branding").select("invoice_style, accent, logo_url").eq("tenant_id", tenantId).maybeSingle(),
    admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "tickets_pro" }),
    admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "comprobantes_sin_sello" }),
  ]);
  if (error) throw error;
  const r = (row ?? {}) as { invoice_style?: unknown; accent?: string | null; logo_url?: string | null };
  // Falla cerrado: si no se pudo leer el plan, se marca como no incluido.
  const ent: InvoiceEntitlements = { pro: pro.data === true, unbranded: unbranded.data === true };
  const accent = typeof r.accent === "string" && HEX.test(r.accent) ? r.accent : null;
  return {
    ...buildInvoiceStyleProposal(args, r.invoice_style ?? {}, accent, ent),
    brand: { accent, logo_url: typeof r.logo_url === "string" && r.logo_url.trim() ? r.logo_url : null },
  };
}
