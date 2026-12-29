// Helper de impresión web (H22). Aislado del helper PURO (profiles.ts) porque
// toca el DOM (window.print).
//
// Copias: window.print() no acepta una cantidad de copias, así que para imprimir
// N veces se dispara el diálogo/funcion de impresión N veces en secuencia. En la
// mayoría de impresoras térmicas con auto-print (sin diálogo) esto produce N
// tickets. Con diálogo visible, el usuario confirma cada uno — es la limitación
// del web print (documentada en la UI; la cola/impresión directa llega en F4).
//
// Se mantiene chico y secuencial: un pequeño delay entre llamadas para que el
// navegador alcance a procesar cada trabajo antes de abrir el siguiente.
export function webPrintCopies(copies = 1, gapMs = 350): void {
  if (typeof window === "undefined") return;
  const n = Math.max(1, Math.min(20, Math.trunc(copies) || 1));
  // Primera copia inmediata; las siguientes espaciadas.
  window.print();
  for (let i = 1; i < n; i++) {
    setTimeout(() => window.print(), gapMs * i);
  }
}

// Imprime SOLO el ticket que está dentro de `target` (ADR-111). Con el
// auto-imprimir sin ventana puede haber más de un `.ticket-print` montado (el
// de la venta anterior todavía esperando el CAE, o una ventana abierta): el
// body se marca para aislar y sólo el ticket marcado queda visible al imprimir
// (ver globals.css). Devuelve false si el navegador no pudo imprimir.
export function printTicketIsolated(target: HTMLElement | null, copies = 1, gapMs = 350): boolean {
  if (typeof window === "undefined" || typeof document === "undefined" || !target) return false;
  const body = document.body;
  const n = Math.max(1, Math.min(20, Math.trunc(copies) || 1));
  body.setAttribute("data-print-isolate", "");
  target.setAttribute("data-print-active", "");
  const cleanup = () => {
    target.removeAttribute("data-print-active");
    if (!document.querySelector("[data-print-active]")) body.removeAttribute("data-print-isolate");
  };
  try {
    webPrintCopies(n, gapMs);
  } catch {
    cleanup();
    return false;
  }
  // window.print() bloquea mientras está el diálogo; las copias siguientes van
  // con timers, así que se limpia después de la última.
  setTimeout(cleanup, gapMs * (n - 1) + 300);
  return true;
}

// Web print de un trabajo de la cola que no tiene impresora directa (HW-01):
// el texto ya interpretado de los bytes ESC/POS, en un iframe oculto para no
// tocar la pantalla actual. Devuelve false si el navegador no pudo imprimir.
export function printTextLines(lines: string[]): boolean {
  if (typeof document === "undefined") return false;
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;";
  document.body.appendChild(frame);
  try {
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    if (!doc || !win) return false;
    const pre = doc.createElement("pre");
    pre.style.cssText = "font:12px/1.3 monospace;margin:0;white-space:pre;";
    pre.textContent = lines.join("\n");
    doc.body.style.margin = "0";
    doc.body.appendChild(pre);
    win.focus();
    win.print();
    return true;
  } catch {
    return false;
  } finally {
    setTimeout(() => frame.remove(), 1000);
  }
}
