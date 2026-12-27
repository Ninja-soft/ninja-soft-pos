-- =============================================================================
-- SEC-65 (pentest SEC-50) · Tipos MIME y tamaño máximo en los buckets públicos
-- de Storage (ADR-217).
--
-- Problema: 7 de los 8 buckets públicos no tenían allowed_mime_types ni
-- file_size_limit. Un usuario de un negocio podía subir HTML, SVG con <script>
-- o PDF a su carpeta y servirlo desde una URL pública del proyecto.
--
-- Fix: sólo imágenes raster (PNG, JPEG, WebP, GIF, AVIF). SVG queda afuera
-- en todos los buckets: puede llevar script y ningún flujo lo necesita (el
-- logo por sucursal lo aceptaba; la UI deja de ofrecerlo en el mismo PR).
-- Los límites salen del código que sube a cada bucket y de lo que ya hay en
-- prod (el objeto más grande de todos los buckets públicos pesa 680 KB):
--   product-images  8 MB  tiendita_copy_image copia WebP/GIF/AVIF tal cual con
--                         tope de 8 MB (MAX_SOURCE_BYTES); el resto es WebP
--                         900 px del cliente o JPEG 900 px de ai_cover_image.
--   catalog-assets  5 MB  panel interno (fotos maestras del catálogo).
--   tenant-assets   2 MB  logos/branding/tickets/avatares de miembro (WebP del
--                         cliente; logo por sucursal tope 1 MB en la UI).
--   user-avatars    2 MB  avatar recortado a WebP en el cliente.
--   plan-assets     2 MB  panel interno, WebP.
--   ai-assets       2 MB  panel interno, WebP.
--   brand-assets    2 MB  sin uso en el código; existe en prod (creado fuera
--                         de migraciones): se cierra igual.
-- transfer-logos ya tenía 512 KB + PNG/JPEG/WebP (ADR-055): no se toca.
--
-- Sólo UPDATE (no crea buckets): compatible hacia atrás, los objetos ya
-- subidos no se validan de nuevo, sólo las subidas nuevas.
-- =============================================================================

update storage.buckets b
set allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'],
    file_size_limit = v.limit_bytes
from (values
  ('product-images', 8388608::bigint),
  ('catalog-assets', 5242880::bigint),
  ('tenant-assets',  2097152::bigint),
  ('user-avatars',   2097152::bigint),
  ('plan-assets',    2097152::bigint),
  ('ai-assets',      2097152::bigint),
  ('brand-assets',   2097152::bigint)
) as v(id, limit_bytes)
where b.id = v.id;
