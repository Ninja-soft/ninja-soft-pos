// N° de despacho del lote en el comprobante (FIS-019 · ADR-316). PURO.
//
// El consumo por lote (ADR-059) guarda qué lotes se llevó cada venta; la vista
// `lot_sales` expone el producto, la variante y el `dispatch_number` del lote.
// Acá se lleva ese dato a cada renglón del ticket, del A4 y del ESC/POS:
// "Despacho N° …" debajo del producto cuando el lote tiene despacho. Siempre
// que haya despacho se imprime (sin opción para ocultarlo).
//
// El servidor atribuye el consumo al primer renglón del producto (mismo
// producto y variante); si el producto aparece en más de un renglón, el
// despacho se muestra en todos, porque la mercadería de todos salió de esos
// lotes.

export interface LotDispatchRow {
  product_id: string | null;
  variant_id: string | null;
  dispatch_number: string | null;
}

const clean = (v: string | null | undefined) => (typeof v === "string" ? v.trim().toUpperCase() : "");

/** Números de despacho (únicos, en orden de aparición) de un renglón. */
export function dispatchNumbersFor(
  item: { product_id?: string | null; variant_id?: string | null },
  rows: readonly LotDispatchRow[] | null | undefined,
): string[] {
  if (!item.product_id || !rows?.length) return [];
  const variant = item.variant_id ?? null;
  const out: string[] = [];
  for (const r of rows) {
    if (r.product_id !== item.product_id || (r.variant_id ?? null) !== variant) continue;
    const n = clean(r.dispatch_number);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/** Campo para sumar al ítem del ticket (vacío si el lote no tiene despacho). */
export function dispatchOfItem(
  item: object,
  rows: readonly LotDispatchRow[] | null | undefined,
): { dispatch_numbers?: string[] } {
  const it = item as { product_id?: string | null; variant_id?: string | null };
  const nums = dispatchNumbersFor(it, rows);
  return nums.length > 0 ? { dispatch_numbers: nums } : {};
}

/** "Despacho N° 24001IC04000123X" o "Despachos N° A, B". */
export function dispatchLabel(nums: readonly string[] | null | undefined): string | null {
  const list = (nums ?? []).map(clean).filter(Boolean);
  if (list.length === 0) return null;
  return `${list.length > 1 ? "Despachos" : "Despacho"} N° ${list.join(", ")}`;
}

/** Renglón de detalle para el motor de comprobantes (ADR-112). */
export function dispatchDetailLines(it: { dispatch_numbers?: readonly string[] | null }): {
  bullet: boolean;
  text: string;
}[] {
  const label = dispatchLabel(it.dispatch_numbers);
  return label ? [{ bullet: false, text: label }] : [];
}
