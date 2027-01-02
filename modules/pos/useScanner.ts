"use client";

import { useEffect, useRef } from "react";
import { parsePosCode } from "@/lib/barcode/posCodes";

// Información de un escaneo completo, expuesta por onRaw para diagnóstico.
export interface ScanInfo {
  raw: string; // lo capturado tal cual (antes de limpiar prefijo/sufijo)
  code: string; // el código ya limpio (prefijo/sufijo removidos)
  length: number; // largo del código limpio
  durationMs: number; // tiempo entre el primer y último caracter
  avgGapMs: number; // gap promedio entre caracteres
  format: string; // formato inferido (EAN-13, etc.)
  duplicate: boolean; // true si se ignoró por anti-duplicado
}

export interface UseScannerOpts {
  enabled?: boolean;
  gapMs?: number;
  minLength?: number;
  prefix?: string;
  suffix?: string;
  beep?: boolean;
  dupMs?: number;
  onRaw?: (info: ScanInfo) => void;
}

// Infiere el formato del código a partir de su contenido. Heurística simple,
// suficiente para el diagnóstico del lector.
export function inferFormat(code: string): string {
  // QR interno de un cobro en espera o una venta pausada (HW-06) o la
  // credencial de un cliente (HW-07).
  const pos = parsePosCode(code);
  if (pos) return pos.kind === "customer" ? "QR de cliente (NinjaSoft)" : "QR de cobro (NinjaSoft)";
  if (/^https?:\/\//i.test(code)) return "URL/QR";
  if (/^\d+$/.test(code)) {
    if (code.length === 13) return "EAN-13";
    if (code.length === 8) return "EAN-8";
    if (code.length === 12) return "UPC-A";
    return "Numérico";
  }
  return "Alfanumérico (Code 39/128)";
}

// HW-08: el lector teclea también en el input con foco (p. ej. la búsqueda del
// POS). Tras la lectura se saca del campo el código escaneado (al final, como
// lo dejó el lector) y se conserva lo que la persona ya había tipeado antes.
export function stripScannedCode(value: string, code: string): string {
  const v = value.trimEnd();
  return code && v.endsWith(code) ? v.slice(0, v.length - code.length) : value;
}

// AudioContext perezoso compartido para el beep de feedback.
let audioCtx: AudioContext | null = null;
function beepNow() {
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!Ctor) return;
    if (!audioCtx) audioCtx = new Ctor();
    if (audioCtx.state === "suspended") void audioCtx.resume();
    const ctx = audioCtx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 880;
    gain.gain.value = 0.05;
    osc.connect(gain);
    gain.connect(ctx.destination);
    const now = ctx.currentTime;
    osc.start(now);
    osc.stop(now + 0.08);
  } catch {
    // Audio bloqueado o no disponible: silencioso.
  }
}

// Captura de lectores de código de barras USB / Bluetooth (HID), que se
// comportan como teclado: emiten los caracteres muy rápido y cierran con Enter.
// Heurística: si los caracteres llegan con < gapMs entre sí y termina en Enter,
// se considera un escaneo (y NO tipeo humano). Funciona sin foco en un input.
export function useScanner(
  onScan: (code: string) => void,
  opts: UseScannerOpts = {},
) {
  const {
    enabled = true,
    gapMs = 50,
    minLength = 3,
    prefix = "",
    suffix = "",
    beep = false,
    dupMs = 1500,
    onRaw,
  } = opts;

  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;
  const onRawRef = useRef(onRaw);
  onRawRef.current = onRaw;

  useEffect(() => {
    if (!enabled) return;
    let buffer = "";
    let last = 0;
    let firstTs = 0;
    let count = 0; // caracteres acumulados
    let lastCode = "";
    let lastAccepted = 0;

    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const now = performance.now();

      if (e.key === "Enter") {
        if (buffer.length >= minLength && now - last < gapMs * 4) {
          const raw = buffer;
          buffer = "";
          // HW-08: el Enter del lector es del escáner. Sin esto también
          // disparaba el Enter del input con foco (Caja rápida: quickEnter) y
          // el producto entraba dos veces, o enviaba el formulario abierto.
          e.preventDefault();
          e.stopPropagation();

          // Limpieza de prefijo/sufijo configurados por el tenant.
          let code = raw;
          if (prefix && code.startsWith(prefix)) code = code.slice(prefix.length);
          if (suffix && code.endsWith(suffix))
            code = code.slice(0, code.length - suffix.length);

          const durationMs = count > 0 ? now - firstTs : 0;
          const avgGapMs = count > 1 ? durationMs / (count - 1) : 0;

          // Anti-duplicado: mismo código dentro de la ventana → ignorado.
          const duplicate =
            dupMs > 0 && code === lastCode && now - lastAccepted < dupMs;

          const info: ScanInfo = {
            raw,
            code,
            length: code.length,
            durationMs,
            avgGapMs,
            format: inferFormat(code),
            duplicate,
          };

          if (onRawRef.current) onRawRef.current(info);

          if (!duplicate) {
            lastCode = code;
            lastAccepted = now;
            if (beep) beepNow();
            onScanRef.current(code);
          }
        } else {
          buffer = "";
        }
        count = 0;
        return;
      }

      if (e.key.length === 1) {
        // Gap grande => empezó tipeo humano: reiniciamos el buffer.
        if (now - last > gapMs) {
          buffer = "";
          count = 0;
        }
        if (count === 0) firstTs = now;
        buffer += e.key;
        count += 1;
        last = now;
      }
    };

    // Captura: se decide antes que los onKeyDown de React del input con foco.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [enabled, gapMs, minLength, prefix, suffix, beep, dupMs]);
}
