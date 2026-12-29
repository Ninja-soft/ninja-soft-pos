// Saneo de términos de búsqueda antes de armar filtros PostgREST/Supabase.
//
// El parser de `.or("col.ilike.%x%,...")` usa la coma como separador y los
// paréntesis para agrupar; un término con `,` `(` `)` rompe la query y tira
// error. Estos chars se eliminan. También se quitan los comodines `%`/`_` que el
// usuario podría tipear (los agregamos nosotros al envolver el patrón) y la `\`
// para no dejar escapes colgando. El resultado es seguro para `.ilike()` y para
// interpolar dentro de `.or()`.
/**
 * PLT-49: la búsqueda tiene alguna palabra de 2 o más caracteres (las RPC
 * product_search / customer_search ignoran las de 1; sin ninguna no filtran).
 */
export function hasSearchWords(s: string): boolean {
  return s.split(/\s+/).some((w) => w.length >= 2);
}

export function sanitizeIlike(input: string | null | undefined): string {
  return (input ?? "")
    .trim()
    .replace(/[,()\\%_*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
