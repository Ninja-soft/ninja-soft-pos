// FIS-002 · ADR-232: en Ventas offline, la venta registrada cuyo comprobante
// ya tiene CAE ofrece "Reimprimir con CAE" (su ticket fue el OFF-… provisorio).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const rows = [
  {
    id: "o1",
    client_sale_id: "aaaaaaaa-1111-4111-8111-111111111111",
    status: "synced",
    sale_id: "s-con-cae",
    sale_number: 101,
    sale_total: 1000,
    meta: null,
    sold_at: "2026-12-20T15:00:00Z",
    attempts: 1,
    reasons: [],
    conflicts: [],
    resolution_note: null,
  },
  {
    id: "o2",
    client_sale_id: "bbbbbbbb-2222-4222-8222-222222222222",
    status: "synced",
    sale_id: "s-sin-cae",
    sale_number: 102,
    sale_total: 500,
    meta: null,
    sold_at: "2026-12-20T15:05:00Z",
    attempts: 1,
    reasons: [],
    conflicts: [],
    resolution_note: null,
  },
];
let caeRows: { sale_id: string; status: string; cae: string | null; cbte_nro: number | null }[] = [];

vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/modules/products/hooks", () => ({ useProductsByIds: () => ({ data: [] }) }));
vi.mock("@/modules/pos/hooks", () => ({ useOpenShift: () => ({ data: null }) }));
vi.mock("@/modules/pos/offline/api", () => ({
  offlineApi: { list: vi.fn(async () => rows), resolve: vi.fn() },
  offlineRowNeedsAttention: () => false,
}));
vi.mock("@/modules/arca/api", () => ({
  arcaApi: { salesCaeStatus: vi.fn(async () => caeRows) },
}));
const ticketModal = vi.fn();
vi.mock("@/components/sales/TicketModal", () => ({
  TicketModal: (p: { saleId: string; startWith?: string }) => {
    ticketModal(p);
    return <div data-testid="ticket-modal">{p.saleId}</div>;
  },
}));

import { OfflineSalesPanel } from "@/components/sales/OfflineSalesPanel";
import { arcaApi } from "@/modules/arca/api";
import { markOfflineTicketPrinted, offlineSaleSynced } from "@/lib/tickets/caeReprint";

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <OfflineSalesPanel storeId={null} canResolve />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  ticketModal.mockReset();
  const mem = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, String(v)),
      removeItem: (k: string) => void mem.delete(k),
      clear: () => mem.clear(),
    },
  });
});

describe("Ventas offline · Reimprimir con CAE", () => {
  it("sólo la venta con CAE ofrece reimprimir y abre el ticket para imprimir", async () => {
    for (const r of rows) {
      markOfflineTicketPrinted(r.client_sale_id);
      offlineSaleSynced(r.client_sale_id, r.sale_id);
    }
    caeRows = [
      { sale_id: "s-con-cae", status: "aprobado", cae: "75123456789012", cbte_nro: 45 },
      { sale_id: "s-sin-cae", status: "pendiente", cae: null, cbte_nro: null },
    ];
    setup();
    const btns = await screen.findAllByRole("button", { name: /Reimprimir con CAE/ });
    expect(btns).toHaveLength(1);
    fireEvent.click(btns[0]!);
    await waitFor(() => expect(screen.getByTestId("ticket-modal")).toHaveTextContent("s-con-cae"));
    expect(ticketModal).toHaveBeenLastCalledWith(expect.objectContaining({ saleId: "s-con-cae", startWith: "print" }));
  });

  it("sin CAE todavía no hay botón", async () => {
    markOfflineTicketPrinted(rows[0]!.client_sale_id);
    offlineSaleSynced(rows[0]!.client_sale_id, rows[0]!.sale_id);
    caeRows = [];
    const spy = vi.mocked(arcaApi.salesCaeStatus);
    spy.mockClear();
    setup();
    expect(await screen.findByText("OFF-AAAAAAAA")).toBeInTheDocument();
    await waitFor(() => expect(spy).toHaveBeenCalled());
    await waitFor(() => expect(spy.mock.results[0]?.type).toBe("return"));
    await spy.mock.results[0]!.value;
    expect(screen.queryByRole("button", { name: /Reimprimir con CAE/ })).toBeNull();
  });

  it("OFF-… nunca impreso: no se sugiere aunque tenga CAE", async () => {
    caeRows = [{ sale_id: "s-con-cae", status: "aprobado", cae: "75123456789012", cbte_nro: 45 }];
    setup();
    expect(await screen.findByText("OFF-AAAAAAAA")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Reimprimir con CAE/ })).toBeNull();
  });
});
