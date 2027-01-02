// PLT-05 (ADR-329): paths y URLs de las variantes de foto de producto.
import { describe, it, expect } from "vitest";
import {
  PRODUCT_IMAGE_WIDTHS,
  hasImageVariants,
  productImageObjectPaths,
  productImageVariantPaths,
  productImageVariantUrl,
  variantForSize,
} from "@/lib/products/imageVariants";
import { isStoredImagePath } from "@/supabase/functions/_shared/productImage";

const T = "11111111-1111-1111-1111-111111111111";
const P = "22222222-2222-2222-2222-222222222222";
const U = "33333333-3333-3333-3333-333333333333";
const BASE = "https://abc.supabase.co/storage/v1/object/public/product-images";

describe("productImageVariantPaths", () => {
  it("arma los 3 paths con el mismo prefijo y sufijo de ancho", () => {
    expect(productImageVariantPaths(T, P, U)).toEqual({
      full: `${T}/${P}/${U}_900.webp`,
      card: `${T}/${P}/${U}_400.webp`,
      thumb: `${T}/${P}/${U}_160.webp`,
    });
    expect(PRODUCT_IMAGE_WIDTHS).toEqual({ thumb: 160, card: 400, full: 900 });
  });

  it("los 3 son archivos propios del tenant (misma carpeta que las policies de Storage)", () => {
    for (const p of Object.values(productImageVariantPaths(T, P, U))) {
      expect(isStoredImagePath(p, T)).toBe(true);
      expect(p.split("/")[0]).toBe(T);
    }
  });
});

describe("productImageVariantUrl", () => {
  const full = `${BASE}/${T}/${P}/${U}_900.webp`;

  it("deriva thumb y card de una foto nueva", () => {
    expect(hasImageVariants(full)).toBe(true);
    expect(productImageVariantUrl(full, "thumb")).toBe(`${BASE}/${T}/${P}/${U}_160.webp`);
    expect(productImageVariantUrl(full, "card")).toBe(`${BASE}/${T}/${P}/${U}_400.webp`);
    expect(productImageVariantUrl(full, "full")).toBe(full);
  });

  it("conserva el query string", () => {
    expect(productImageVariantUrl(`${full}?v=2`, "thumb")).toBe(`${BASE}/${T}/${P}/${U}_160.webp?v=2`);
  });

  it("fotos viejas, de Tiendita y externas caen a la completa", () => {
    for (const old of [
      `${BASE}/${T}/${P}/${U}.webp`,
      `${BASE}/${T}/${P}/${U}.jpg`,
      "https://cdn.tiendita.com/foto_900.webp",
      `https://abc.supabase.co/storage/v1/object/public/tenant-assets/${T}/${P}/${U}_900.webp`,
    ]) {
      expect(hasImageVariants(old)).toBe(false);
      expect(productImageVariantUrl(old, "thumb")).toBe(old);
    }
    expect(productImageVariantUrl(null, "thumb")).toBeNull();
    expect(productImageVariantUrl("  ", "card")).toBeNull();
  });
});

describe("variantForSize", () => {
  it("elige la más chica que cubre 2x", () => {
    expect(variantForSize(40)).toBe("thumb");
    expect(variantForSize(80)).toBe("thumb");
    expect(variantForSize(120)).toBe("card");
    expect(variantForSize(200)).toBe("card");
    expect(variantForSize(320)).toBe("full");
  });
});

describe("productImageObjectPaths", () => {
  it("borra la completa y sus 2 variantes", () => {
    const v = productImageVariantPaths(T, P, U);
    expect(productImageObjectPaths({ path: v.full, thumb_path: v.thumb, card_path: v.card }).sort()).toEqual(
      [v.full, v.card, v.thumb].sort(),
    );
    // Sin columnas (fila cargada antes de la migración): se derivan del sufijo.
    expect(productImageObjectPaths({ path: v.full }).sort()).toEqual([v.full, v.card, v.thumb].sort());
  });

  it("foto vieja: sólo la completa; externa: nada", () => {
    expect(productImageObjectPaths({ path: `${T}/${P}/${U}.webp` })).toEqual([`${T}/${P}/${U}.webp`]);
    expect(productImageObjectPaths({ path: "" })).toEqual([]);
    expect(productImageObjectPaths({ path: "a/b", thumb_path: "x" })).toEqual([]);
  });
});
