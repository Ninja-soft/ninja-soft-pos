// PRD-16 (ADR-313): el asistente de importación con la definición de
// traslados. Revisión (dry-run): cuenta los traslados y las líneas que arma el
// servidor y marca el SKU inexistente en su fila; confirmación: aplica y dice
// cuántos traslados se crearon y que se pueden deshacer.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ParsedRow } from "@/lib/utils/xlsxImport";
import type { ServerImportResult } from "@/lib/import/types";
import type { StockTransferImportRow } from "@/modules/imports/stockTransfers";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const rowsOf = (data: StockTransferImportRow[]): ParsedRow<StockTransferImportRow>[] =>
  data.map((d, i) => ({ rowNumber: i + 2, data: d, errors: [] }));

const line = (over: Partial<StockTransferImportRow> = {}): StockTransferImportRow => ({
  origin: "Centro", dest: "Norte", sku: "YERBA", barcode: null, product: "Yerba", qty: 2, reference: "PED-1", notes: null, ...over,
});

const FILE_ROWS = rowsOf([
  line(),
  line({ sku: "AZUCAR", product: "Azúcar" }),
  line({ reference: "PED-2" }),
  line({ origin: "Norte", dest: "Centro" }),
  line({ sku: "NOEXISTE", product: "Fantasma", reference: "PED-2" }),
]);

vi.mock("@/lib/import/engine", async (orig) => {
  const real = (await orig()) as typeof import("@/lib/import/engine");
  return { ...real, parseImportFile: async () => ({ rows: FILE_ROWS, fatalError: null, ignoredHeaders: [] }) };
});

const run = vi.fn();
vi.mock("@/lib/import/server", () => ({ runServerImport: (...a: unknown[]) => run(...a) }));

import { ImportWizard } from "@/components/import/ImportWizard";
import { stockTransferImportDefinition } from "@/modules/imports/stockTransfers";

const server = (applied: boolean): ServerImportResult => ({
  applied,
  created: 4,
  updated: 0,
  skipped: 0,
  errors: 1,
  transfers: 3,
  moves: 0,
  lines: 4,
  batchIds: applied ? ["b1"] : [],
  rows: [
    { row: 2, action: "create", message: null },
    { row: 3, action: "create", message: null },
    { row: 4, action: "create", message: "origin_stock_short" },
    { row: 5, action: "create", message: null },
    { row: 6, action: "error", message: "import_product_not_found" },
  ],
});

function renderIt() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ImportWizard
        definition={stockTransferImportDefinition as never}
        open
        onOpenChange={() => {}}
        context={{ stores: ["Centro", "Norte"] }}
      />
    </QueryClientProvider>,
  );
}

async function upload() {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = { name: "traslados.xlsx", arrayBuffer: async () => new ArrayBuffer(8) } as unknown as File;
  fireEvent.change(input, { target: { files: [file] } });
  await screen.findByTestId("import-server-summary");
}

describe("PRD-16 · asistente de importación de traslados", () => {
  beforeEach(() => {
    run.mockReset();
    toast.mockReset();
  });

  it("paso 1: explica que quedan enviados y que la recepción es manual", () => {
    renderIt();
    expect(screen.getAllByText(/Importar líneas de traslado desde Excel/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Quedan enviados; la recepción la confirma quien recibe/)).toBeTruthy();
  });

  it("dry-run: predice 3 traslados y 4 líneas y marca el SKU inexistente en su fila", async () => {
    run.mockResolvedValueOnce(server(false));
    renderIt();
    await upload();
    expect(run).toHaveBeenCalledWith(
      stockTransferImportDefinition,
      FILE_ROWS,
      expect.objectContaining({ apply: false, fileName: "traslados.xlsx" }),
    );
    expect(screen.getByTestId("import-server-summary").textContent).toBe(
      "Se arman 3 traslados entre sucursales, con 4 líneas.",
    );
    expect(screen.getByText(/ningún producto con ese SKU/)).toBeTruthy();
    expect(screen.getByText(/no alcanza el stock del origen/i)).toBeTruthy();
    expect(screen.getAllByText(/Se traslada/).length).toBeGreaterThan(0);
  });

  it("confirmar aplica y avisa cuántos traslados se crearon y que se pueden deshacer", async () => {
    run.mockResolvedValueOnce(server(false)).mockResolvedValueOnce(server(true));
    renderIt();
    await upload();
    fireEvent.click(screen.getByRole("button", { name: "Continuar" }));
    expect(screen.getByText(/Se van a crear 3 traslados entre sucursales, con 4 líneas\. Quedan enviados/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Importar 4 filas/ }));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(run.mock.calls[1]![2]).toMatchObject({ apply: true, fileName: "traslados.xlsx" });
    expect(await screen.findByText(/Se crearon 3 traslados entre sucursales, con 4 líneas\./)).toBeTruthy();
    expect(screen.getByText(/Historial de importaciones/)).toBeTruthy();
  });
});
