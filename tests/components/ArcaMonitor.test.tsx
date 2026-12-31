// FIS-010 (ADR-283): monitor fiscal con métricas de 24 h, numeración por serie
// ("Chequear ahora"), filtro por sucursal y PV, y reproceso en lote.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ArcaConfig, FiscalDocument, MonitorScope, MonitorStats, SeriesCheck } from "@/modules/arca/api";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const chequearSerie = vi.fn();
const retryBatch = vi.fn();
const emitir = vi.fn();
const retry = vi.fn();
const mut = (fn: ReturnType<typeof vi.fn>) => ({ mutateAsync: fn, mutate: fn, isPending: false });

let series: SeriesCheck[] = [];
let stats: MonitorStats | undefined;
let dead: FiscalDocument[] = [];
const statsScopes: MonitorScope[] = [];
const docScopes: (MonitorScope | undefined)[] = [];

vi.mock("@/modules/arca/hooks", () => ({
  useArcaMutations: () => ({
    chequearSerie: mut(chequearSerie),
    retryBatch: mut(retryBatch),
    emitir: mut(emitir),
    retry: mut(retry),
  }),
  useFiscalDocuments: (_f: string, _e: boolean, scope?: MonitorScope) => {
    docScopes.push(scope);
    return { data: [], isLoading: false };
  },
  useFiscalEvents: () => ({ data: [] }),
  useSeriesChecks: () => ({ data: series, isLoading: false }),
  useMonitorStats: (scope: MonitorScope) => {
    statsScopes.push(scope);
    return { data: stats, isLoading: false, isError: false };
  },
  useDeadLetterDocuments: () => ({ data: dead }),
}));

import { ArcaMonitor } from "@/components/arca/ArcaMonitor";

const recent = () => new Date(Date.now() - 3600_000).toISOString();

function seriesRow(over: Partial<SeriesCheck>): SeriesCheck {
  return {
    id: "c1",
    environment: "produccion",
    pto_vta: 2,
    cbte_tipo: 6,
    local_last: 5,
    arca_last: 5,
    status: "ok",
    message: null,
    drift_since: null,
    checked_at: recent(),
    ...over,
  };
}

function doc(id: string, nro: number): FiscalDocument {
  return {
    id,
    sale_id: `s-${id}`,
    return_id: null,
    origin: "sale",
    environment: "produccion",
    store_id: "s1",
    cbte_letter: "B",
    cbte_tipo: 6,
    pto_vta: 2,
    cbte_nro: nro,
    cbte_fch: null,
    imp_total: 100,
    status: "requiere_accion",
    attempts: 10,
    next_attempt_at: null,
    dead_letter_at: recent(),
    cae: null,
    cae_vto: null,
    qr_url: null,
    last_error_code: "reintentos_agotados",
    last_error_msg: "Reintentos agotados",
    observations: null,
    emission_type: "CAE",
    inform_status: null,
    informed_at: null,
    approved_at: null,
    created_at: recent(),
  };
}

function config(): ArcaConfig {
  return {
    settings: null,
    feature: true,
    can_owner: true,
    platform: {},
    emitter: { cuit: null, iva_condition: null },
    certificates: [],
    checklist: { mode: "propio", ready: true, items: [] },
    stores: [
      { id: "s1", name: "Centro", afip_pos_number: 2, is_default: true, registers: [] },
      { id: "s2", name: "Norte", afip_pos_number: 3, is_default: false, registers: [] },
    ],
    counts: {},
    caea: [],
    dead_letter: dead.length,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  statsScopes.length = 0;
  docScopes.length = 0;
  series = [
    seriesRow({ id: "c1", pto_vta: 2, status: "ok" }),
    seriesRow({ id: "c2", pto_vta: 3, status: "drift_ahead", arca_last: 9 }),
    seriesRow({ id: "c3", pto_vta: 2, cbte_tipo: 1, status: "error", message: "sin_respuesta: timeout" }),
  ];
  stats = {
    since: recent(),
    approved: 12,
    rejected: 3,
    retried: 2,
    dead_letter: 1,
    attempts: 17,
    p95_ms: 1240,
    by_series: [{ environment: "produccion", pto_vta: 2, cbte_tipo: 6, approved: 12, rejected: 3, attempts: 15, p95_ms: 1240 }],
  };
  dead = [doc("d1", 11), doc("d2", 12)];
});

