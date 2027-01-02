// ADR-111: la ventana del ticket espera el CAE en ventas fiscales y, con
// "Imprimir ticket al cobrar", imprime sola sin abrir la ventana salvo error.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const toast = vi.fn();
let docs: { data: unknown[]; isSuccess: boolean; isError: boolean };
let profilePaper = "80";
let printTarget: unknown = null;
let pollingStopped = false;
const refresh = vi.fn();
// FIS-019: despachos de los lotes de la venta (lot_sales).
let lotRows: { product_id: string; variant_id: string | null; dispatch_number: string }[] = [];

const sale = {
  sale: {
    id: "11111111-1111-1111-1111-111111111111",
    number: 12,
    created_at: "2026-10-13T21:00:00Z",
    subtotal: 1000,
    discount_total: 0,
    total: 1000,
    status: "completed",
    customers: null,
    customer_id: null,
    receipt_emailed_at: null,
    receipt_email_to: null,
  },
  items: [
    { id: "i1", product_id: "pp000000-0000-0000-0000-000000000001", variant_id: null, product_name: "Alfajor", quantity: 1, unit_price: 1000, subtotal: 1000 },
  ],
  payments: [{ id: "p1", method: "cash", amount: 1000 }],
};

vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        maybeSingle: async () => ({ data: { auto_email_receipt: false } }),
        eq: () => ({ maybeSingle: async () => ({ data: null }) }),
      }),
    }),
  }),
}));
vi.mock("@/modules/sales/hooks", () => ({
  useSaleDetail: () => ({ data: sale, isLoading: false }),
  useSaleNumberFormat: () => ({ data: undefined }),
}));
vi.mock("@/modules/tickets/hooks", () => ({
  usePrintProfiles: () => ({ data: { sale: { paper: profilePaper, copies: 1, auto: false } }, isFetched: true, isLoading: false }),
  usePrintTarget: () => printTarget,
  useTenantSmtpStatus: () => ({ data: { allowed: false, configured: false } }),
  useTicketBranding: () => ({ data: null }),
}));
vi.mock("@/modules/branches/hooks", () => ({ useBranches: () => ({ data: [] }) }));
vi.mock("@/modules/tax/hooks", () => ({ useSaleTaxLines: () => ({ data: [] }) }));
vi.mock("@/modules/purchases/hooks", () => ({
  useSaleLotDispatches: () => ({ data: lotRows, isFetched: true }),
}));
vi.mock("@/modules/promotions/hooks", () => ({ useSalePromotions: () => ({ data: [] }) }));
vi.mock("@/modules/tenants/hooks", () => ({ useMyTenant: () => ({ data: { role: "cashier" } }) }));
vi.mock("@/modules/arca/hooks", () => ({
  useArcaStatus: () => ({ data: { enabled: true } }),
  useFiscalDocStatus: () => ({
    ...docs,
    docs: docs.data,
    doc: (docs.data as { origin?: string }[]).find((d) => d.origin === "sale") ?? null,
    pollingStopped,
    refresh,
    isFetching: false,
  }),
}));
vi.mock("@/modules/arca/api", () => ({ arcaApi: { emitirVenta: vi.fn(async () => ({ ok: true })) } }));
vi.mock("@/components/arca/FiscalStatus", () => ({ FiscalStatus: () => <div>detalle fiscal</div> }));
vi.mock("@/components/sales/SalePayments", () => ({ SalePayments: () => <div>cobros</div> }));
// ADR-119: todo comprobante sale del motor; acá sólo importa qué formato y
// qué modelo se dibuja (vista previa, nodo que se imprime y nodo del email).
vi.mock("@/components/invoices/InvoiceDocument", () => ({
  InvoiceDocument: ({
    format,
    style,
    doc,
  }: {
    format: string;
    style: { ticketModel: string; a4Model: string };
    doc: {
      authorization: { code: string; due: string } | null;
      qrUrl: string | null;
      lines: { detailLines?: { text: string }[] }[];
    };
  }) => (
    <div
      data-testid="ticket"
      data-format={format}
      data-invoice-model={format === "a4" ? style.a4Model : style.ticketModel}
      data-cae={doc.authorization?.code ?? ""}
      data-cae-due={doc.authorization?.due ?? ""}
      data-qr={doc.qrUrl ?? ""}
      data-details={doc.lines.flatMap((l) => (l.detailLines ?? []).map((d) => d.text)).join("|")}
    >
      TICKET
    </div>
  ),
}));

