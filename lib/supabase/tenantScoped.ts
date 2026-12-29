/**
 * Lectura del panel del negocio filtrada por el negocio activo (H118):
 *
 *   tenantScoped(supabase.from("pos_settings").select("page_size"), tenantId)
 *   // = supabase.from("pos_settings").select("page_size").eq("tenant_id", tenantId)
 *
 * La RLS es la barrera real (ADR-052, `internal_scope()`); el filtro explícito
 * es defensa en profundidad: el staff interno no mezcla negocios, un
 * `.maybeSingle()` no se rompe con varias filas y la caché por negocio
 * (ADR-152) queda alineada. La regla de lint `no-unscoped-tenant-read` avisa
 * cuando una lectura no lo tiene (y acepta la consulta envuelta acá).
 *
 * Recibe la consulta ya armada, y no `(supabase, tabla)`, para que el tipo de
 * la fila lo resuelva Postgrest en cada llamada igual que sin el helper: un
 * `from(tabla)` genérico sobre la unión de tablas deja a `tsc` sin memoria.
 * Devuelve el mismo builder, así que se sigue encadenando (`.eq(...)`,
 * `.order(...)`, `.maybeSingle()`).
 */
export function tenantScoped<B extends { eq: (...args: never[]) => unknown }>(
  query: B,
  tenantId: string,
): B {
  return (query as unknown as { eq: (column: string, value: string) => B }).eq("tenant_id", tenantId);
}
