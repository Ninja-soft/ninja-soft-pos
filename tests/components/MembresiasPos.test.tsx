// PRD-30 (ADR-340): membresías en el POS y en la ficha del cliente.
// Chip "Membresía activa hasta DD/MM" + "Usar sesión" + "Renovar", venta del
// pack con período en "Vender paquete", editor de paquetes (tipo Membresía) y
// estado bloqueado / upsell sin la feature membresias.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { CustomerMembership, CustomerPackCredit, ServicePack } from "@/modules/packs/api";

const features: Record<string, boolean | undefined> = {};
vi.mock("@/modules/saas/gating", () => ({ useFeature: (k: string) => features[k] }));
const upgrade = vi.fn();
vi.mock("@/components/saas/UpgradeModal", () => ({
  UpgradeModal: ({ open, featureKey }: { open: boolean; featureKey: string }) => {
    if (open) upgrade(featureKey);
    return open ? <div role="alertdialog">Upgrade {featureKey}</div> : null;
  },
}));
const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const packsData: { value: ServicePack[] } = { value: [] };
const create = vi.fn();
const update = vi.fn();
const setStatus = vi.fn();
const memberships: { value: CustomerMembership[] } = { value: [] };
vi.mock("@/modules/packs/hooks", () => ({
  useServicePacks: () => ({ data: packsData.value, isLoading: false }),
  useServicePackMutations: () => ({
    create: { mutateAsync: create, isPending: false },
    update: { mutateAsync: update, isPending: false },
    remove: { mutateAsync: vi.fn(), isPending: false },
  }),
  useCustomerMemberships: () => ({ data: memberships.value }),
  useMembershipSetStatus: () => ({ mutateAsync: setStatus, isPending: false }),
  useMembershipsDue: (days: number) => {
    dueDays.push(days);
    return { data: due.value, isLoading: false };
  },
}));
const due: { value: unknown[] } = { value: [] };
const dueDays: number[] = [];
vi.mock("@/modules/products/hooks", () => ({ useProducts: () => ({ data: [] }) }));
vi.mock("@/lib/permissions/useRole", () => ({ useRolePermissions: () => ({ denied: () => null }) }));

import { MembershipChip } from "@/components/pos/MembershipChip";
import { SellPackModal } from "@/components/pos/SellPackModal";
import { ServicePacksManager } from "@/components/packs/ServicePacksManager";
import { CustomerMembershipsSection } from "@/components/customers/CustomerMembershipsSection";
import { MembershipsDueModal } from "@/components/customers/MembershipsDueModal";

const TZ = "America/Argentina/Buenos_Aires";

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

function pack(over: Partial<ServicePack> = {}): ServicePack {
  return {
    id: "p1",
    name: "Pase mensual",
    product_id: null,
    sessions: 8,
    price: 25000,
    validity_days: null,
    is_active: true,
    sort: 0,
    notes: null,
    period: "month",
    sessions_per_period: 8,
    renewable: true,
    ...over,
  };
}

function membership(over: Partial<CustomerMembership> = {}): CustomerMembership {
  return {
    id: "m1",
    customer_id: "cu1",
    pack_id: "p1",
    pack_name: "Pase mensual",
    period: "month",
    status: "active",
    timezone: TZ,
    anchor_date: "2027-01-15",
    periods_count: 1,
    pause_days: 0,
    started_at: "2027-01-15T12:00:00Z",
    current_period_end: "2027-02-15T03:00:00Z",
    paused_at: null,
    expired_at: null,
    cancelled_at: null,
    status_reason: null,
    ...over,
  };
}

function credit(over: Partial<CustomerPackCredit> = {}): CustomerPackCredit {
  return {
    id: "c1",
    pack_id: "p1",
    pack_name: "Pase mensual",
    product_id: null,
    sessions_total: 8,
    sessions_used: 3,
    sessions_left: 5,
    expires_at: "2027-02-15T03:00:00Z",
    expired: false,
    sale_id: "s1",
    created_at: "2027-01-15T12:00:00Z",
    membership_id: "m1",
    membership_status: "active",
    unlimited: false,
    valid_from: "2027-01-15T12:00:00Z",
    not_started: false,
    ...over,
  };
}

