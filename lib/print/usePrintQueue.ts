"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadBridgeAuth } from "@/lib/hardware/config";
import { BridgePrintDriver, printerBridgeTarget } from "./bridgeDriver";
import {
  PrinterRouterDriver,
  WebPrintFallbackDriver,
  type PrintEnv,
} from "./driverSelect";
import type { Printer } from "./printers";
import {
  WebSerialPrintDriver,
  loadPrinterPairing,
  webSerialAvailable,
} from "./webSerialDriver";
import {
  cancel as cancelJob,
  enqueue,
  nextJob,
  parseQueue,
  recover,
  reprint as reprintJob,
  retry as retryJob,
  runQueueStep,
  type PrintDriver,
  type PrintJob,
} from "./queue";
import {
  PRINT_QUEUE_EVENT,
  PRINT_QUEUE_KEY,
  notifyQueueChange,
} from "./deviceQueue";
import { LEASE_TTL_MS, acquireLease, releaseLease } from "./workerLease";

// Cola de impresión del equipo (F10 · ADR-101): estado en localStorage (la
// impresora es de esta PC) y un ciclo que procesa de a un trabajo mientras
// haya pendientes. Todo en try/catch: sin storage la cola vive en memoria.
//
// HW-03: localStorage es la fuente de verdad (el POS encola desde cualquier
// pantalla con `enqueueOnDevice`, y otra pestaña puede encolar o cancelar):
// cada paso lee el storage antes de escribir y la vista se refresca con el
// evento `storage` (otras pestañas) y PRINT_QUEUE_EVENT (esta pestaña). Procesa
// sólo quien tiene el turno del equipo (lib/print/workerLease.ts).

const STORAGE_KEY = PRINT_QUEUE_KEY;
/** Un "imprimiendo" más viejo que esto es de un procesador que murió. */
const STALE_PRINTING_MS = 60_000;

/** Lo guardado, o null si no hay storage (la cola vive en memoria). */
function loadStrict(): PrintJob[] | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? parseQueue(JSON.parse(raw)) : [];
  } catch {
    return null;
  }
}

function load(): PrintJob[] {
  return loadStrict() ?? [];
}

function persist(q: PrintJob[]) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(q));
  } catch {
    /* sin storage */
  }
  notifyQueueChange();
}

/**
 * Encola un trabajo en la cola de ESTE equipo sin montar el hook (por ejemplo
 * la etiqueta ZPL de un envío, ADR-103). La procesa el procesador del equipo
 * (el del POS o el Diagnóstico) con su driver.
 */
export function addToDeviceQueue(
  job: Pick<PrintJob, "doc" | "label" | "printerId" | "payload"> & {
    maxAttempts?: number;
  },
): PrintJob[] {
  const next = enqueue(load(), { ...job, id: newId() }, Date.now());
  persist(next);
  return next;
}

