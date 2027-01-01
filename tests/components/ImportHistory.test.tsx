// PRD-18 (ADR-308): historial de importaciones. Lista de lotes, "Ver detalle",
// "Simular deshacer" (dry-run al abrir) y "Deshacer" (apply) con las filas
// omitidas y su motivo.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ImportBatch, ImportBatchRow } from "@/modules/imports/history";
import type { ImportRevertResult } from "@/lib/import/revert";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

let batches: ImportBatch[] = [];
let rows: ImportBatchRow[] = [];
vi.mock("@/modules/imports/history", async (orig) => {
  const real = (await orig()) as typeof import("@/modules/imports/history");
  return {
    ...real,
    useImportBatches: () => ({ data: batches, isLoading: false, error: null }),
    useImportBatchRows: (id: string | null) => ({ data: id ? rows : undefined, isLoading: false, error: null }),
  };
});

const revert = vi.fn();
vi.mock("@/lib/import/revert", async (orig) => {
  const real = (await orig()) as typeof import("@/lib/import/revert");
  return { ...real, revertImportBatch: (...a: unknown[]) => revert(...a) };
});

import { ImportHistory } from "@/components/import/ImportHistory";

const now = new Date().toISOString();
const batch = (over: Partial<ImportBatch> = {}): ImportBatch => ({
  id: "b1",
  entity: "stock",
  file_name: "stock.xlsx",
  status: "applied",
  total_rows: 3,
  created_count: 1,
  updated_count: 2,
  skipped_count: 0,
  error_count: 0,
  tracked_count: 3,
  reverted_count: 0,
  created_at: now,
  reverted_at: null,
  ...over,
});

const result = (over: Partial<ImportRevertResult> = {}): ImportRevertResult => ({
  applied: false,
  already_reverted: false,
  batch_id: "b1",
  entity: "stock",
  status: "applied",
  reverted: 2,
  skipped_changed: 0,
  skipped_missing: 1,
  skipped_in_use: 0,
  errors: 0,
  warnings: 1,
  rows: [
    { row_id: "r1", entity_id: "p1", label: "Yerba · Centro", action: "adjust", status: "reverted", message: "later_movements" },
    { row_id: "r2", entity_id: "p2", label: "Azúcar · Centro", action: "adjust", status: "reverted", message: null },
    { row_id: "r3", entity_id: "p3", label: "Café · Centro", action: "adjust", status: "skipped_missing", message: null },
  ],
  ...over,
});

function renderIt() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ImportHistory />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  revert.mockReset();
  toast.mockReset();
  batches = [batch()];
  rows = [];
});

describe("ImportHistory", () => {
  it("lista los lotes con entidad, archivo, conteos y estado", () => {
    batches = [batch(), batch({ id: "b2", entity: "price_lists", file_name: null, status: "reverted", created_count: 0, updated_count: 0 })];
    renderIt();
    const list = screen.getByRole("list", { name: "Importaciones" });
    expect(within(list).getByText("Stock por sucursal")).toBeInTheDocument();
    expect(within(list).getByText(/stock\.xlsx/)).toBeInTheDocument();
    expect(within(list).getByText("1 creado · 2 actualizados")).toBeInTheDocument();
    expect(within(list).getByText("Listas de precios")).toBeInTheDocument();
    expect(within(list).getByText("Deshecha")).toBeInTheDocument();
    // El lote deshecho no ofrece deshacer; el aplicado sí.
    expect(within(list).getAllByRole("button", { name: /Simular deshacer/ })).toHaveLength(1);
  });

  it("no ofrece deshacer pasados los 30 días", () => {
    batches = [batch({ created_at: new Date(Date.now() - 31 * 86_400_000).toISOString() })];
    renderIt();
    expect(screen.queryByRole("button", { name: /Simular deshacer/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Ver detalle/ })).toBeInTheDocument();
  });

  it("muestra el estado vacío", () => {
    batches = [];
    renderIt();
    expect(screen.getByText("Todavía no hay importaciones")).toBeInTheDocument();
  });

  it("Ver detalle muestra las filas con su acción y estado", () => {
    rows = [
      { id: "r1", seq: 1, entity_id: "p1", label: "Yerba · Centro", action: "adjust", revert_status: null, revert_message: null, reverted_at: null },
      { id: "r2", seq: 2, entity_id: "p2", label: "Sucursal Norte", action: "create", revert_status: "skipped_in_use", revert_message: "store_in_use", reverted_at: null },
    ];
    renderIt();
    fireEvent.click(screen.getByRole("button", { name: /Ver detalle/ }));
    const list = screen.getByRole("list", { name: "Filas de la importación" });
    expect(within(list).getByText("Yerba · Centro")).toBeInTheDocument();
    expect(within(list).getByText("Stock ajustado")).toBeInTheDocument();
    expect(within(list).getByText("Pendiente")).toBeInTheDocument();
    expect(within(list).getByText("Omitido: ya se usa")).toBeInTheDocument();
    expect(within(list).getByText(/ya tiene ventas, turnos o stock/)).toBeInTheDocument();
  });

  it("simula al abrir (dry-run), muestra omitidas y avisos, y deshace al confirmar", async () => {
    revert.mockResolvedValueOnce(result());
    revert.mockResolvedValueOnce(result({ applied: true, status: "partially_reverted" }));
    renderIt();
    fireEvent.click(screen.getByRole("button", { name: /Simular deshacer/ }));

    await waitFor(() => expect(revert).toHaveBeenCalledWith("b1", false));
    expect(await screen.findByText(/todavía no se cambió nada/)).toBeInTheDocument();
    expect(screen.getByText(/Se van a revertir 2 filas/)).toBeInTheDocument();
    expect(screen.getByText(/se registra un movimiento que compensa/)).toBeInTheDocument();
    const skipped = screen.getByRole("list", { name: "Filas omitidas o con aviso" });
    expect(within(skipped).getByText("Café · Centro")).toBeInTheDocument();
    expect(within(skipped).getByText("Omitido: ya no existe")).toBeInTheDocument();
    expect(within(skipped).getByText(/se compensa sólo la diferencia/)).toBeInTheDocument();
    // La fila revertida sin aviso no se lista.
    expect(within(skipped).queryByText("Azúcar · Centro")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Deshacer 2 filas/ }));
    await waitFor(() => expect(revert).toHaveBeenCalledWith("b1", true));
    expect(await screen.findByText(/Se revirtieron 2 filas/)).toBeInTheDocument();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Importación deshecha" }));
    expect(screen.getByRole("button", { name: "Listo" })).toBeInTheDocument();
  });

  it("sin filas para deshacer no deja confirmar", async () => {
    revert.mockResolvedValueOnce(result({ reverted: 0, skipped_missing: 0, skipped_changed: 2, warnings: 0, rows: [] }));
    renderIt();
    fireEvent.click(screen.getByRole("button", { name: /Simular deshacer/ }));
    expect(await screen.findByText(/2 se omiten porque se cambiaron después/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Deshacer 0 filas/ })).toBeDisabled();
  });

  it("muestra el error del servidor en lenguaje simple", async () => {
    revert.mockRejectedValueOnce(new Error("Sólo el dueño o un encargado pueden deshacer una importación."));
    renderIt();
    fireEvent.click(screen.getByRole("button", { name: /Simular deshacer/ }));
    expect(await screen.findByText(/Sólo el dueño o un encargado/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Deshacer 0 filas/ })).toBeDisabled();
  });
});