beforeEach(() => {
  for (const k of Object.keys(features)) delete features[k];
  features.membresias = true;
  features.packs = true;
  packsData.value = [pack()];
  memberships.value = [];
  upgrade.mockReset();
  toast.mockReset();
  create.mockReset();
  update.mockReset();
  setStatus.mockReset();
});

function chip(over: Partial<Parameters<typeof MembershipChip>[0]> = {}) {
  const props = {
    memberships: [membership()],
    credits: [credit()],
    packs: [pack()],
    remaining: new Map<string, number>(),
    locked: false,
    onRenew: vi.fn(),
    onLocked: vi.fn(),
    onUseSession: vi.fn(),
    ...over,
  };
  render(<MembershipChip {...props} />);
  return props;
}

describe("MembershipChip (POS)", () => {
  it("muestra 'Membresía activa hasta DD/MM' con el último día pagado y el saldo del período", () => {
    chip({ remaining: new Map([["c1", 4]]) });
    expect(screen.getByText("Membresía activa hasta 14/02")).toBeTruthy();
    expect(screen.getByText(/Pase mensual · 4 restantes/)).toBeTruthy();
  });

  it("la ilimitada dice 'ilimitadas' aunque sessions_left valga 1", () => {
    chip({ credits: [credit({ unlimited: true, sessions_left: 1, sessions_total: 4, sessions_used: 3 })], remaining: new Map([["c1", 0]]) });
    expect(screen.getByText(/ilimitadas/)).toBeTruthy();
    expect(screen.queryByText(/1 restante/)).toBeNull();
    // Se puede seguir usando aunque el carrito ya cubra líneas.
    expect(screen.getByRole("button", { name: /Usar sesión/ })).toBeTruthy();
  });

  it("'Usar sesión' usa el crédito del período; sin saldo no se ofrece", () => {
    const p = chip();
    fireEvent.click(screen.getByRole("button", { name: /Usar sesión/ }));
    expect(p.onUseSession).toHaveBeenCalledWith("c1");
  });

  it("sin saldo en el carrito no ofrece 'Usar sesión'", () => {
    chip({ remaining: new Map([["c1", 0]]) });
    expect(screen.queryByRole("button", { name: /Usar sesión/ })).toBeNull();
  });

  it("'Renovar' agrega el pack con su precio (un toque)", () => {
    const p = chip();
    fireEvent.click(screen.getByRole("button", { name: /Renovar/ }));
    expect(p.onRenew).toHaveBeenCalledWith({ packId: "p1", name: "Pase mensual", price: 25000 });
  });

  it("no renovable o pausada: 'Renovar' deshabilitado con el motivo", () => {
    chip({ packs: [pack({ renewable: false })] });
    const btn = screen.getByRole("button", { name: /Renovar/ }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toMatch(/no se renueva/);
  });

  it("pausada: chip 'Membresía pausada' y sin 'Usar sesión'", () => {
    chip({ memberships: [membership({ status: "paused", paused_at: "2027-01-20T12:00:00Z" })] });
    expect(screen.getByText("Membresía pausada")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Usar sesión/ })).toBeNull();
  });

  it("sin la feature: 'Renovar' con candado abre el upsell; lo pagado se sigue usando", () => {
    const p = chip({ locked: true });
    fireEvent.click(screen.getByRole("button", { name: /Renovar/ }));
    expect(p.onLocked).toHaveBeenCalled();
    expect(p.onRenew).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Usar sesión/ })).toBeTruthy();
  });
});

