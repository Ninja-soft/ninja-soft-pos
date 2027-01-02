// Fotos de producto (galería product_images + bucket público product-images).
// Conversión a WebP client-side (sharp no corre en Edge). Desde PLT-05 cada
// subida guarda 3 WebP (900 / 400 / 160 px) con el mismo path y un sufijo de
// ancho (lib/products/imageVariants). Las fotos viejas tenant/product/uuid.webp
// y las copias de Tiendita (tenant/product/uuid.<ext>) no tienen variantes y
// se siguen mostrando con la imagen completa.
import { createClient } from "@/lib/supabase/client";
import { resizeToWebpSizes } from "@/lib/utils/image";
import {
  PRODUCT_IMAGE_WIDTHS,
  productImageObjectPaths,
  productImageVariantPaths,
} from "@/lib/products/imageVariants";
import { PRODUCT_IMAGES_BUCKET } from "@/supabase/functions/_shared/productImage";

export interface ProductImageRow {
  id: string;
  path: string;
  url: string;
  is_primary: boolean;
  thumb_path?: string | null;
  card_path?: string | null;
}

/** Sube una foto (como WebP) y la registra en la galería. */
export async function uploadProductImage(opts: {
  tenantId: string;
  productId: string;
  file: File;
  primary: boolean;
  sort: number;
}): Promise<ProductImageRow> {
  const supabase = createClient();
  const [full, card, thumb] = await resizeToWebpSizes(
    opts.file,
    [PRODUCT_IMAGE_WIDTHS.full, PRODUCT_IMAGE_WIDTHS.card, PRODUCT_IMAGE_WIDTHS.thumb],
    0.82,
  );
  const paths = productImageVariantPaths(opts.tenantId, opts.productId, crypto.randomUUID());
  const bucket = supabase.storage.from(PRODUCT_IMAGES_BUCKET);
  // Las 3 o ninguna: el sufijo _900 de la completa promete que existen las
  // otras dos, así que si alguna falla se borran las que subieron.
  const uploads: Array<[string, Blob]> = [
    [paths.full, full!],
    [paths.card, card!],
    [paths.thumb, thumb!],
  ];
  const results = await Promise.all(
    uploads.map(([p, blob]) => bucket.upload(p, blob, { contentType: "image/webp", upsert: false })),
  );
  const failed = results.find((r) => r.error);
  if (failed?.error) {
    const ok = uploads.filter((_, i) => !results[i]!.error).map(([p]) => p);
    if (ok.length) await bucket.remove(ok);
    throw failed.error;
  }
  const path = paths.full;
  const { data: pub } = supabase.storage.from(PRODUCT_IMAGES_BUCKET).getPublicUrl(path);
  const { data, error } = await supabase
    .from("product_images")
    .insert({
      tenant_id: opts.tenantId,
      product_id: opts.productId,
      path,
      url: pub.publicUrl,
      thumb_path: paths.thumb,
      card_path: paths.card,
      is_primary: opts.primary,
      sort: opts.sort,
    })
    .select("id, path, url, is_primary, thumb_path, card_path")
    .single();
  if (error) throw error;
  if (opts.primary) {
    await supabase.from("products").update({ image_url: pub.publicUrl }).eq("id", opts.productId);
  }
  return data as ProductImageRow;
}

/**
 * Borra del bucket los archivos de una foto de la galería: la completa y sus
 * variantes (PLT-05). Las externas de Tiendita (path vacío) no tienen archivo.
 */
export async function removeStoredFile(row: {
  path: string;
  thumb_path?: string | null;
  card_path?: string | null;
}): Promise<void> {
  const paths = productImageObjectPaths(row);
  if (paths.length === 0) return;
  await createClient().storage.from(PRODUCT_IMAGES_BUCKET).remove(paths);
}

/**
 * PLT-06 (ADR-331): guarda el orden nuevo de la galería en una sola
 * transacción (RPC product_images_reorder): sort 0..n-1, la primera queda
 * principal y pasa a products.image_url. `imageIds` es la lista completa de
 * fotos activas del producto.
 */
export async function reorderProductImages(
  productId: string,
  imageIds: string[],
): Promise<{ image_url: string | null }> {
  // La RPC no está en types/database.ts: se castea (como modules/customers/qr).
  const loose = createClient() as unknown as {
    rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
  };
  const { data, error } = await loose.rpc("product_images_reorder", {
    p_product_id: productId,
    p_image_ids: imageIds,
  });
  if (error) throw new Error(error.message);
  return (data ?? { image_url: null }) as { image_url: string | null };
}
