// HW-08: simulador de lector de códigos tipo teclado ("keyboard wedge", USB o
// Bluetooth HID) para tests deterministas con fake timers.
//
// Un lector HID teclea el código carácter por carácter, muy rápido (entre 2 y
// 15 ms por tecla según el modelo y la configuración de "intercharacter
// delay"), y cierra con el terminador configurado: Enter (de fábrica en casi
// todos), Tab, o Tab + Enter. El foco puede estar en cualquier lado: el
// documento (sin foco) o un input del POS, donde además el navegador escribe
// cada tecla en el campo (acción por defecto del keydown).
import { fireEvent } from "@testing-library/react";
import { vi } from "vitest";

export type Terminator = "Enter" | "Tab" | "TabEnter";

export interface WedgeOpts {
  /** Milisegundos entre teclas del lector (por defecto 8). */
  charMs?: number;
  terminator?: Terminator;
  /** Prefijo / sufijo que el lector agrega al código (perfil del tenant). */
  prefix?: string;
  suffix?: string;
}

/** Dígito verificador GS1 (EAN-13 / EAN-8 / UPC-A). */
export function gs1CheckDigit(body: string): number {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const d = body.charCodeAt(body.length - 1 - i) - 48;
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}

/** `n` EAN-13 distintos y válidos con prefijo GS1 Argentina (779). */
export function distinctEans(n: number): string[] {
  return Array.from({ length: n }, (_, i) => {
    const body = `779${String(1000000 + i * 7919).padStart(9, "0")}`;
    return body + gs1CheckDigit(body);
  });
}

/** Destino actual de las teclas: el elemento con foco o, sin foco, window. */
function keyTarget(): Window | Element {
  const el = document.activeElement;
  return el && el !== document.body ? el : window;
}

/**
 * Tecla tal como la entrega el navegador: keydown en el elemento con foco y,
 * si nadie la canceló y es un carácter en un input, el texto entra al campo.
 */
export function press(key: string): void {
  const target = keyTarget();
  const notCancelled = fireEvent.keyDown(target, { key });
  if (
    notCancelled &&
    key.length === 1 &&
    (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
  ) {
    fireEvent.change(target, { target: { value: target.value + key } });
  }
  if (notCancelled && key === "Tab" && target instanceof HTMLElement) target.blur();
}

/** El lector escanea `code`: ráfaga de teclas a `charMs` y el terminador. */
export function wedgeScan(code: string, opts: WedgeOpts = {}): void {
  const { charMs = 8, terminator = "Enter", prefix = "", suffix = "" } = opts;
  for (const ch of prefix + code + suffix) {
    vi.advanceTimersByTime(charMs);
    press(ch);
  }
  vi.advanceTimersByTime(charMs);
  if (terminator === "Tab" || terminator === "TabEnter") press("Tab");
  if (terminator === "TabEnter") vi.advanceTimersByTime(charMs);
  if (terminator === "Enter" || terminator === "TabEnter") press("Enter");
}

/** Una persona tecleando: ~120-250 ms entre teclas. */
export function humanType(text: string, { charMs = 180, enter = false } = {}): void {
  for (const ch of text) {
    vi.advanceTimersByTime(charMs);
    press(ch);
  }
  if (enter) {
    vi.advanceTimersByTime(charMs);
    press("Enter");
  }
}

/** Fake timers que también controlan `performance.now()` (lo usa useScanner). */
export function useWedgeClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
}
