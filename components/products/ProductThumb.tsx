"use client";

import { useState } from "react";
import { Package } from "lucide-react";
import { Spinner } from "@/components/ui/Spinner";
import { cn } from "@/lib/utils/cn";
import { productImageVariantUrl, variantForSize } from "@/lib/products/imageVariants";

// Miniatura de producto para listados del panel. Siempre ocupa el mismo
// cuadrado: con foto muestra un spinner hasta que carga (lazy), y sin foto o si
// falla la carga cae a un ícono neutro. PLT-05: baja la variante chica (thumb /
// card) si la foto la tiene; si esa falla, reintenta con la completa.
export function ProductThumb({
  src,
  size = 40,
  fill = false,
  className,
}: {
  src?: string | null;
  size?: number;
  /** Ocupa el contenedor (celdas de mosaico); `size` sólo escala el ícono. */
  fill?: boolean;
  className?: string;
}) {
  const full = src?.trim() || null;
  const small = productImageVariantUrl(full, fill ? "card" : variantForSize(size));
  // Se guarda la URL que cargó / falló para que, si cambia la foto, vuelva el
  // spinner sin necesidad de un efecto que resetee el estado.
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<string[]>([]);

  // Si falla la variante se prueba la completa; si falla la completa, ícono.
  const url = [small, full].find((u): u is string => u !== null && !failed.includes(u)) ?? null;
  const showImage = url !== null;
  const loaded = showImage && loadedUrl === url;

  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted text-muted-foreground",
        fill && "h-full w-full rounded-none",
        className,
      )}
      style={fill ? undefined : { width: size, height: size }}
    >
      {showImage ? (
        <>
          {!loaded && <Spinner size={Math.min(16, size)} label="Cargando foto" className="absolute" />}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={url}
            alt=""
            width={size}
            height={size}
            loading="lazy"
            decoding="async"
            draggable={false}
            onLoad={() => setLoadedUrl(url)}
            onError={() => setFailed((f) => [...f, url])}
            className={cn(
              "h-full w-full object-cover transition-opacity",
              loaded ? "opacity-100" : "opacity-0",
            )}
          />
        </>
      ) : (
        <Package size={Math.round(size * 0.45)} aria-hidden />
      )}
    </span>
  );
}
ProductThumb.displayName = "ProductThumb";
