// FIS-050 (ADR-251): pantallas de comprobantes de plataforma. Interno: estado,
// reintentar con motivo, PDF con URL firmada y checklist con semáforo. Cliente:
// lista de facturas con descarga. Sin CUIT (hoy): "Facturación pendiente".
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  IssuerChecklistView,
  MyPlatformDocumentsView,
  StaffPlatformDocument,
  StaffPlatformDocumentsView,
} from "@/modules/billing/platformDocuments";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const retryMutate = vi.fn(async () => ({ id: "d2", status: "pending" }));
const pdfUrl = vi.fn(async () => "https://example.test/signed");
const state: { staff?: StaffPlatformDocumentsView; checklist?: IssuerChecklistView; mine?: MyPlatformDocumentsView } = {};
vi.mock("@/modules/billing/platformDocuments", () => ({
  useInternalPlatformDocuments: () => ({ data: state.staff, isLoading: false, error: null }),
  useIssuerChecklist: () => ({ data: state.checklist, isLoading: false, error: null }),
  useRetryPlatformDocument: () => ({ mutateAsync: retryMutate, isPending: false }),
  useMyPlatformDocuments: () => ({ data: state.mine, isLoading: false, error: null }),
  platformDocumentPdfUrl: (...a: unknown[]) => pdfUrl(...(a as [])),
}));
vi.mock("@/modules/billing/ledger", () => ({ useBillingAccess: () => ({ data: { can_operate: true } }) }));

import { PlatformDocumentsPanel } from "@/components/internal/billing/PlatformDocumentsPanel";
import { IssuerChecklistCard } from "@/components/internal/billing/IssuerChecklistCard";
import { PlatformInvoicesCard } from "@/components/dashboard-team/PlatformInvoicesCard";

const NO_CUIT = { active_environment: null, has_cuit: false, ready: false } as const;

function doc(over: Partial<StaffPlatformDocument>): StaffPlatformDocument {
  return {
    id: "d1",
    tenant_id: "t1",
    tenant_name: "Kiosco Uno",
    kind: "invoice",
    letter: "B",
    cbte_tipo: 6,
    pto_vta: 4,
    cbte_nro: 15,
    environment: "produccion",
    issue_date: "2027-01-05",
    service_from: "2027-01-01",
    service_to: "2027-01-31",
    total_cents: 500000,
    status: "approved",
    attempts: 1,
    last_error_code: null,
    last_error: null,
    dead_letter_at: null,
    cae: "75123456789012",
    cae_vto: "2027-01-15",
    approved_at: "2027-01-05T12:00:00Z",
    pdf_path: "t1/d1.pdf",
    email_status: "sent",
    assoc_document_id: null,
    reason: null,
    created_at: "2027-01-05T11:00:00Z",
    ...over,
  };
}

beforeEach(() => {
  toast.mockClear();
  retryMutate.mockClear();
  pdfUrl.mockClear();
  vi.spyOn(window, "open").mockImplementation(() => null);
  state.staff = { issuing: NO_CUIT, counts: {}, documents: [], non_fiscal: [] };
  state.mine = { issuing: false, documents: [] };
  state.checklist = undefined;
});