describe("ArcaMonitor · FIS-010", () => {
  it("muestra las métricas de 24 h", () => {
    render(<ArcaMonitor config={config()} canWrite />);
    const s = screen.getByRole("region", { name: "Últimas 24 horas" });
    expect(within(s).getByText("12")).toBeTruthy();
    expect(within(s).getByText("3")).toBeTruthy();
    expect(within(s).getByText("80 %")).toBeTruthy();
    expect(within(s).getByText("1,2 s")).toBeTruthy();
    expect(within(s).getByText("1 sin reintentos")).toBeTruthy();
  });

  it("numeración: verde, rojo y ámbar por serie, con las métricas de la serie", () => {
    render(<ArcaMonitor config={config()} canWrite />);
    const card = screen.getByRole("region", { name: "Numeración" });
    expect(within(card).getByText("Al día")).toBeTruthy();
    expect(within(card).getByText("ARCA tiene más")).toBeTruthy();
    expect(within(card).getByText("Sin chequear")).toBeTruthy();
    expect(within(card).getByText(/N° 9/)).toBeTruthy();
    expect(within(card).getByText(/12 aprobadas, 3 rechazadas/)).toBeTruthy();
  });

  it("Chequear ahora llama a la Edge con la serie y avisa el resultado", async () => {
    chequearSerie.mockResolvedValue({ ok: true, status: "ok", arca_last: 9 });
    render(<ArcaMonitor config={config()} canWrite />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Chequear ahora PV 0003 Factura B" }));
    });
    expect(chequearSerie).toHaveBeenCalledWith({ env: "produccion", ptoVta: 3, cbteTipo: 6 });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Coincide con ARCA" }));
  });

  it("sin permiso de escritura no se chequea ni se reprocesa", () => {
    render(<ArcaMonitor config={config()} canWrite={false} />);
    for (const b of screen.getAllByRole("button", { name: /Chequear ahora/ })) expect((b as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /Reprocesar/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("filtro por punto de venta: recorta la numeración y pasa el alcance a las métricas y la lista", async () => {
    render(<ArcaMonitor config={config()} canWrite />);
    const pv = screen.getByRole("combobox", { name: "Punto de venta" });
    fireEvent.keyDown(pv, { key: "ArrowDown" });
    await act(async () => {
      fireEvent.click(await screen.findByRole("option", { name: "PV 0003" }));
    });
    const card = screen.getByRole("region", { name: "Numeración" });
    expect(within(card).queryByText("Al día")).toBeNull();
    expect(within(card).getByText("ARCA tiene más")).toBeTruthy();
    expect(statsScopes.at(-1)).toEqual({ storeId: null, ptoVta: 3 });
    expect(docScopes.at(-1)).toEqual({ storeId: null, ptoVta: 3 });
  });

  it("filtro por sucursal: sólo las series de sus PV", async () => {
    render(<ArcaMonitor config={config()} canWrite />);
    const st = screen.getByRole("combobox", { name: "Sucursal" });
    fireEvent.keyDown(st, { key: "ArrowDown" });
    await act(async () => {
      fireEvent.click(await screen.findByRole("option", { name: "Centro" }));
    });
    const card = screen.getByRole("region", { name: "Numeración" });
    expect(within(card).queryByText("ARCA tiene más")).toBeNull();
    expect(within(card).getByText("Al día")).toBeTruthy();
    expect(statsScopes.at(-1)).toEqual({ storeId: "s1", ptoVta: null });
  });

  it("reproceso en lote: elegir todos y reprocesar manda los ids seleccionados", async () => {
    retryBatch.mockResolvedValue({ queued: 2, blocked: 0, failed: 0, skipped: [] });
    render(<ArcaMonitor config={config()} canWrite />);
    const panel = screen.getByRole("region", { name: "Sin reintentos" });
    const btn = within(panel).getByRole("button", { name: /Reprocesar/ }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Elegir todos" }));
    expect(btn.textContent).toContain("(2)");
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(retryBatch).toHaveBeenCalledWith(["d1", "d2"]);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "2 vuelven a la cola", variant: "success" })));
  });

  it("reproceso en lote: uno solo, y avisa los que siguen frenados", async () => {
    retryBatch.mockResolvedValue({ queued: 0, blocked: 1, failed: 0, skipped: [] });
    render(<ArcaMonitor config={config()} canWrite />);
    const panel = screen.getByRole("region", { name: "Sin reintentos" });
    const boxes = within(panel).getAllByRole("checkbox").filter((b) => b.getAttribute("aria-label") !== "Elegir todos");
    fireEvent.click(boxes[1]!);
    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: /Reprocesar/ }));
    });
    expect(retryBatch).toHaveBeenCalledWith(["d2"]);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Ninguno volvió a la cola", description: "1 siguen esperando un dato" }));
  });

  it("sin dead-letter no aparece el panel; sin series, estado vacío", () => {
    dead = [];
    series = [];
    render(<ArcaMonitor config={config()} canWrite />);
    expect(screen.queryByRole("region", { name: "Sin reintentos" })).toBeNull();
    expect(screen.getByText("Acá vas a ver la numeración de cada punto de venta")).toBeTruthy();
  });
});
