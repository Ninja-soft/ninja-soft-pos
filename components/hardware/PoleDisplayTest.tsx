"use client";

import { useEffect, useRef, useState } from "react";
import { MonitorSmartphone } from "lucide-react";
import { Button } from "@/components/ui/Button";
import type { ByteTransport } from "@/lib/payments/terminal/framing";
import {
  loadBridgeAuth,
  loadHardwarePairing,
  pairingProblem,
  poleDeviceProblem,
  type PoleDisplayDevice,
} from "@/lib/hardware/config";
import { poleDisplayTransport } from "@/lib/hardware/devices";
import { decodePole } from "@/lib/hardware/poleDisplay";
import { POLE_TEST_STEPS, PoleDisplaySender } from "@/lib/hardware/poleDriver";
import { transportSupport } from "@/lib/payments/terminal/transports";

// Prueba guiada del visor de cliente (HW-05 · ADR-318): manda Espera, Ítem,
// Total, Vuelto y Gracias al visor de la caja. El emulador de al lado dibuja
// los bytes que recibió el transporte: si el visor real muestra otra cosa, es
// el juego de comandos o la velocidad.

export type PoleTestLog = (result: "ok" | "warn" | "error", detail: string) => void;

export function PoleDisplayTest({
  device,
  registerId,
  business,
  onLog,
  makeTransport,
}: {
  device: PoleDisplayDevice;
  registerId: string;
  business: string | null;
  onLog?: PoleTestLog;
  /** Para tests: reemplaza la fábrica de transportes. */
  makeTransport?: (d: PoleDisplayDevice) => ByteTransport;
}) {
  const [step, setStep] = useState(-1);
  const [shown, setShown] = useState<[string, string] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const senderRef = useRef<PoleDisplaySender | null>(null);

  useEffect(
    () => () => {
      void senderRef.current?.close();
      senderRef.current = null;
    },
    [],
  );

  if (device.transport === "none") {
    return <p className="text-xs text-muted-foreground">Esta caja no tiene visor cargado.</p>;
  }

  const support = typeof window === "undefined" ? null : transportSupport();
  const unsupported = device.transport === "webserial" && support !== null && !support.webserial;
  const cfgProblem = poleDeviceProblem(device);
  const localProblem =
    typeof window === "undefined"
      ? null
      : pairingProblem(device.transport, loadHardwarePairing(registerId, "pole_display"), loadBridgeAuth());
  const problem = unsupported
    ? "Este navegador no tiene Web Serial: usá el puente local para el visor."
    : (cfgProblem ?? localProblem);

  async function next() {
    const i = step + 1;
    if (i >= POLE_TEST_STEPS.length) {
      await senderRef.current?.close();
      senderRef.current = null;
      setStep(-1);
      onLog?.(error ? "error" : "ok", error ?? "Visor: se mandaron los 5 pasos. Confirmá que el visor los mostró.");
      return;
    }
    if (!senderRef.current) {
      try {
        const t = makeTransport
          ? makeTransport(device)
          : poleDisplayTransport(device, loadHardwarePairing(registerId, "pole_display"), loadBridgeAuth());
        senderRef.current = new PoleDisplaySender(t, {
          protocol: device.protocol,
          business: business ?? "",
          retryMs: 0,
          onError: (m) => setError(m),
        });
      } catch (e) {
        const m = e instanceof Error ? e.message : "No se pudo conectar el visor";
        setError(m);
        onLog?.("error", m);
        return;
      }
    }
    setError(null);
    const sender = senderRef.current;
    sender.push(POLE_TEST_STEPS[i]!.state);
    await sender.flush();
    // El emulador dibuja lo que recibió el transporte, no lo que se quiso mandar.
    if (sender.lastBytes) setShown(decodePole(sender.lastBytes));
    setStep(i);
  }

  const last = step === POLE_TEST_STEPS.length - 1;
  return (
    <div className="space-y-2">
      {problem && <p className="text-xs text-warning">{problem}</p>}
      <Button size="sm" onClick={() => void next()} disabled={Boolean(problem)}>
        <MonitorSmartphone size={14} />{" "}
        {step < 0 ? "Probar visor" : last ? "Terminar prueba" : `Siguiente: ${POLE_TEST_STEPS[step + 1]!.label}`}
      </Button>
      {step >= 0 && (
        <p className="text-xs text-muted-foreground">
          Paso {step + 1} de {POLE_TEST_STEPS.length}: {POLE_TEST_STEPS[step]!.label}
        </p>
      )}
      {shown && (
        <div className="w-fit max-w-full overflow-x-auto rounded-md border border-border bg-background px-3 py-2">
          <pre className="font-mono text-sm leading-5 text-success" aria-label="Emulador del visor">
            {shown.join("\n")}
          </pre>
        </div>
      )}
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}
