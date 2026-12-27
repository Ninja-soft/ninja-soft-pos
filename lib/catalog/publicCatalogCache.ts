// Caché corta de public_catalog (SEC-34b · ADR-215). La RPC no depende de quién
// la llama (SECURITY DEFINER, sin auth.uid()): el mismo slug da el mismo
// catálogo para cualquier visitante, así que se comparte unos segundos entre
// pedidos y la página y generateMetadata hacen una sola llamada. El stock y si
// el negocio toma pedidos pueden quedar hasta CATALOG_CACHE_SECONDS atrasados;
// public_catalog_order_create vuelve a validar todo al confirmar.
//
// Cliente anon sin cookies: unstable_cache no admite leer cookies adentro, y
// la RPC no las necesita.

import { cache } from "react";
import { unstable_cache } from "next/cache";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import type { Catalog } from "@/lib/catalog/publicOrder";

export const CATALOG_CACHE_SECONDS = 10;

type CatalogRpc = (slug: string) => Promise<{ data: unknown; error: unknown }>;

/**
 * Llama a la RPC. Un error se lanza para que unstable_cache no lo guarde;
 * "no existe" (null) sí se guarda: también frena el martilleo de slugs falsos.
 */
export async function fetchPublicCatalog(rpc: CatalogRpc, slug: string): Promise<Catalog | null> {
  const { data, error } = await rpc(slug);
  if (error) throw error instanceof Error ? error : new Error("public_catalog_failed");
  return (data as Catalog | null) ?? null;
}

function anonRpc(slug: string) {
  const sb = createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  return sb.rpc("public_catalog", { p_slug: slug }) as unknown as Promise<{ data: unknown; error: unknown }>;
}

/** Catálogo público por slug, compartido CATALOG_CACHE_SECONDS. null si no existe o falla. */
export const getPublicCatalog = cache(async (slug: string): Promise<Catalog | null> => {
  try {
    return await unstable_cache(() => fetchPublicCatalog(anonRpc, slug), ["public_catalog", slug], {
      revalidate: CATALOG_CACHE_SECONDS,
      tags: [`public_catalog:${slug}`],
    })();
  } catch {
    return null;
  }
});
