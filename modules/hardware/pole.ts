"use client";

import { useEffect, useRef } from "react";
import { loadBridgeAuth, loadHardwarePairing, type RegisterHardware } from "@/lib/hardware/config";
import { poleDisplayTransport } from "@/lib/hardware/devices";
import { PoleDisplaySender, poleStateFromDisplay } from "@/lib/hardware/poleDriver";
import { onLocalDisplayState, type DisplayState } from "@/lib/pos/customerDisplay";
import { transportSupport } from "@/lib/payments/terminal/transports";

// =============================================================================
// Visor de cliente de 2 líneas en el POS (HW-05 · ADR-318).
// Con el flag del negocio prendido y un visor cargado en la caja, escucha lo
// que el POS publica para la pantalla del cliente y lo manda al visor. Sin
// Web Serial en este navegador (y sin puente) no hace nada: el POS sigue igual.
// =============================================================================

export function usePoleDisplayMirror(hw: RegisterHardware | null, enabled: boolean, business: string | null): void {
  const device = hw?.poleDisplay ?? null;
  const registerId = hw?.registerId ?? null;
  const key = device ? JSON.stringify(device) : "";
  const warned = useRef(false);

  useEffect(() => {
    if (!enabled || !device || !registerId || device.transport === "none") return;
    if (typeof window === "undefined") return;
    if (device.transport === "webserial" && !transportSupport().webserial) return;
    let sender: PoleDisplaySender;
    try {
      sender = new PoleDisplaySender(
        poleDisplayTransport(device, loadHardwarePairing(registerId, "pole_display"), loadBridgeAuth()),
        {
          protocol: device.protocol,
          business: business ?? "",
          onError: (msg) => {
            if (warned.current) return;
            warned.current = true;
            console.warn(`Visor de cliente: ${msg}`);
          },
        },
      );
    } catch {
      // Falta emparejar en esta PC: sin visor, sin frenar el POS.
      return;
    }
    sender.push({ kind: "idle" });
    let prev: DisplayState | null = null;
    const off = onLocalDisplayState((s) => {
      sender.push(poleStateFromDisplay(s, prev));
      prev = s;
    });
    return () => {
      off();
      void sender.close();
    };
  }, [enabled, registerId, key, business]); // eslint-disable-line react-hooks/exhaustive-deps
}