describe("SellPackModal (Vender paquete)", () => {
  it("la membresía muestra su período y, si ya la tiene, 'renueva'", () => {
    const onPick = vi.fn();
    wrap(<SellPackModal open onOpenChange={vi.fn()} onPick={onPick} openMembershipPackIds={new Set(["p1"])} />);
    expect(screen.getByText("Membresía mensual · 8 sesiones por mes")).toBeTruthy();
    expect(screen.getByText("renueva")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Pase mensual/ }));
    expect(onPick).toHaveBeenCalledWith({ packId: "p1", name: "Pase mensual", price: 25000 });
  });

  it("sin la feature la membresía abre el upsell y no se agrega; el pack clásico sí", () => {
    features.membresias = false;
    packsData.value = [pack(), pack({ id: "p2", name: "4 cortes", period: null, sessions_per_period: null, sessions: 4 })];
    const onPick = vi.fn();
    wrap(<SellPackModal open onOpenChange={vi.fn()} onPick={onPick} />);
    fireEvent.click(screen.getByRole("button", { name: /Pase mensual/ }));
    expect(onPick).not.toHaveBeenCalled();
    expect(upgrade).toHaveBeenCalledWith("membresias");
    fireEvent.click(screen.getByRole("button", { name: /4 cortes/ }));
    expect(onPick).toHaveBeenCalledWith({ packId: "p2", name: "4 cortes", price: 25000 });
  });
});

describe("ServicePacksManager (editor)", () => {
  it("crea una membresía mensual ilimitada sin vigencia en días", async () => {
    packsData.value = [];
    create.mockResolvedValue(pack());
    wrap(<ServicePacksManager />);
    fireEvent.click(screen.getByRole("button", { name: /Nuevo paquete/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Membresía/ }));
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Pase libre" } });
    fireEvent.change(screen.getByLabelText("Precio por período"), { target: { value: "30000" } });
    expect(screen.queryByLabelText(/Validez en días/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Crear" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      name: "Pase libre",
      price: 30000,
      period: "month",
      sessions_per_period: null,
      sessions: 1,
      validity_days: null,
      renewable: true,
    });
  });

  it("sin la feature, el tipo Membresía tiene candado y abre el upsell", () => {
    features.membresias = false;
    packsData.value = [];
    wrap(<ServicePacksManager />);
    fireEvent.click(screen.getByRole("button", { name: /Nuevo paquete/ }));
    const radio = screen.getByRole("radio", { name: /Membresía/ });
    fireEvent.click(radio);
    expect(upgrade).toHaveBeenCalledWith("membresias");
    expect(radio.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByLabelText(/Validez en días/)).toBeTruthy();
  });
});

describe("CustomerMembershipsSection (ficha del cliente)", () => {
  it("muestra pagada hasta y pausa por membership_set_status", async () => {
    memberships.value = [membership()];
    setStatus.mockResolvedValue({ changed: true, membership: membership({ status: "paused" }) });
    wrap(<CustomerMembershipsSection customerId="cu1" />);
    expect(screen.getByText(/pagada hasta 14\/02/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Pausar/ }));
    await waitFor(() => expect(setStatus).toHaveBeenCalledWith({ id: "m1", action: "pause" }));
  });

  it("sin la feature, pausar abre el upsell y no llama al servidor", () => {
    features.membresias = false;
    memberships.value = [membership()];
    wrap(<CustomerMembershipsSection customerId="cu1" />);
    fireEvent.click(screen.getByRole("button", { name: /Pausar/ }));
    expect(upgrade).toHaveBeenCalledWith("membresias");
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("sin membresías no se muestra", () => {
    const { container } = wrap(<CustomerMembershipsSection customerId="cu1" />);
    expect(container.textContent).toBe("");
  });
});

describe("MembershipsDueModal (Clientes → Membresías)", () => {
  it("lista las que vencen con el último día y el aviso por WhatsApp; cambia la ventana", () => {
    due.value = [
      {
        id: "m1",
        customer_id: "cu1",
        pack_id: "p1",
        pack_name: "Pase mensual",
        period: "month",
        status: "active",
        timezone: TZ,
        current_period_end: "2027-02-15T03:00:00Z",
        periods_count: 1,
        customer: { id: "cu1", name: "Ana", phone: "+54 341 555-0000" },
      },
    ];
    wrap(<MembershipsDueModal open onOpenChange={vi.fn()} />);
    expect(screen.getByText("Ana")).toBeTruthy();
    expect(screen.getByText(/Pase mensual · mensual · hasta 14\/02/)).toBeTruthy();
    const wa = screen.getByRole("link", { name: /Avisar a Ana/ }) as HTMLAnchorElement;
    expect(wa.href).toContain("https://wa.me/543415550000");
    fireEvent.click(screen.getByRole("radio", { name: "30 días" }));
    expect(dueDays).toContain(30);
  });
});
