import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { HINT_READ_ONLY, navItemAllowed } from "@/lib/permissions/roles";

// PRD-73: el solo lectura no ve acciones que la base le rechaza (Configuración
// en el menú, "Nueva lista" en Listas de precios, abrir caja / cobrar en el POS).

let role: string | null = "viewer";
vi.mock("@/modules/tenants/hooks", () => ({
  useMyTenant: () => ({ data: { tenantId: "t1", role, canManage: role === "owner" || role === "manager" } }),
}));
vi.mock("@/modules/permissions/hooks", () => ({ useMyCapabilities: () => ({ data: undefined }) }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/modules/saas/gating", () => ({ useFeature: () => true, useGating: () => ({ data: undefined }) }));
vi.mock("@/modules/prices/proHooks", () => ({
  useApplyDuePrices: () => undefined,
  usePriceSettings: () => ({ data: { pro: false, mode: "simple", usd: false, require_approval: false } }),
  usePriceProLists: () => ({ data: [] }),
  usePriceAssignments: () => ({ data: [] }),
  usePriceProMutations: () => ({
    saveSettings: { mutate: vi.fn() },
    updateList: { mutate: vi.fn() },
    deleteList: { mutate: vi.fn(), mutateAsync: vi.fn() },
  }),
}));
// Modales y paneles que la tarjeta monta sólo al abrirlos.
vi.mock("@/components/import/ImportWizard", () => ({ ImportWizard: () => null }));
vi.mock("@/components/prices/PriceListEditorModal", () => ({ PriceListEditorModal: () => null }));
vi.mock("@/components/prices/PriceListFormModal", () => ({ PriceListFormModal: () => null }));
vi.mock("@/components/prices/BulkUpdateWizard", () => ({ BulkUpdateWizard: () => null }));
vi.mock("@/components/prices/FxDollarPanel", () => ({ FxDollarPanel: () => null }));
vi.mock("@/components/prices/PriceProPanels", () => ({
  FxIndexPanel: () => null,
  PaymentTermsPanel: () => null,
  PriceBatchesPanel: () => null,
  UpcomingPricesPanel: () => null,
}));

import { PriceListsCard } from "@/components/prices/PriceListsCard";
import { PosTopBar } from "@/components/pos/screen/PosTopBar";
import { CartSummary, type CartSummaryProps } from "@/components/pos/screen/CartPane";

describe("menú del panel: Configuración (navItemAllowed)", () => {
  const config = { hideForReadOnly: true };
  it("oculta Configuración al solo lectura y la deja al resto", () => {
    expect(navItemAllowed(config, "viewer")).toBe(false);
    for (const r of ["owner", "manager", "cashier", null]) expect(navItemAllowed(config, r)).toBe(true);
  });
  it("managersOnly sigue pidiendo dueño o encargado", () => {
    expect(navItemAllowed({ managersOnly: true }, "manager")).toBe(true);
    expect(navItemAllowed({ managersOnly: true }, "cashier")).toBe(false);
    expect(navItemAllowed({ managersOnly: true }, "viewer")).toBe(false);
    expect(navItemAllowed({}, "viewer")).toBe(true);
  });
});

describe("PriceListsCard · Nueva lista", () => {
  it("solo lectura: deshabilitada con el motivo", () => {
    role = "viewer";
    render(<PriceListsCard />);
    const add = screen.getByRole("button", { name: "Nueva lista" });
    expect(add).toHaveAttribute("aria-disabled", "true");
    expect(add).toHaveAttribute("title", HINT_READ_ONLY);
  });
  it("encargado: habilitada", () => {
    role = "manager";
    render(<PriceListsCard />);
    const add = screen.getByRole("button", { name: "Nueva lista" });
    expect(add).not.toHaveAttribute("aria-disabled");
    expect(add).toBeEnabled();
  });
});

const topBarProps = {
  hasShift: false,
  registerName: "Caja 1",
  onOpenShift: vi.fn(),
  onCloseShift: vi.fn(),
  onCustomerDisplay: vi.fn(),
  preset: "clasico" as never,
  usingOwn: false,
  diningEnabled: false,
  onPickPreset: vi.fn(),
  onResetPreset: vi.fn(),
};

describe("PosTopBar · estado de la caja", () => {
  it("solo lectura: sin Abrir ni Cerrar caja", () => {
    render(<PosTopBar {...topBarProps} readOnly />);
    expect(screen.queryByTitle(/^(Abrir caja|Cerrar caja \(arqueo\))$/)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Solo lectura");
  });
  it("cajero: ofrece abrir la caja", () => {
    render(<PosTopBar {...topBarProps} />);
    expect(screen.getByTitle("Abrir caja")).toBeInTheDocument();
  });
});

const summaryProps: CartSummaryProps = {
  customer: null,
  requireCustomer: false,
  storeCredit: 0,
  onCustomer: vi.fn(),
  onVoucher: vi.fn(),
  packsEnabled: false,
  onSellPack: vi.fn(),
  subtotal: 0,
  discountTotal: 0,
  discountLocked: false,
  onDiscount: vi.fn(),
  onDiscountLocked: vi.fn(),
  promos: [],
  coupon: null,
  couponInput: "",
  onCouponInput: vi.fn(),
  onApplyCoupon: vi.fn(),
  onRemoveCoupon: vi.fn(),
  deliveryFee: 0,
  total: 0,
  itemCount: 0,
  pinned: [],
  hasShift: false,
  canCheckout: false,
  onCheckout: vi.fn(),
  onOpenShift: vi.fn(),
  autoPrint: false,
  onAutoPrint: vi.fn(),
};

describe("CartSummary · cobro", () => {
  it("solo lectura: aviso en lugar de Abrí la caja", () => {
    render(<CartSummary {...summaryProps} readOnly />);
    expect(screen.queryByRole("button", { name: /Abrí la caja para vender/ })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(HINT_READ_ONLY);
  });
  it("solo lectura con turno abierto: tampoco cobra", () => {
    render(<CartSummary {...summaryProps} hasShift canCheckout readOnly />);
    expect(screen.queryByRole("button", { name: /Cobrar/ })).toBeNull();
  });
  it("cajero sin turno: ofrece abrir la caja", () => {
    render(<CartSummary {...summaryProps} />);
    expect(screen.getByRole("button", { name: /Abrí la caja para vender/ })).toBeInTheDocument();
  });
});
