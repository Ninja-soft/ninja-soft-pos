// ZPL directo a una Zebra por el puente local (HW-04 · ADR-317).
//
// Lógica PURA (sin React ni storage salvo los dos helpers de elección):
//   • Qué impresoras registradas son una Zebra utilizable: tipo `zpl`, activa,
//     de esta sucursal/caja y con una dirección que el puente entiende
//     (IP:9100 o puerto serie; ver printerBridgeTarget).
//   • Cuál usar: la que eligió este equipo, o la de la caja, o la de la
//     sucursal.
//   • Partir un lote ZPL en etiquetas (^XA … ^XZ): un trabajo de la cola por
//     etiqueta, así un corte a mitad del lote reintenta sólo la que falló.
//   • Plan de salida: Zebra (cola → puente, sin diálogo) o descarga del
//     archivo .zpl (comportamiento anterior) si no hay Zebra o el puente no
//     está emparejado en esta PC.
//
// El puente no cambia: los bytes ZPL viajan por el mismo mensaje `data`
// (base64) que los tickets ESC/POS, al TCP 9100 de la Zebra o a su COM. Para
// las etiquetas no se pregunta el papel (wantsStatusQuery).

import { printerBridgeTarget } from "./bridgeDriver";
import { printerAvailable, type Printer, type PrinterLocation } from "./printers";

/** Zebras registradas que este equipo puede usar por el puente. */
export function zebraPrinters(printers: Printer[], loc: PrinterLocation): Printer[] {
  return printers
    .filter((p) => p.kind === "zpl" && printerAvailable(p, loc) && printerBridgeTarget(p) !== null)
    .sort(
      (a, b) =>
        Number(Boolean(loc.registerId && b.cash_register_id === loc.registerId)) -
          Number(Boolean(loc.registerId && a.cash_register_id === loc.registerId)) ||
        a.name.localeCompare(b.name),
    );
}

/** La Zebra a usar: la elegida en este equipo si sigue disponible; si no, la primera (caja antes que sucursal). */
export function pickZebraPrinter(
  printers: Printer[],
  loc: PrinterLocation,
  savedId: string | null,
): Printer | null {
  const list = zebraPrinters(printers, loc);
  return list.find((p) => p.id === savedId) ?? list[0] ?? null;
}

/**
 * Parte un ZPL en etiquetas (^XA … ^XZ). Lo que no está dentro de un bloque
 * (comentarios, saltos) se descarta. Sin bloques válidos devuelve el texto
 * entero como una sola etiqueta (la Zebra decide).
 */
export function splitZplLabels(zpl: string): string[] {
  const out: string[] = [];
  const re = /\^XA[\s\S]*?\^XZ/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(zpl))) out.push(m[0]);
  if (out.length === 0 && zpl.trim()) return [zpl.trim()];
  return out;
}

export type ZplPlan =
  | { mode: "zebra"; printer: Printer }
  | { mode: "download"; reason: "no_printer" | "no_bridge" };

/** Por dónde sale un ZPL en este equipo. */
export function planZplOutput(printer: Printer | null, bridgePaired: boolean): ZplPlan {
  if (!printer) return { mode: "download", reason: "no_printer" };
  // Una Zebra por USB emparejada por Web Serial también sale sin puente, pero
  // el camino por defecto de HW-04 es el puente; sin él se descarga.
  if (!bridgePaired) return { mode: "download", reason: "no_bridge" };
  return { mode: "zebra", printer };
}

export const ZPL_DOWNLOAD_REASON: Record<"no_printer" | "no_bridge", string> = {
  no_printer: "No hay una Zebra (ZPL) registrada en esta sucursal: se descargó el archivo .zpl",
  no_bridge: "El puente local no está emparejado en esta PC: se descargó el archivo .zpl",
};

// ── Elección de este equipo (localStorage: la Zebra es de esta PC) ──────────

export const ZEBRA_CHOICE_KEY = "ninja-zebra-printer";

export function loadZebraChoice(): string | null {
  try {
    return window.localStorage.getItem(ZEBRA_CHOICE_KEY);
  } catch {
    return null;
  }
}

export function saveZebraChoice(id: string): void {
  try {
    window.localStorage.setItem(ZEBRA_CHOICE_KEY, id);
  } catch {
    /* sin storage */
  }
}
