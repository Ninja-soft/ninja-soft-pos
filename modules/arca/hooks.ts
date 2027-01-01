"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { arcaApi, type DebitNoteInput, type DocFilter, type MonitorScope } from "./api";
import { BATCH_RETRY_MAX, retryBatch } from "@/lib/arca/monitor";
import type { ArcaEnv } from "@/lib/arca/labels";
import {
  CAE_REPRINT_EVENT,
  docHasCae,
  fiscalPollDelay,
  FISCAL_POLL_MAX_MS,
  FISCAL_POLL_MS,
  getProvisionalMarks,
  type ProvisionalPrintMark,
} from "@/lib/tickets/caeReprint";

// Facturación electrónica ARCA (F3 · ADR-072).
const KEY = ["arca"] as const;

export function useArcaConfig(enabled = true) {
  return useQuery({ queryKey: [...KEY, "config"], queryFn: arcaApi.config, enabled, staleTime: 30_000 });
}

/** Estado para el POS (cualquier miembro). Silencioso ante errores. */
export function useArcaStatus(enabled = true) {
  return useQuery({
    queryKey: [...KEY, "status"],
    queryFn: arcaApi.status,
    enabled,
    // Sin facturación activa no hay contingencia que vigilar: se revisa cada
    // 5 min (antes, cada minuto en todo POS aunque el negocio no facture).
    refetchInterval: (q) => (q.state.data && !(q.state.data as { enabled?: boolean }).enabled ? 5 * 60_000 : 60_000),
    retry: false,
    staleTime: 30_000,
  });
}

export function useFiscalDocuments(filter: DocFilter, enabled = true, scope?: MonitorScope) {
  return useQuery({
    queryKey: [...KEY, "docs", filter, scope?.storeId ?? null, scope?.ptoVta ?? null],
    queryFn: () => arcaApi.documents(filter, 50, scope),
    enabled,
    refetchInterval: 30_000,
  });
}

export function useSaleFiscalDocuments(saleId: string | null, opts: { fastPoll?: boolean } = {}) {
  return useQuery({
    queryKey: [...KEY, "sale", saleId],
    queryFn: () => arcaApi.saleDocuments(saleId!),
    enabled: Boolean(saleId),
    retry: false,
    // Mientras la factura está en camino, se refresca sola. El ticket recién
    // cobrado (ADR-111) espera el CAE para mostrarse: ahí se mira más seguido.
    refetchInterval: (q) => {
      const docs = q.state.data;
      if (!docs?.some((d) => d.status === "pendiente" || d.status === "enviando")) return false;
      return opts.fastPoll ? 2_000 : 8_000;
    },
  });
}

/**
 * Estado del comprobante fiscal de una venta (FIS-002 · ADR-232). Lee
 * `fiscal_documents` por RLS (nunca service_role). Mientras el comprobante
 * está en camino se consulta cada 5 s (o `fastMs` los primeros `fastForMs`,
 * ticket recién cobrado) hasta 2 min; después queda `refresh()` manual.
 * Comparte la caché con useSaleFiscalDocuments.
 */
export function useFiscalDocStatus(
  saleId: string | null,
  opts: { enabled?: boolean; intervalMs?: number; fastMs?: number; fastForMs?: number; maxMs?: number } = {},
) {
  const enabled = (opts.enabled ?? true) && Boolean(saleId);
  const intervalMs = opts.intervalMs ?? FISCAL_POLL_MS;
  const maxMs = opts.maxMs ?? FISCAL_POLL_MAX_MS;
  const startedAt = useRef(Date.now());
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    startedAt.current = Date.now();
    setTimedOut(false);
    if (!enabled) return;
    const t = setTimeout(() => setTimedOut(true), maxMs);
    return () => clearTimeout(t);
  }, [saleId, enabled, maxMs]);

  const q = useQuery({
    queryKey: [...KEY, "sale", saleId],
    queryFn: () => arcaApi.saleDocuments(saleId!),
    enabled,
    retry: false,
    refetchInterval: (query) =>
      fiscalPollDelay({
        docs: query.state.data,
        elapsedMs: Date.now() - startedAt.current,
        intervalMs,
        fastMs: opts.fastMs,
        fastForMs: opts.fastForMs,
        maxMs,
      }),
  });
  const docs = q.data ?? [];
  const doc = docs.find((d) => d.origin === "sale") ?? null;
  const inFlight = doc != null && (doc.status === "pendiente" || doc.status === "enviando");
  const { refetch } = q;
  const refresh = useCallback(() => refetch(), [refetch]);
  return {
    ...q,
    docs,
    doc,
    approved: docHasCae(doc),
    /** Se dejó de consultar solo: el comprobante sigue en camino. */
    pollingStopped: enabled && inFlight && timedOut,
    refresh,
  };
}