import { TicketModal } from "@/components/sales/TicketModal";
import { markOfflineTicketPrinted, offlineSaleSynced } from "@/lib/tickets/caeReprint";

const fiscalDoc = (d: Record<string, unknown>) => ({
  id: "d1",
  origin: "sale",
  status: "pendiente",
  cbte_tipo: 6,
  pto_vta: 3,
  cbte_nro: null,
  cae: null,
  cae_vto: null,
  qr_url: null,
  environment: "homologacion",
  emission_type: "CAE",
  last_error_code: null,
  last_error_msg: null,
  next_attempt_at: null,
  ...d,
});

function setup(props: Partial<React.ComponentProps<typeof TicketModal>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenChange = vi.fn();
  const ui = (p: Partial<React.ComponentProps<typeof TicketModal>>) => (
    <QueryClientProvider client={qc}>
      <TicketModal open saleId={sale.sale.id} onOpenChange={onOpenChange} {...props} {...p} />
    </QueryClientProvider>
  );
  const r = render(ui({}));
  return { onOpenChange, rerender: (p: Partial<React.ComponentProps<typeof TicketModal>> = {}) => r.rerender(ui(p)) };
}

let print: ReturnType<typeof vi.fn>;
beforeEach(() => {
  print = vi.fn();
  window.print = print as unknown as typeof window.print;
  toast.mockReset();
  docs = { data: [], isSuccess: true, isError: false };
  profilePaper = "80";
  printTarget = null;
  pollingStopped = false;
  refresh.mockReset();
  lotRows = [];
  // Storage en memoria: igual en jsdom y en Node con localStorage propio.
  const mem = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, String(v)),
      removeItem: (k: string) => void mem.delete(k),
      clear: () => mem.clear(),
      key: (i: number) => [...mem.keys()][i] ?? null,
      get length() {
        return mem.size;
      },
    },
  });
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("TicketModal · ESC/POS (HW-03)", () => {
  const escposTarget = (output: "web" | "escpos") => ({
    printer: { id: "22222222-2222-2222-2222-222222222222", name: "Térmica", kind: "thermal_80", connection: "network" },
    reason: "assigned",
    degraded: false,
    profile: { paper: "80", copies: 1, auto: false, font: "md", margin: "normal", output, density: null, cut: "partial", openDrawer: true },
  });

  it("perfil ESC/POS con impresora directa: 1 trabajo en la cola, sin diálogo del navegador", async () => {
    printTarget = escposTarget("escpos");
    const { onOpenChange } = setup({ silent: true, autoPrint: true });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(print).not.toHaveBeenCalled();
    const q = JSON.parse(window.localStorage.getItem("ninja-print-queue") ?? "[]");
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ doc: "sale_ticket", status: "pending", printerId: "22222222-2222-2222-2222-222222222222" });
  });

  it("perfil web (default): imprime por el navegador como siempre y no encola", async () => {
    printTarget = escposTarget("web");
    setup({ silent: true, autoPrint: true });
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    expect(window.localStorage.getItem("ninja-print-queue")).toBeNull();
  });
});

