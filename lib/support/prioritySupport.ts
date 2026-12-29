// Soporte prioritario (SEC-48 · ADR-247): soporte por WhatsApp con respuesta en
// menos de 4 h hábiles para los negocios con la feature `soporte_prioritario`.
// El número es un setting de plataforma (system_settings 'support_whatsapp')
// que carga el staff desde el panel interno; la base sólo lo devuelve a los
// negocios con la feature (RPC tenant_priority_support).
import { CONTACT_EMAIL } from "./contact";

/** Lo que devuelve la RPC tenant_priority_support(). */
export interface PrioritySupportInfo {
  enabled: boolean;
  whatsapp: string | null;
  tenant_name: string | null;
  tenant_short: string;
  response_hours: number;
}

/** Sólo dígitos (formato de wa.me: código de país + número, sin '+'). */
export function normalizeWhatsapp(raw: string): string {
  return raw.replace(/\D/g, "");
}

/** Mismo criterio que internal_support_whatsapp_save: vacío o 10 a 15 dígitos. */
export function isValidWhatsapp(raw: string): boolean {
  const d = normalizeWhatsapp(raw);
  return d === "" || (d.length >= 10 && d.length <= 15);
}

/** Mensaje prellenado: nombre del negocio + id corto, para ubicarlo rápido. */
export function prioritySupportMessage(tenantName: string | null, tenantShort: string): string {
  const name = tenantName?.trim() || "mi negocio";
  return `Hola, soy de ${name} (ID ${tenantShort}). Necesito ayuda con NinjaPos: `;
}

/** Link de WhatsApp o null si no hay número válido cargado. */
export function prioritySupportHref(info: Pick<PrioritySupportInfo, "whatsapp" | "tenant_name" | "tenant_short">): string | null {
  const digits = normalizeWhatsapp(info.whatsapp ?? "");
  if (digits.length < 10 || digits.length > 15) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(prioritySupportMessage(info.tenant_name, info.tenant_short))}`;
}

/** Canal estándar (todos los planes): email de soporte. */
export function standardSupportHref(tenantName: string | null, tenantShort: string): string {
  const subject = `Consulta de soporte · ${tenantName?.trim() || "NinjaPos"} (${tenantShort})`;
  return `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(subject)}`;
}