/** FIS-002: ventas de una lista que ya tienen CAE (sale_id → aprobado). */
export function useSalesCaeStatus(saleIds: string[], enabled = true) {
  const ids = [...new Set(saleIds)].sort();
  return useQuery({
    queryKey: [...KEY, "sales-cae", ids],
    queryFn: async () => {
      const rows = await arcaApi.salesCaeStatus(ids);
      const out: Record<string, boolean> = {};
      for (const r of rows) out[r.sale_id] = out[r.sale_id] || docHasCae(r);
      return out;
    },
    enabled: enabled && ids.length > 0,
    staleTime: 10_000,
    retry: false,
  });
}

/** FIS-002: marcas locales de tickets impresos sin CAE (se actualizan solas). */
export function useProvisionalMarks(): Record<string, ProvisionalPrintMark> {
  const [marks, setMarks] = useState<Record<string, ProvisionalPrintMark>>({});
  useEffect(() => {
    const sync = () => setMarks(getProvisionalMarks());
    sync();
    window.addEventListener(CAE_REPRINT_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(CAE_REPRINT_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return marks;
}

/** FIS-010: comprobantes sin reintentos para el reproceso en lote. */
export function useDeadLetterDocuments(scope: MonitorScope, enabled = true) {
  return useQuery({
    queryKey: [...KEY, "dead-letter", scope.storeId, scope.ptoVta],
    queryFn: () => arcaApi.deadLetter(scope, BATCH_RETRY_MAX),
    enabled,
    refetchInterval: 60_000,
  });
}

/** FIS-009/010: numeración por serie. */
export function useSeriesChecks(enabled = true) {
  return useQuery({ queryKey: [...KEY, "series"], queryFn: arcaApi.seriesChecks, enabled, staleTime: 30_000 });
}

/** FIS-010: métricas de 24 h (arca_monitor_stats). */
export function useMonitorStats(scope: MonitorScope, enabled = true) {
  return useQuery({
    queryKey: [...KEY, "stats", scope.storeId, scope.ptoVta],
    queryFn: () => arcaApi.monitorStats(scope),
    enabled,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function useFiscalEvents(enabled = true) {
  return useQuery({ queryKey: [...KEY, "events"], queryFn: () => arcaApi.events(), enabled, refetchInterval: 60_000 });
}

export function useArcaPlatform(enabled = true) {
  return useQuery({ queryKey: [...KEY, "platform"], queryFn: arcaApi.platformGet, enabled });
}

export function useArcaMutations() {
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: KEY });
  return {
    saveSettings: useMutation({ mutationFn: arcaApi.saveSettings, onSuccess: done }),
    setEnvironment: useMutation({
      mutationFn: (v: { env: ArcaEnv; reason?: string }) => arcaApi.setEnvironment(v.env, v.reason),
      onSuccess: done,
    }),
    setTicketMode: useMutation({ mutationFn: arcaApi.setTicketMode, onSuccess: done }),
    retry: useMutation({
      mutationFn: async (id: string) => {
        const r = await arcaApi.retryDocument(id);
        // Vuelve a la cola: se intenta ya (si falla, queda para el cron).
        if (r.status === "pendiente") await arcaApi.reintentar(id).catch(() => undefined);
        return r;
      },
      onSuccess: done,
    }),
    enqueueSale: useMutation({
      mutationFn: async (saleId: string) => {
        const r = await arcaApi.enqueueSale(saleId);
        await arcaApi.emitir(r.id).catch(() => undefined);
        return r;
      },
      onSuccess: done,
    }),
    /** FIS-012: encola la nota de débito y la manda ya (si falla, queda para el cron). */
    enqueueDebitNote: useMutation({
      mutationFn: async (v: DebitNoteInput) => {
        const r = await arcaApi.enqueueDebitNote(v);
        if (r.status === "pendiente") await arcaApi.emitir(r.id).catch(() => undefined);
        return r;
      },
      onSuccess: done,
    }),
    emitir: useMutation({ mutationFn: (id?: string) => arcaApi.emitir(id), onSuccess: done }),
    deleteCertificate: useMutation({ mutationFn: arcaApi.deleteCertificate, onSuccess: done }),
    setStorePos: useMutation({
      mutationFn: (v: { id: string; n: number | null }) => arcaApi.setStorePos(v.id, v.n),
      onSuccess: done,
    }),
    setRegisterPos: useMutation({
      mutationFn: (v: { id: string; n: number | null }) => arcaApi.setRegisterPos(v.id, v.n),
      onSuccess: done,
    }),
    testConexion: useMutation({ mutationFn: arcaApi.testConexion, onSuccess: done }),
    generarCsr: useMutation({
      mutationFn: (v: { env: ArcaEnv; alias?: string; organization?: string }) =>
        arcaApi.generarCsr(v.env, v.alias, v.organization),
      onSuccess: done,
    }),
    subirCertificado: useMutation({
      mutationFn: (v: { env: ArcaEnv; cert: string }) => arcaApi.subirCertificado(v.env, v.cert),
      onSuccess: done,
    }),
    caeaTareas: useMutation({ mutationFn: arcaApi.caeaTareas, onSuccess: done }),
    chequearSerie: useMutation({
      mutationFn: (v: { env: ArcaEnv; ptoVta: number; cbteTipo: number }) => arcaApi.chequearSerie(v.env, v.ptoVta, v.cbteTipo),
      onSuccess: done,
    }),
    /**
     * FIS-010: reproceso en lote de dead-letter (hasta 50). Cada uno pasa por
     * arca_document_retry (valida rol, feature y estado, y audita); después se
     * procesa la cola una vez (si falla, queda para el cron).
     */
    retryBatch: useMutation({
      mutationFn: async (ids: string[]) => {
        const r = await retryBatch(ids, arcaApi.retryDocument);
        if (r.queued > 0) await arcaApi.emitir().catch(() => undefined);
        return r;
      },
      onSuccess: done,
    }),
  };
}

export function usePlatformMutations() {
  const qc = useQueryClient();
  // El padrón usa el mismo certificado: su estado también cambia.
  const done = () => {
    void qc.invalidateQueries({ queryKey: [...KEY, "platform"] });
    void qc.invalidateQueries({ queryKey: ["arca-padron"] });
  };
  return {
    setCuit: useMutation({
      mutationFn: (v: { env: ArcaEnv; cuit: string }) => arcaApi.platformSetCuit(v.env, v.cuit),
      onSuccess: done,
    }),
    generarCsr: useMutation({
      mutationFn: (v: { env: ArcaEnv; alias?: string; organization?: string }) =>
        arcaApi.platformGenerarCsr(v.env, v.alias, v.organization),
      onSuccess: done,
    }),
    subirCertificado: useMutation({
      mutationFn: (v: { env: ArcaEnv; cert: string }) => arcaApi.platformSubirCertificado(v.env, v.cert),
      onSuccess: done,
    }),
    subirPar: useMutation({
      mutationFn: (v: { env: ArcaEnv; cert: string; key: string; cuit?: string }) =>
        arcaApi.platformSubirPar(v.env, v.cert, v.key, v.cuit),
      onSuccess: done,
    }),
  };
}

// ---------------------------------------------------------------------------
// FIS-015 · FCE MiPyME (detrás del flag arca_fce; la base lo exige).
// ---------------------------------------------------------------------------
export function useFceState(enabled = true) {
  return useQuery({ queryKey: [...KEY, "fce"], queryFn: arcaApi.fceGet, enabled, staleTime: 30_000 });
}

export function useFceMutations() {
  const qc = useQueryClient();
  return {
    save: useMutation({
      mutationFn: arcaApi.fceSave,
      onSuccess: () => void qc.invalidateQueries({ queryKey: [...KEY, "fce"] }),
    }),
    setCustomer: useMutation({
      mutationFn: (v: { customerId: string; obligado: boolean }) => arcaApi.customerSetFceObligado(v.customerId, v.obligado),
      onSuccess: () => void qc.invalidateQueries({ queryKey: ["customers"] }),
    }),
  };
}