describe("PlatformDocumentsPanel (interno)", () => {
  it("sin CUIT: Facturación pendiente y estados vacíos que tienen sentido", () => {
    render(<PlatformDocumentsPanel tenantId="t1" canOperate />);
    expect(screen.getByText("Facturación pendiente: NinjaSoft todavía no emite facturas")).toBeInTheDocument();
    expect(screen.getByText("Todavía no hay comprobantes fiscales")).toBeInTheDocument();
    expect(screen.getByText(/Sin CUIT de NinjaSoft no se emite ninguno/)).toBeInTheDocument();
    expect(screen.getByText("Sin comprobantes no fiscales")).toBeInTheDocument();
  });

  it("muestra estado, error y negocio; reintenta con motivo sólo lo reintentable", async () => {
    state.staff = {
      issuing: { active_environment: "produccion", has_cuit: true, ready: true },
      counts: { approved: 1, requires_action: 1 },
      documents: [
        doc({}),
        doc({
          id: "d2",
          status: "requires_action",
          cbte_nro: null,
          cae: null,
          pdf_path: null,
          attempts: 10,
          dead_letter_at: "2027-01-06T00:00:00Z",
          last_error_code: "retries_exhausted",
          last_error: "Reintentos agotados: sin respuesta de ARCA",
        }),
      ],
      non_fiscal: [],
    };
    render(<PlatformDocumentsPanel tenantId={null} canOperate />);
    expect(screen.queryByText(/Facturación pendiente/)).toBeNull();
    expect(screen.getByText("Factura B 0004-00000015")).toBeInTheDocument();
    expect(screen.getByText("Factura B (sin número)")).toBeInTheDocument();
    expect(screen.getByText("Requiere acción")).toBeInTheDocument();
    expect(screen.getByText("Reintentos agotados")).toBeInTheDocument();
    expect(screen.getByText(/retries_exhausted: Reintentos agotados/)).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Kiosco Uno" })[0]).toHaveAttribute("href", "/internal/tenants/t1?tab=comprobantes");
    expect(screen.getByText("Para revisar (1)")).toBeInTheDocument();

    // Un solo botón Reintentar (el aprobado no se reintenta).
    const retryButtons = screen.getAllByRole("button", { name: /Reintentar/ });
    expect(retryButtons).toHaveLength(1);
    fireEvent.click(retryButtons[0]!);
    fireEvent.change(screen.getByLabelText(/Motivo/), { target: { value: "Se cargó el certificado nuevo" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Reintentar" }).at(-1)!);
    await waitFor(() => expect(retryMutate).toHaveBeenCalledWith({ id: "d2", reason: "Se cargó el certificado nuevo" }));
  });

  it("sin permiso de operar no hay Reintentar; el PDF baja con URL firmada", async () => {
    state.staff = {
      issuing: { active_environment: "produccion", has_cuit: true, ready: true },
      counts: { rejected: 1 },
      documents: [doc({ status: "rejected", pdf_path: "t1/d1.pdf" })],
      non_fiscal: [],
    };
    render(<PlatformDocumentsPanel tenantId="t1" canOperate={false} />);
    expect(screen.queryByRole("button", { name: /Reintentar/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /PDF/ }));
    await waitFor(() => expect(pdfUrl).toHaveBeenCalledWith("t1/d1.pdf"));
    expect(window.open).toHaveBeenCalledWith("https://example.test/signed", "_blank", "noopener,noreferrer");
  });

  it("lista los comprobantes no fiscales de FIS-053", () => {
    state.staff = {
      issuing: NO_CUIT,
      counts: {},
      documents: [],
      non_fiscal: [
        { id: "a1", tenant_id: "t1", tenant_name: "Kiosco Uno", source: "payment", status: "sent", amount_cents: 250000, scheduled_at: "2027-01-01T10:00:00Z", sent_at: "2027-01-01T10:05:00Z", emails: 1, last_error: null },
      ],
    };
    render(<PlatformDocumentsPanel tenantId="t1" canOperate />);
    expect(screen.getByText("Pago")).toBeInTheDocument();
    expect(screen.getByText("Enviado")).toBeInTheDocument();
    expect(screen.getByText("$ 2.500,00")).toBeInTheDocument();
  });
});

describe("IssuerChecklistCard (semáforo)", () => {
  it("rojo con lo que falta, amarillo con avisos y el ambiente activo", () => {
    state.checklist = {
      issuing: { active_environment: "homologacion", has_cuit: true, ready: true },
      environments: [
        {
          environment: "homologacion",
          ok: true,
          items: [
            { key: "issuer_cuit", label: "CUIT de NinjaSoft cargado", ok: true },
            { key: "certificate", label: "Certificado vigente", ok: true, warning: true, expires_at: "2027-02-01T00:00:00Z" },
          ],
        },
        {
          environment: "produccion",
          ok: false,
          items: [{ key: "issuer_cuit", label: "CUIT de NinjaSoft cargado", ok: false }],
        },
      ],
    };
    render(<IssuerChecklistCard />);
    expect(screen.getByTestId("checklist-homologacion")).toHaveTextContent("Listo, con avisos");
    expect(screen.getByTestId("checklist-homologacion")).toHaveTextContent("Ambiente activo");
    expect(screen.getByTestId("checklist-homologacion")).toHaveTextContent("vence el 01/02/2027");
    expect(screen.getByTestId("checklist-produccion")).toHaveTextContent("Incompleto");
    expect(screen.getByTestId("checklist-produccion")).toHaveTextContent("(falta)");
  });
});

describe("PlatformInvoicesCard (cliente)", () => {
  it("sin facturación: aviso y estado vacío", () => {
    render(<PlatformInvoicesCard />);
    expect(screen.getByText("Facturación pendiente: NinjaSoft todavía no emite facturas")).toBeInTheDocument();
    expect(screen.getByText("Todavía no tenés facturas")).toBeInTheDocument();
  });

  it("lista las facturas y descarga el PDF con nombre de archivo", async () => {
    state.mine = {
      issuing: true,
      documents: [
        { id: "d1", kind: "invoice", letter: "B", pto_vta: 4, cbte_nro: 15, issue_date: "2027-01-05", service_from: null, service_to: null, total_cents: 500000, cae: "75123456789012", cae_vto: null, pdf_path: "t1/d1.pdf" },
        { id: "d3", kind: "credit_note", letter: "B", pto_vta: 4, cbte_nro: 2, issue_date: "2027-01-07", service_from: null, service_to: null, total_cents: 100000, cae: "7512", cae_vto: null, pdf_path: null },
      ],
    };
    render(<PlatformInvoicesCard />);
    expect(screen.queryByText(/Facturación pendiente/)).toBeNull();
    expect(screen.getByText("Factura B 0004-00000015")).toBeInTheDocument();
    expect(screen.getByText("PDF en preparación")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Descargar/ }));
    await waitFor(() => expect(pdfUrl).toHaveBeenCalledWith("t1/d1.pdf", "Factura-B-0004-00000015.pdf"));
  });
});
