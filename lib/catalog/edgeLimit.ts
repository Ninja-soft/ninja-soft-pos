// Límite por IP del catálogo público y la ficha de producto (SEC-34b · ADR-215).
// `public_catalog` y `public_product_sheet` no tienen rate limit en SQL a
// propósito (son lecturas de mucho tráfico, ADR-205): el freno va en el borde,
// en el middleware, antes de renderizar la página y de pegarle a la base.
// En memoria de cada instancia de Edge: corta el abuso de una IP, no es una
// cuota exacta. Las llamadas directas a PostgREST con la anon key no pasan por
// acá (riesgo residual documentado en el ADR).

import { NextResponse } from "next/server";
import { clientIp, IpRateLimiter, rateHeaders } from "@/lib/api/ipRateLimit";

export const CATALOG_IP_LIMIT_PER_MIN = 300;

/** /c/<slug>[/…] (catálogo y seguimiento de pedido) y /p/<slug>/<code> (ficha). */
export function isPublicCatalogPath(pathname: string): boolean {
  return /^\/[cp]\/[^/]+/.test(pathname);
}

export function tooManyRequestsHtml(retryAfter: number): string {
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Demasiadas visitas</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;background:#0f1115;color:#e8e8ea}main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .75rem}p{color:#a0a3ab;line-height:1.5;margin:0}</style>
</head><body><main><h1>Estamos recibiendo muchas visitas</h1>
<p>Recibimos demasiados pedidos desde tu conexión. Esperá ${retryAfter} segundos y volvé a cargar la página.</p></main></body></html>`;
}

const limiter = new IpRateLimiter(CATALOG_IP_LIMIT_PER_MIN);

/**
 * Cuenta el pedido si es una ruta del catálogo público. Devuelve la respuesta
 * 429 si la IP pasó el tope, o null si sigue (o si la ruta no es del catálogo).
 */
export function limitPublicCatalog(
  pathname: string,
  headers: { get(name: string): string | null },
  nowMs: number = Date.now(),
  l: IpRateLimiter = limiter,
): NextResponse | null {
  if (!isPublicCatalogPath(pathname)) return null;
  const d = l.hit(clientIp(headers), nowMs);
  if (d.allowed) return null;
  return new NextResponse(tooManyRequestsHtml(d.retryAfter ?? d.reset), {
    status: 429,
    headers: {
      ...rateHeaders(d),
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