describe("TicketModal · auto-imprimir sin ventana (silent)", () => {
  it("venta no fiscal: imprime y cierra sin abrir la ventana", async () => {
    const { onOpenChange } = setup({ silent: true, autoPrint: true });
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("venta fiscal: espera el CAE y recién ahí imprime", async () => {
    docs = { data: [fiscalDoc({})], isSuccess: true, isError: false };
    const { onOpenChange, rerender } = setup({ silent: true, autoPrint: true });
    await new Promise((r) => setTimeout(r, 450));
    expect(print).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();

    docs = { data: [fiscalDoc({ status: "aprobado", cae: "75123456789012", cbte_nro: 45, cae_vto: "2026-10-23" })], isSuccess: true, isError: false };
    rerender();
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("ARCA rechaza: no imprime y abre la ventana con el aviso", async () => {
    docs = { data: [fiscalDoc({ status: "rechazado", last_error_code: "10015" })], isSuccess: true, isError: false };
    const { onOpenChange } = setup({ silent: true, autoPrint: true });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("ARCA rechazó la factura")).toBeInTheDocument();
    expect(print).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("ARCA no responde: abre la ventana con reintentar e imprimir provisorio", async () => {
    docs = { data: [fiscalDoc({ last_error_code: "wsaa_timeout" })], isSuccess: true, isError: false };
    setup({ silent: true, autoPrint: true });
    expect(await screen.findByText("ARCA no responde", { selector: "p" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Reintentar ahora/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Imprimir provisorio/ })).toBeInTheDocument();
    expect(print).not.toHaveBeenCalled();
  });
});

describe("TicketModal · despacho del lote (FIS-019)", () => {
  it("el renglón con lote despachado lleva Despacho N° en el comprobante", async () => {
    lotRows = [{ product_id: "pp000000-0000-0000-0000-000000000001", variant_id: null, dispatch_number: "24001IC04000123X" }];
    setup({ onNewSale: vi.fn() });
    const [node] = await screen.findAllByTestId("ticket");
    expect(node).toHaveAttribute("data-details", "Despacho N° 24001IC04000123X");
  });
  it("sin despacho no agrega nada", async () => {
    setup({ onNewSale: vi.fn() });
    const [node] = await screen.findAllByTestId("ticket");
    expect(node).toHaveAttribute("data-details", "");
  });
});

describe("TicketModal · ventana visible", () => {
  it("fiscal autorizando: no muestra el comprobante, sí el estado", async () => {
    docs = { data: [fiscalDoc({})], isSuccess: true, isError: false };
    setup({ onNewSale: vi.fn() });
    expect(await screen.findByText("Autorizando en ARCA", { selector: "p" })).toBeInTheDocument();
    expect(screen.queryByTestId("ticket")).toBeNull();
    expect(screen.getByRole("button", { name: /Imprimir ticket/ })).toBeDisabled();
  });

  it("no fiscal: muestra el comprobante y las acciones; Nueva venta cierra", async () => {
    const onNewSale = vi.fn();
    const { onOpenChange } = setup({ onNewSale });
    expect(await screen.findAllByTestId("ticket")).not.toHaveLength(0);
    expect(screen.getByText("Comprobante no fiscal")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Ver venta/ })).toHaveAttribute("href", `/ventas?venta=${sale.sale.id}`);
    screen.getAllByRole("button", { name: /Nueva venta/ })[0]!.click();
    expect(onNewSale).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("ADR-119: todo sale del motor, en ticket por defecto, y se puede cambiar a A4 ahí mismo", async () => {
    setup({});
    const tickets = await screen.findAllByTestId("ticket");
    // Vista previa y nodo que se imprime: modelo Clásico, rollo de 80 mm. El
    // del email sale en hoja A4 (default del PDF del email).
    expect(tickets.length).toBeGreaterThanOrEqual(3);
    expect(tickets.every((t) => t.getAttribute("data-invoice-model") === "clasico")).toBe(true);
    expect(tickets.filter((t) => t.getAttribute("data-format") === "80").length).toBeGreaterThanOrEqual(2);
    expect(tickets.some((t) => t.getAttribute("data-format") === "a4")).toBe(true);
    screen.getAllByRole("radio", { name: "A4" })[0]!.click();
    await waitFor(() => expect(screen.getByRole("button", { name: /Imprimir A4/ })).toBeInTheDocument());
    const after = screen.getAllByTestId("ticket");
    // La vista previa y la impresión pasan a A4; el email sigue en A4.
    expect(after.filter((t) => t.getAttribute("data-format") === "a4")).toHaveLength(3);
    expect(after.filter((t) => t.getAttribute("data-format") === "80")).toHaveLength(0);
  });

  it("ADR-119: el perfil en A4 preselecciona A4 y la impresión automática lo usa", async () => {
    profilePaper = "a4";
    setup({ silent: true, autoPrint: true });
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    expect(screen.getAllByTestId("ticket").some((t) => t.getAttribute("data-format") === "a4")).toBe(true);
  });

  it("sin auto-imprimir no imprime solo; Imprimir ticket imprime", async () => {
    setup({});
    const btn = await screen.findByRole("button", { name: /Imprimir ticket/ });
    await waitFor(() => expect(btn).toBeEnabled());
    await new Promise((r) => setTimeout(r, 400));
    expect(print).not.toHaveBeenCalled();
    btn.click();
    expect(print).toHaveBeenCalledTimes(1);
  });
});

// FIS-002 · ADR-232: el ticket se actualiza solo con el CAE y, si lo impreso
// era provisorio, se ofrece "Reimprimir con CAE" (nunca se reimprime solo).
describe("TicketModal · reimpresión con CAE (FIS-002)", () => {
  const approved = () =>
    fiscalDoc({
      status: "aprobado",
      cae: "75123456789012",
      cbte_nro: 45,
      cae_vto: "2026-10-23",
      qr_url: "https://www.afip.gob.ar/fe/qr/?p=x",
    });

  it("pendiente → aprobado: el provisorio pasa a la factura con CAE, vencimiento y QR sin recargar", async () => {
    docs = { data: [fiscalDoc({ last_error_code: "wsaa_timeout" })], isSuccess: true, isError: false };
    const { rerender } = setup({});
    fireEvent.click(await screen.findByRole("button", { name: /Imprimir provisorio/ }));
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Comprobante provisorio")).toBeInTheDocument();
    expect(screen.getAllByTestId("ticket")[0]).toHaveAttribute("data-cae", "");
    expect(screen.queryByText("Llegó el CAE")).toBeNull();

    docs = { data: [approved()], isSuccess: true, isError: false };
    rerender();
    expect(await screen.findByText("Llegó el CAE")).toBeInTheDocument();
    expect(screen.queryByText("Comprobante provisorio")).toBeNull();
    const t = screen.getAllByTestId("ticket")[0]!;
    expect(t).toHaveAttribute("data-cae", "75123456789012");
    expect(t.getAttribute("data-cae-due")).not.toBe("");
    expect(t).toHaveAttribute("data-qr", "https://www.afip.gob.ar/fe/qr/?p=x");
    expect(screen.getByText(/Factura B N° 00003-00000045/)).toBeInTheDocument();
    // No reimprime solo: sólo ofrece el botón.
    await new Promise((r) => setTimeout(r, 400));
    expect(print).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Reimprimir con CAE/ }));
    expect(print).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByText("Llegó el CAE")).toBeNull());
  });

  it("el botón aparece sólo con un CAE nuevo: sin provisorio impreso no se ofrece", async () => {
    docs = { data: [approved()], isSuccess: true, isError: false };
    setup({});
    expect(await screen.findAllByTestId("ticket")).not.toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Reimprimir con CAE/ })).toBeNull();
  });

  it("provisorio impreso pero todavía sin CAE: no se ofrece", async () => {
    docs = { data: [fiscalDoc({ last_error_code: "wsaa_timeout" })], isSuccess: true, isError: false };
    setup({});
    fireEvent.click(await screen.findByRole("button", { name: /Imprimir provisorio/ }));
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: /Reimprimir con CAE/ })).toBeNull();
  });

  it("venta offline con su ticket OFF-… impreso acá: con CAE se ofrece reimprimir", async () => {
    markOfflineTicketPrinted("client-off");
    offlineSaleSynced("client-off", sale.sale.id);
    docs = { data: [approved()], isSuccess: true, isError: false };
    setup({});
    expect(await screen.findByRole("button", { name: /Reimprimir con CAE/ })).toBeInTheDocument();
  });

  it("después de 2 min sin CAE: botón manual Actualizar estado", async () => {
    pollingStopped = true;
    docs = { data: [fiscalDoc({ last_error_code: "wsaa_timeout" })], isSuccess: true, isError: false };
    setup({});
    fireEvent.click(await screen.findByRole("button", { name: /Actualizar estado/ }));
    expect(refresh).toHaveBeenCalled();
  });
});
