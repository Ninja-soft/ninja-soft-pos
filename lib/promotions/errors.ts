// Errores al guardar una promoción, en castellano (F9, ADR-074; segmentos en
// ADR-286/289). PURO: lo usa el asistente para el toast y lo prueban los tests.

export interface PromoSaveError {
  title: string;
  description?: string;
}

/**
 * Traduce el error de la base al guardar una promo. `planName` es el primer
 * plan con `promociones_segmentos` (para el texto del upgrade).
 */
export function promoSaveError(message: string, planName = "Pro"): PromoSaveError {
  const msg = message ?? "";
  if (msg.includes("feature_not_in_plan: promociones_segmentos"))
    return {
      title: "Tu plan no incluye promociones por segmento de cliente",
      description: `Elegí "Todos" en "Para quién" o pasate al plan ${planName}.`,
    };
  if (msg.includes("invalid_customer_group"))
    return {
      title: "Alguno de los grupos elegidos ya no existe",
      description: "Volvé a elegir los grupos de clientes en \"Para quién\".",
    };
  if (msg.includes("row-level security"))
    return {
      title: "No tenés permiso para guardar esta promoción",
      description: "Hace falta el plan con promociones y acceso a todas las sucursales elegidas.",
    };
  if (/frequent_(min_purchases|days)/.test(msg) && /check/i.test(msg))
    return {
      title: "Revisá los datos de clientes frecuentes",
      description: "Las compras van de 1 a 1000 y los días de 1 a 3650.",
    };
  return { title: "No se pudo guardar", description: msg || undefined };
}
