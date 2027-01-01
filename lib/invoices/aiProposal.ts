// Propuesta de diseño de comprobante que arma la IA (PLT-02 · H88 · ADR-321).
// PURO.
//
// La Edge ai_assistant devuelve `pending_action` cuando el tool
// `propose_invoice_style` armó una propuesta. Acá se valida con Zod contra el
// esquema de `tenant_branding.invoice_style` (los mismos valores que acepta
// normalizeInvoiceStyle): si algo no cuadra, la propuesta se descarta entera y
// no se muestra. Nada de esto escribe: aplicar (PLT-03, ADR-322) lo hace la
// Edge, que verifica la firma; acá sólo se arma el cuerpo del pedido.
import { z } from "zod";
import { A4_MODELS, TICKET_MODELS, type A4Model, type TicketModel } from "./models";
import type { InvoiceStyleSettings } from "./style";

const HEX = /^#[0-9a-fA-F]{6}$/;
const keys = <K extends string>(list: { key: K }[]) => list.map((m) => m.key) as [K, ...K[]];

const invoiceStyleObject = z
  .object({
    a4_model: z.enum(keys<A4Model>(A4_MODELS)),
    ticket_model: z.enum(keys<TicketModel>(TICKET_MODELS)),
    accent_mode: z.enum(["brand", "custom"]),
    accent_custom: z.string().regex(HEX).nullable(),
    logo_mode: z.enum(["brand", "custom", "none"]),
    logo_custom_url: z.string().min(1).nullable(),
    show_ninja_seal: z.boolean(),
    legends: z.string().max(600),
    trade_name: z.string().max(120),
    show_payments: z.boolean(),
    show_internal_ref: z.boolean(),
    a4_copies: z.union([z.literal(1), z.literal(2)]),
    email_format: z.enum(["ticket", "a4"]),
    pos_format: z.enum(["auto", "ticket", "a4"]),
    font_family: z.enum(["auto", "inter", "helvetica", "serif", "mono"]),
    density: z.enum(["compacta", "normal", "amplia"]),
    corners: z.enum(["rounded", "square"]),
    logo_position: z.enum(["auto", "left", "center", "right"]),
    header_style: z.enum(["color", "neutral", "filled"]),
    separators: z.enum(["auto", "dotted", "solid", "none"]),
    font_size: z.enum(["sm", "md", "lg"]),
    show_contact: z.boolean(),
    show_iva_breakdown: z.boolean(),
    show_legends: z.boolean(),
    show_sale_barcode: z.boolean(),
    show_photos: z.boolean(),
    ticket_photos: z.boolean(),
  })
  .strict();

/** Esquema estricto de `invoice_style` completo (ADR-112, ADR-119). */
export const invoiceStyleSchema = invoiceStyleObject
  .refine((s) => s.accent_mode !== "custom" || s.accent_custom !== null, { message: "accent_custom requerido" })
  .refine((s) => s.logo_mode !== "custom" || s.logo_custom_url !== null, { message: "logo_custom_url requerido" });

/** Campos que se pueden tocar en un patch (cualquier subconjunto, sin extras). */
export const invoiceStylePatchSchema = invoiceStyleObject.partial().strict();

const fieldEnum = z.enum(
  Object.keys(invoiceStyleObject.shape) as [keyof InvoiceStyleSettings, ...(keyof InvoiceStyleSettings)[]],
);

export const pendingInvoiceStyleActionSchema = z
  .object({
    kind: z.literal("invoice_style"),
    proposal_id: z.string().uuid(),
    patch: invoiceStylePatchSchema,
    expires_at: z.string().datetime({ offset: true }),
    sig: z.string().min(16),
    preview: z.object({
      proposal: invoiceStyleSchema,
      diff: z.array(
        z.object({
          field: fieldEnum,
          from: z.unknown(),
          to: z.unknown(),
          blocked: z.boolean(),
          feature: z.enum(["tickets_pro", "comprobantes_sin_sello"]).optional(),
        }),
      ),
      needs_pro: z.boolean(),
      blocked_fields: z.array(fieldEnum),
      adjusted: z
        .array(z.object({ field: z.string(), from: z.unknown(), to: z.unknown(), reason: z.string() }))
        .default([]),
      brand: z.object({ accent: z.string().regex(HEX).nullable(), logo_url: z.string().nullable() }).nullable(),
    }),
  })
  // El patch aplicable coincide con la propuesta y no trae nada bloqueado.
  .refine(
    (a) =>
      Object.entries(a.patch).every(
        ([k, v]) =>
          (a.preview.proposal as Record<string, unknown>)[k] === v &&
          !a.preview.blocked_fields.includes(k as keyof InvoiceStyleSettings),
      ),
    { message: "patch_inconsistente" },
  );

export type PendingInvoiceStyleAction = z.infer<typeof pendingInvoiceStyleActionSchema>;

/** Valida el `pending_action` de la Edge. Inválido o de otro tipo → null (no se muestra). */
export function parsePendingInvoiceStyleAction(raw: unknown): PendingInvoiceStyleAction | null {
  const r = pendingInvoiceStyleActionSchema.safeParse(raw);
  return r.success ? r.data : null;
}

/** La propuesta venció (10 minutos): ya no se podrá aplicar. */
export function proposalExpired(a: Pick<PendingInvoiceStyleAction, "expires_at">, now = Date.now()): boolean {
  const t = Date.parse(a.expires_at);
  return !Number.isFinite(t) || t <= now;
}

/** Nombre legible de cada campo para el diff. */
export const INVOICE_STYLE_FIELD_LABEL: Partial<Record<keyof InvoiceStyleSettings, string>> = {
  a4_model: "Modelo A4",
  ticket_model: "Modelo de ticket",
  accent_mode: "Color de resalte",
  accent_custom: "Color propio",
  logo_mode: "Logo",
  legends: "Leyendas",
  font_family: "Tipografía",
  corners: "Esquinas",
  show_ninja_seal: "Sello Ninja Soft",
};

/**
 * PLT-03 (ADR-322): cuerpo para aplicar la propuesta en la Edge ai_assistant.
 * Sólo viajan los campos firmados (la vista previa no), así el servidor
 * verifica la firma con el tenant y el usuario de la sesión.
 */
export function applyInvoiceStyleRequest(a: PendingInvoiceStyleAction) {
  return {
    action: "apply_pending_action" as const,
    pending_action: {
      kind: a.kind,
      proposal_id: a.proposal_id,
      patch: a.patch,
      expires_at: a.expires_at,
      sig: a.sig,
    },
  };
}

/** Queries de marca y comprobantes que cambian al aplicar (se invalidan). */
export const INVOICE_STYLE_QUERY_KEYS = [["invoice-settings"], ["ticket-branding"], ["my-tenant"]] as const;
