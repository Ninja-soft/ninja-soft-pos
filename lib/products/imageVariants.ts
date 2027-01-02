// =============================================================================
// PLT-05 (ADR-329): miniaturas de producto en varios tamaños.
//
// Al subir una foto se guardan 3 WebP con el mismo path y un sufijo de ancho:
//   tenant/product/<uuid>_900.webp   → completa (products.image_url, ficha)
//   tenant/product/<uuid>_400.webp   → card (catálogo público, POS con foto)
//   tenant/product/<uuid>_160.webp   → thumb (listados, POS de texto)
//
// El sufijo `_900` de la completa es la marca de que existen las otras dos:
// así los listados derivan la URL chica desde `products.image_url` sin leer
// product_images. Las fotos viejas (`<uuid>.webp`, copias de Tiendita, URLs
// externas) no tienen la marca y siguen usando la imagen completa. No se
// regeneran (decisión por defecto de la tarjeta). Lógica pura, sin imports de
// runtime: la testea tests/unit/imageVariants.test.ts.
// =============================================================================

export const PRODUCT_IMAGE_WIDTHS = { thumb: 160, card: 400, full: 900 } as const;

export type ProductImageVariant = keyof typeof PRODUCT_IMAGE_WIDTHS;

export interface ProductImageVariantPaths {
  full: string;
  card: string;
  thumb: string;
}

/** Paths de las 3 variantes de una foto nueva (mismo prefijo, sufijo de ancho). */
export function productImageVariantPaths(
  tenantId: string,
  productId: string,
  uuid: string,
): ProductImageVariantPaths {
  const base = `${tenantId}/${productId}/${uuid}`;
  return {
    full: `${base}_${PRODUCT_IMAGE_WIDTHS.full}.webp`,
    card: `${base}_${PRODUCT_IMAGE_WIDTHS.card}.webp`,
    thumb: `${base}_${PRODUCT_IMAGE_WIDTHS.thumb}.webp`,
  };
}

// Sólo archivos del bucket product-images (path tenant/product/uuid_900.webp),
// con query string opcional (?v=… de cache-busting).
const FULL_RE = new RegExp(
  `(/storage/v1/object/public/product-images/[^/?#]+/[^/?#]+/[^/?#]+)_${PRODUCT_IMAGE_WIDTHS.full}\\.webp(?=$|[?#])`,
);
const FULL_PATH_RE = new RegExp(`^([^/]+/[^/]+/[^/]+)_${PRODUCT_IMAGE_WIDTHS.full}\\.webp$`);

/** true si la URL es una foto completa con variantes (subida desde PLT-05). */
export function hasImageVariants(url: string | null | undefined): boolean {
  return typeof url === "string" && FULL_RE.test(url);
}

/**
 * URL de la variante pedida. Si la foto no tiene variantes (vieja, externa o
 * de Tiendita) devuelve la misma URL: el fallback es la imagen completa.
 */
export function productImageVariantUrl(
  url: string | null | undefined,
  variant: ProductImageVariant,
): string | null {
  const u = url?.trim() || null;
  if (!u || variant === "full" || !hasImageVariants(u)) return u;
  return u.replace(FULL_RE, `$1_${PRODUCT_IMAGE_WIDTHS[variant]}.webp`);
}

/** Variante más chica que cubre `px` píxeles CSS en pantallas 2x. */
export function variantForSize(px: number): ProductImageVariant {
  const need = px * 2;
  if (need <= PRODUCT_IMAGE_WIDTHS.thumb) return "thumb";
  if (need <= PRODUCT_IMAGE_WIDTHS.card) return "card";
  return "full";
}

/**
 * Objetos del bucket a borrar para una fila de la galería: la completa y sus
 * variantes (columnas thumb_path / card_path, o derivadas del sufijo `_900`
 * si faltan). Sólo paths tenant/product/archivo, sin repetidos.
 */
export function productImageObjectPaths(row: {
  path: string | null | undefined;
  thumb_path?: string | null;
  card_path?: string | null;
}): string[] {
  const out = new Set<string>();
  const add = (p: string | null | undefined) => {
    if (!p) return;
    const parts = p.split("/");
    if (parts.length === 3 && parts.every(Boolean)) out.add(p);
  };
  add(row.path);
  add(row.thumb_path);
  add(row.card_path);
  const m = row.path ? FULL_PATH_RE.exec(row.path) : null;
  if (m) {
    add(`${m[1]}_${PRODUCT_IMAGE_WIDTHS.card}.webp`);
    add(`${m[1]}_${PRODUCT_IMAGE_WIDTHS.thumb}.webp`);
  }
  return [...out];
}

/**
 * onError de un <img> que muestra una variante: si falla, pasa una sola vez a
 * la completa (p. ej. si la variante se borró a mano del bucket).
 */
export function fallbackToFull(full: string | null | undefined) {
  return (e: { currentTarget: HTMLImageElement }) => {
    const el = e.currentTarget;
    if (!full || el.dataset.fallback) return;
    el.dataset.fallback = "1";
    el.src = full;
  };
}
