-- =============================================================================
-- 20270217150000_plt05_miniaturas  (PLT-05 · H7 — ADR-329)
-- Miniaturas de producto en varios tamaños.
--
-- Al subir una foto el navegador genera 3 WebP (900 / 400 / 160 px) con el
-- mismo path y un sufijo de ancho (lib/products/imageVariants.ts):
--   path        = tenant/product/<uuid>_900.webp   (completa, ya existía)
--   card_path   = tenant/product/<uuid>_400.webp   (catálogo público, POS con foto)
--   thumb_path  = tenant/product/<uuid>_160.webp   (listados, POS de texto)
--
-- Columnas nullable: las fotos viejas, las copias de Tiendita y las externas
-- quedan en NULL y se siguen mostrando con la imagen completa (no se
-- regeneran; no hay backfill). product_images ya filtra por tenant_id (RLS
-- sin cambios) y el bucket sólo deja escribir/borrar en la carpeta del propio
-- tenant. El CHECK agrega que un negocio no pueda apuntar sus variantes a
-- archivos de otro (lo que borraría de más al eliminar la foto).
--
-- Storage: remove() de Supabase hace DELETE ... RETURNING, que además de la
-- policy DELETE exige una SELECT. 20260531001000 quitó la SELECT del bucket
-- (para que no se pueda listar) y desde entonces el borrado desde el panel no
-- borraba nada (archivos huérfanos). Se agrega una SELECT acotada a la
-- carpeta del propio negocio (mismo criterio que transfer_logos_read): nadie
-- lista el bucket entero ni la carpeta de otro; la lectura pública por URL
-- directa no cambia.
-- Sin funciones redefinidas. Grants de tabla sin cambios (columnas nuevas
-- heredan el grant de la tabla).
-- =============================================================================

alter table public.product_images
  add column if not exists thumb_path text,
  add column if not exists card_path  text;

comment on column public.product_images.thumb_path is
  'PLT-05: WebP de 160 px (tenant/product/<uuid>_160.webp). NULL en fotos anteriores: se usa la completa.';
comment on column public.product_images.card_path is
  'PLT-05: WebP de 400 px (tenant/product/<uuid>_400.webp). NULL en fotos anteriores: se usa la completa.';

alter table public.product_images
  drop constraint if exists product_images_variant_paths_tenant;
alter table public.product_images
  add constraint product_images_variant_paths_tenant check (
    (thumb_path is null or split_part(thumb_path, '/', 1) = tenant_id::text)
    and (card_path is null or split_part(card_path, '/', 1) = tenant_id::text)
  );

drop policy if exists "product_images_read_own" on storage.objects;
create policy "product_images_read_own"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = current_tenant_id()::text
  );