const newId = () =>
  `j_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export interface PrintQueueOptions {
  /**
   * Toma el turno de procesar aunque lo tenga otro (el Diagnóstico de
   * hardware: es la pantalla que se está mirando).
   */
  force?: boolean;
  /** Sólo procesa los trabajos que acepta (el resto queda para otro procesador). */
  accept?: (job: PrintJob) => boolean;
}

export function usePrintQueue(
  driver: PrintDriver,
  onDone?: (job: PrintJob) => void,
  opts: PrintQueueOptions = {},
) {
  const [queue, setQueue] = useState<PrintJob[]>([]);
  const ref = useRef<PrintJob[]>([]);
  const running = useRef(false);
  const held = useRef(false);
  const releaseAfterRun = useRef<string | null>(null);
  const owner = useRef<string>("");
  if (!owner.current) owner.current = `w_${newId()}`;
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const force = Boolean(opts.force);
  const acceptRef = useRef(opts.accept);
  acceptRef.current = opts.accept;
  const accept = useCallback(
    (j: PrintJob) => !acceptRef.current || acceptRef.current(j),
    [],
  );

  // Estado actual: el del storage (lo pudo cambiar otra pantalla o pestaña).
  const read = useCallback((): PrintJob[] => {
    const s = loadStrict();
    if (s) ref.current = s;
    return ref.current;
  }, []);

  const set = useCallback((q: PrintJob[]) => {
    ref.current = q;
    setQueue(q);
    persist(q);
  }, []);

  // Turno del procesador: se toma al montar y se renueva mientras esté.
  useEffect(() => {
    const me = owner.current;
    const claim = (first: boolean) => {
      const d = acquireLease(me, Date.now(), { force: first && force });
      held.current = d.held;
      // Sólo lo que quedó "imprimiendo" hace rato: un trabajo que otro
      // procesador está mandando ahora no se recupera (saldría dos veces).
      if (d.held && d.recoverable) {
        const now = Date.now();
        const cur = read();
        if (
          cur.some(
            (j) =>
              j.status === "printing" && now - j.updatedAt > STALE_PRINTING_MS,
          )
        )
          set(
            cur.map((j) =>
              j.status === "printing" && now - j.updatedAt > STALE_PRINTING_MS
                ? recover([j], now)[0]!
                : j,
            ),
          );
      }
    };
    setQueue(read());
    claim(true);
    const sync = () => setQueue(read());
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === STORAGE_KEY) sync();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(PRINT_QUEUE_EVENT, sync);
    const t = setInterval(() => claim(false), LEASE_TTL_MS / 3);
    return () => {
      clearInterval(t);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(PRINT_QUEUE_EVENT, sync);
      held.current = false;
      // Con un trabajo saliendo, el turno se suelta al terminarlo.
      if (running.current) releaseAfterRun.current = me;
      else releaseLease(me);
    };
  }, [force, read, set]);

  const tick = useCallback(async () => {
    if (running.current || !held.current) return;
    running.current = true;
    try {
      const done = await runQueueStep(
        read,
        set,
        driver,
        () => Date.now(),
        accept,
      );
      if (done && done.status !== "printing") onDoneRef.current?.(done);
    } finally {
      running.current = false;
      if (releaseAfterRun.current) {
        releaseLease(releaseAfterRun.current);
        releaseAfterRun.current = null;
      }
    }
  }, [accept, driver, read, set]);

  const hasWork = queue.some(
    (j) => (j.status === "pending" || j.status === "printing") && accept(j),
  );
  useEffect(() => {
    if (!hasWork) return;
    const t = setInterval(() => {
      if (held.current && nextJob(read(), Date.now(), accept)) void tick();
    }, 400);
    return () => clearInterval(t);
  }, [accept, hasWork, read, tick]);

  return {
    queue,
    add: (
      job: Pick<PrintJob, "doc" | "label" | "printerId" | "payload"> & {
        maxAttempts?: number;
      },
    ) => set(enqueue(read(), { ...job, id: newId() }, Date.now())),
    retry: (id: string) => set(retryJob(read(), id, Date.now())),
    reprint: (id: string) => set(reprintJob(read(), id, newId(), Date.now())),
    cancel: (id: string) => set(cancelJob(read(), id, Date.now())),
    clearFinished: () =>
      set(
        read().filter(
          (j) => j.status !== "printed" && j.status !== "cancelled",
        ),
      ),
  };
}

/**
 * Driver de la cola según la impresora de cada trabajo (HW-01): Web Serial
 * directo, puente local o web print; los destinos que no son una impresora
 * registrada ("simulator", etiquetas genéricas) van a `fallback`. El puente y
 * los emparejamientos se leen en cada trabajo (se pueden emparejar con la
 * pantalla abierta).
 */
export function usePrinterDriver(
  printers: Printer[] | undefined,
  fallback: PrintDriver,
) {
  const list = useRef<Printer[]>([]);
  list.current = printers ?? [];
  return useMemo(() => {
    const byId = (id: string) => list.current.find((p) => p.id === id) ?? null;
    const env = (): PrintEnv => ({
      bridge: Boolean(loadBridgeAuth()),
      webSerial: webSerialAvailable(),
      serialPaired: (id) => Boolean(loadPrinterPairing(id)),
    });
    const serialTarget = (job: PrintJob) => {
      const p = byId(job.printerId);
      const t = p ? printerBridgeTarget(p) : null;
      return t?.kind === "serial" ? { baudRate: t.baudRate } : null;
    };
    return new PrinterRouterDriver({
      printers: () => list.current,
      env,
      drivers: {
        fallback,
        web: new WebPrintFallbackDriver(),
        bridge: new BridgePrintDriver({
          auth: loadBridgeAuth,
          target: (job) => {
            const p = byId(job.printerId);
            return p ? printerBridgeTarget(p) : null;
          },
        }),
        webserial: new WebSerialPrintDriver({
          match: (job) => loadPrinterPairing(job.printerId),
          settings: serialTarget,
        }),
      },
    });
  }, [fallback]);
}
