// Foto local para vender sin conexión (ADR-077): catálogo con precios, política
// offline y turno abierto, por negocio y usuario. NO guarda secretos: nada de
// tokens, credenciales de medios de pago ni costos (se sacan del producto).
// Los precios son los del último momento con conexión; el servidor los
// revalida al sincronizar y, si cambiaron, respeta el cobrado y lo audita.

import type { OfflinePolicy } from "./policy";
import { normalizeCode, pluCandidates, type OfflineCodes } from "@/lib/products/catalogCodes";

export const SNAPSHOT_VERSION = 1;
/** Tope de productos en la foto (el POS lista hasta 200 por búsqueda). */
export const SNAPSHOT_MAX_PRODUCTS = 5000;

/** Campos que nunca van a la foto local. */
const STRIP = ["cost", "created_by", "updated_by", "deleted_at", "tenant_id"] as const;

export interface OfflineSnapshot<P = Record<string, unknown>> {
  v: number;
  tenantId: string;
  userId: string;
  /** ISO de la foto. */
  at: string;
  products: P[];
  policy: OfflinePolicy;
  shift: { id: string; storeId: string | null } | null;
}

export function snapshotKey(tenantId: string, userId: string): string {
  return `snapshot.${tenantId}.${userId}`;
}

export function shiftCountKey(tenantId: string, userId: string, shiftId: string): string {
  return `count.${tenantId}.${userId}.${shiftId}`;
}

export function toSnapshotProduct<P extends object>(p: P): P {
  const out = { ...p } as Record<string, unknown>;
  for (const k of STRIP) delete out[k];
  return out as P;
}

export function buildSnapshot<P extends object>(i: {
  tenantId: string;
  userId: string;
  products: P[];
  policy: OfflinePolicy;
  shift: { id: string; storeId: string | null } | null;
  now?: Date;
}): OfflineSnapshot<P> {
  return {
    v: SNAPSHOT_VERSION,
    tenantId: i.tenantId,
    userId: i.userId,
    at: (i.now ?? new Date()).toISOString(),
    products: i.products.slice(0, SNAPSHOT_MAX_PRODUCTS).map(toSnapshotProduct),
    policy: i.policy,
    shift: i.shift,
  };
}

/**
 * La misma foto con el turno, la sucursal y la política actuales, sin volver a
 * bajar el catálogo. Devuelve null si no cambia nada.
 */
export function snapshotWithMeta<P>(
  s: OfflineSnapshot<P>,
  meta: { shift: { id: string; storeId: string | null } | null; policy: OfflinePolicy },
): OfflineSnapshot<P> | null {
  const cur = s.shift;
  const sameShift =
    (cur?.id ?? null) === (meta.shift?.id ?? null) && (cur?.storeId ?? null) === (meta.shift?.storeId ?? null);
  const samePolicy = JSON.stringify(s.policy) === JSON.stringify(meta.policy);
  if (sameShift && samePolicy) return null;
  return { ...s, shift: meta.shift, policy: meta.policy };
}

/** La foto es de esta sesión y de esta versión. */
export function snapshotMatches(s: OfflineSnapshot<unknown> | null | undefined, tenantId: string, userId: string) {
  return Boolean(s && s.v === SNAPSHOT_VERSION && s.tenantId === tenantId && s.userId === userId);
}

const fold = (s: unknown) =>
  typeof s === "string"
    ? s
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
    : "";

interface Searchable extends OfflineCodes {
  name?: unknown;
  sku?: unknown;
  barcode?: unknown;
  plu?: unknown;
  usage?: unknown;
}

const liveAlt = (p: Searchable) => (p.product_barcodes ?? []).filter((b) => !b.deleted_at);
const liveUnits = (p: Searchable) => (p.product_sale_units ?? []).filter((u) => !u.deleted_at && u.is_active);

/**
 * Misma búsqueda que productsApi.list (product_search, PLT-49), en local:
 * nombre, SKU, código y PLU sin acentos, con todas las palabras (de 2 o más
 * caracteres) en cualquier orden, o un código alternativo que contiene lo buscado.
 */
export function searchSnapshot<P extends Searchable>(products: P[], q: string, limit = 200): P[] {
  const words = [...new Set(fold(q.trim()).split(/\s+/).filter((w) => w.length >= 2))];
  const up = normalizeCode(q);
  const list = words.length
    ? products.filter((p) => {
        const text = [p.name, p.sku, p.barcode, p.plu].map(fold).join(" ");
        return (
          words.every((w) => text.includes(w)) ||
          (up.length >= 3 && liveAlt(p).some((b) => b.code.includes(up)))
        );
      })
    : products;
  // H163: los insumos (sólo compra) no se venden.
  return list.filter((p) => p.usage !== "purchase").slice(0, limit);
}

/** Código exacto (scanner): barcode, SKU, PLU (también sin ceros), alternativo o bulto. */
export function findCodeInSnapshot<P extends Searchable>(
  products: P[],
  code: string,
): { product: P; saleUnit?: NonNullable<OfflineCodes["product_sale_units"]>[number] } | null {
  const c = code.trim();
  if (!c) return null;
  const up = normalizeCode(c);
  const direct = products.find((p) => p.barcode === c || p.sku === c || p.plu === c);
  if (direct) return { product: direct };
  for (const p of products) {
    if (liveAlt(p).some((b) => b.code === up)) return { product: p };
  }
  for (const p of products) {
    const u = liveUnits(p).find((x) => x.barcode === up);
    if (u) return { product: p, saleUnit: u };
  }
  const plus = pluCandidates(c).slice(1);
  if (plus.length) {
    const byPlu = products.find((p) => plus.includes(String(p.plu ?? "")));
    if (byPlu) return { product: byPlu };
  }
  return null;
}

/** Código exacto (scanner): barcode, SKU o PLU (y alternativos). */
export function findByCodeInSnapshot<P extends Searchable>(products: P[], code: string): P | null {
  return findCodeInSnapshot(products, code)?.product ?? null;
}
