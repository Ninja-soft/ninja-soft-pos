// PLT-06 (ADR-331): orden de la galería de fotos del producto. La primera es
// la principal (products.image_url); el orden se guarda con la RPC
// product_images_reorder, que recibe la lista completa de ids.

/** Devuelve una copia de `list` con el elemento de `from` movido a `to`. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = list.slice();
  if (from < 0 || from >= out.length) return out;
  const dest = Math.max(0, Math.min(out.length - 1, to));
  if (dest === from) return out;
  const [item] = out.splice(from, 1);
  out.splice(dest, 0, item as T);
  return out;
}

/** Mueve el id a la primera posición (marcar como principal). */
export function moveToFront(ids: readonly string[], id: string): string[] {
  const i = ids.indexOf(id);
  return i < 0 ? ids.slice() : moveItem(ids, i, 0);
}

export function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
