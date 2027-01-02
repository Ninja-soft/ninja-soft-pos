// QR interno de cobro (H23 "QR de pago" · HW-06 · ADR-315). PURO.
//
// Identifica un cobro en espera (`pc`) o una venta pausada (`ps`) del propio
// negocio para retomarlo escaneando el comprobante: `NSP1:<tipo>:<uuid>`.
// No es el QR de un proveedor de pago (ese ya lo muestra la pantalla del
// cliente). El id es el UUID v4 de la fila (no se adivina) y, al escanearlo,
// el POS lo busca con la RLS del negocio activo más el filtro explícito por
// `tenant_id`: un QR de otro negocio simplemente no aparece.
//
// Los lectores HID "teclean" según la distribución del teclado: con el
// teclado en español, el ":" del lector en inglés llega como "Ñ" y el "-"
// como "'". El parser acepta esas variantes y mayúsculas/minúsculas.
//
// HW-07 (ADR-327): `NSP1:cu:<token>` es la credencial QR de un cliente. El
// <token> NO es el id del cliente: es un UUID aleatorio propio de la
// credencial (customer_qr_credentials), rotable y revocable, que sólo se
// resuelve con la RPC customer_qr_resolve dentro del negocio activo.

export type PosCodeKind = "pending_charge" | "paused_sale" | "customer";

export interface PosCode {
  kind: PosCodeKind;
  id: string;
}

export const POS_CODE_PREFIX = "NSP1";

const KIND_TAG: Record<PosCodeKind, string> = { pending_charge: "pc", paused_sale: "ps", customer: "cu" };
const TAG_KIND: Record<string, PosCodeKind> = { pc: "pending_charge", ps: "paused_sale", cu: "customer" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Separador ":" o su versión con el teclado en español ("Ñ"/"ñ").
const CODE_RE = /^NSP1[:Ññ](PC|PS|CU)[:Ññ]([0-9A-F'-]{36})$/i;

/** Texto del QR de un cobro en espera, una venta pausada o la credencial de un cliente. */
export function encodePosCode(kind: PosCodeKind, id: string): string {
  const uuid = id.trim().toLowerCase();
  if (!UUID_RE.test(uuid)) throw new Error("pos_code_invalid_id");
  return `${POS_CODE_PREFIX}:${KIND_TAG[kind]}:${uuid}`;
}

/**
 * Lee un código escaneado. Devuelve null si no es un QR interno válido
 * (otro prefijo, otra versión, otro tipo o un id que no es UUID).
 */
export function parsePosCode(raw: string): PosCode | null {
  const m = CODE_RE.exec(raw.trim());
  if (!m) return null;
  const kind = TAG_KIND[m[1]!.toLowerCase()];
  const id = m[2]!.replace(/'/g, "-").toLowerCase();
  if (!kind || !UUID_RE.test(id)) return null;
  return { kind, id };
}

/** ¿Parece un QR interno (aunque esté mal formado)? Para no buscarlo como producto. */
export function looksLikePosCode(raw: string): boolean {
  return /^NSP\d[:Ññ]/i.test(raw.trim());
}
