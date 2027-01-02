"use client";

import { useCallback, useEffect, useRef } from "react";
import { createClient } from "@/lib/supabase/client";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import { classifySyncError } from "@/lib/pos/offline/sync";
import {
  buildRow,
  enqueue,
  flushBuffer,
  idleTimer,
  onCartSize,
  onTap,
  readBuffer,
  writeBuffer,
  type SaleTimingRow,
  type SendResult,
  type TimerState,
} from "@/lib/pos/saleTiming";
import { useCartStore } from "@/modules/pos/store";

// PRD-20 (ADR-333): segundos y toques por venta. Arranca con el primer ítem
// del carrito, cuenta los pointerdown de la pantalla y, cuando create_sale
// confirma, encola la fila y la envía en segundo plano. Nunca frena ni rompe
// el cobro: `finish` es síncrono, no tira y no se espera.

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function coarsePointer(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(pointer: coarse)").matches
      : false;
  } catch {
    return false;
  }
}

export async function sendSaleTimings(rows: SaleTimingRow[]): Promise<SendResult> {
  // La tabla no está en los tipos generados (no se regeneran): cast.
  const { error } = await createClient()
    .from("pos_sale_timings" as never)
    .upsert(rows as never, { onConflict: "sale_id", ignoreDuplicates: true });
  if (!error) return "ok";
  const d = classifySyncError(error);
  // Red o sesión: se reintenta más tarde. RLS, switch apagado, venta ajena:
  // no va a entrar nunca, se descarta.
  return d === "retry" || d === "auth" ? "retry" : "drop";
}

let flushing = false;
let again = false;
async function flushNow(send: (rows: SaleTimingRow[]) => Promise<SendResult>): Promise<void> {
  if (flushing) {
    // Una fila encolada durante el envío sale en la vuelta siguiente.
    again = true;
    return;
  }
  flushing = true;
  again = false;
  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const st = storage();
    const rows = readBuffer(st, Date.now());
    if (rows.length === 0) {
      writeBuffer(st, rows);
      return;
    }
    const tenantId = await getCurrentTenantId();
    const left = await flushBuffer(rows, tenantId, send);
    // Lo que se encoló mientras se enviaba se conserva.
    const sent = new Set(rows.map((r) => r.sale_id));
    const added = readBuffer(st, Date.now()).filter((r) => !sent.has(r.sale_id));
    writeBuffer(st, [...left, ...added]);
  } catch {
    // Best-effort.
  } finally {
    flushing = false;
  }
  if (again) {
    again = false;
    await flushNow(send);
  }
}

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

/** Corre `fn` cuando el navegador está libre (o en 1,5 s). Devuelve cómo cancelarlo. */
function later(fn: () => void): () => void {
  const w = typeof window !== "undefined" ? (window as IdleWindow) : null;
  if (w?.requestIdleCallback) {
    const id = w.requestIdleCallback(fn, { timeout: 5000 });
    return () => w.cancelIdleCallback?.(id);
  }
  const id = setTimeout(fn, 1500);
  return () => clearTimeout(id);
}

export function usePosSaleTimer(opts: {
  /** pos_settings.measure_sale_timing (default true). */
  enabled: boolean;
  send?: (rows: SaleTimingRow[]) => Promise<SendResult>;
}) {
  const { enabled } = opts;
  const send = opts.send ?? sendSaleTimings;
  const state = useRef<TimerState>(idleTimer());
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const sendRef = useRef(send);
  sendRef.current = send;
  // Envíos diferidos pendientes: se cancelan al salir del POS (la fila queda
  // en la cola local y sale la próxima vez).
  const pending = useRef(new Set<() => void>());
  const schedule = useCallback(() => {
    const cancel = later(() => {
      pending.current.delete(cancel);
      void flushNow(sendRef.current);
    });
    pending.current.add(cancel);
  }, []);
  useEffect(() => {
    const set = pending.current;
    return () => {
      for (const cancel of set) cancel();
      set.clear();
    };
  }, []);

  // Primer ítem → arranca; carrito vacío → se descarta.
  useEffect(() => {
    if (!enabled) {
      state.current = idleTimer();
      return;
    }
    const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    state.current = onCartSize(state.current, useCartStore.getState().lines.length, now());
    return useCartStore.subscribe((s) => {
      state.current = onCartSize(state.current, s.lines.length, now());
    });
  }, [enabled]);

  // Toques: listener pasivo en captura (no cambia ni frena ningún handler).
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const onDown = (e: PointerEvent) => {
      state.current = onTap(state.current, e.pointerType);
    };
    window.addEventListener("pointerdown", onDown, { capture: true, passive: true });
    return () => window.removeEventListener("pointerdown", onDown, { capture: true } as EventListenerOptions);
  }, [enabled]);

  // Lo que quedó de una sesión anterior y lo pendiente al volver la red.
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    schedule();
    window.addEventListener("online", schedule);
    return () => window.removeEventListener("online", schedule);
  }, [enabled, schedule]);

  /** Venta confirmada por el servidor. Síncrono, no tira, no se espera. */
  const finish = useCallback((saleId: string | null | undefined, items: number) => {
    try {
      const snap = state.current;
      state.current = idleTimer();
      if (!enabledRef.current || !saleId || snap.startedAt == null) return;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const coarse = coarsePointer();
      void (async () => {
        try {
          const tenantId = await getCurrentTenantId();
          const row = buildRow(snap, { tenantId, saleId, items, now, coarsePointer: coarse });
          if (!row) return;
          const st = storage();
          writeBuffer(st, enqueue(readBuffer(st, Date.now()), row, Date.now()));
          schedule();
        } catch {
          // Best-effort.
        }
      })();
    } catch {
      // Best-effort.
    }
  }, [schedule]);

  return { finish };
}
