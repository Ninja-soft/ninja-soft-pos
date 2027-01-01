// PRD-15 (ADR-312): Configuración → Motivos de devolución con selector de
// depósito. Sólo con la feature `depositos`; sin ella no se consulta ni se
// manda la columna (el servidor la gatea igual).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReturnReason, ReturnReasonInput } from "@/modules/sales/api";

const feature = vi.hoisted(() => ({ value: undefined as boolean | undefined }));
const calls = vi.hoisted(() => ({
  whEnabled: [] as boolean[],
  create: [] as ReturnReasonInput[],
  update: [] as { id: string; input: Partial<ReturnReasonInput> }[],
}));
const reasons = vi.hoisted(() => ({ list: [] as ReturnReason[] }));

vi.mock("@/modules/saas/gating", () => ({ useFeature: () => feature.value }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/modules/stock/warehouses", () => ({
  useAllWarehouses: (enabled: boolean) => {
    calls.whEnabled.push(enabled);
    return {
      data: enabled
        ? [
            { id: "w-res", store_id: "s1", name: "Reserva", code: null, kind: "reserva", sort: 1, store_name: "Centro" },
            { id: "w-dev", store_id: "s1", name: "Devoluciones", code: "DEV", kind: "devolucion", sort: 2, store_name: "Centro" },
          ]
        : undefined,
    };
  },
}));
vi.mock("@/modules/sales/hooks", () => ({
  useReturnReasons: () => ({ data: reasons.list }),
  useReturnReasonMutations: () => ({
    create: { isPending: false, mutate: (input: ReturnReasonInput) => calls.create.push(input) },
    update: {
      isPending: false,
      mutate: (v: { id: string; input: Partial<ReturnReasonInput> }) => calls.update.push(v),
    },
    setActive: { mutate: vi.fn() },
    remove: { mutate: vi.fn() },
  }),
}));

import { ReturnReasonsModal } from "@/components/sales/ReturnReasonsModal";
import { ReasonWarehouseSelect } from "@/components/sales/ReasonWarehouseSelect";

const reason = (over: Partial<ReturnReason> = {}): ReturnReason => ({
  id: "r1",
  tenant_id: "t",
  label: "Producto fallado",
  code: "fallado",
  stock_destination: "loss",
  sort: 10,
  is_active: true,
  warehouse_id: null,
  deleted_at: null,
  created_at: "2027-01-01T00:00:00Z",
  ...over,
});

describe("ReasonWarehouseSelect", () => {
  it("vacío = sin depósito y devuelve el id elegido", () => {
    const onChange = vi.fn();
    render(
      <ReasonWarehouseSelect value={null} onChange={onChange} options={[{ value: "w1", label: "Devoluciones" }]} />,
    );
    const sel = screen.getByRole("combobox", { name: "Depósito donde entra" }) as HTMLSelectElement;
    expect(sel.value).toBe("");
    expect(within(sel).getByRole("option", { name: "Sin depósito (según el destino)" })).toBeTruthy();
    fireEvent.change(sel, { target: { value: "w1" } });
    expect(onChange).toHaveBeenLastCalledWith("w1");
    fireEvent.change(sel, { target: { value: "" } });
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
});

describe("ReturnReasonsModal · depósito por motivo (PRD-15)", () => {
  beforeEach(() => {
    calls.whEnabled = [];
    calls.create = [];
    calls.update = [];
    reasons.list = [];
  });

  it("sin la feature: no consulta depósitos, no muestra el selector ni manda la columna", () => {
    feature.value = false;
    render(<ReturnReasonsModal open onOpenChange={vi.fn()} />);
    expect(calls.whEnabled.every((e) => e === false)).toBe(true);
    expect(screen.queryByRole("combobox", { name: "Depósito donde entra" })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Nuevo motivo"), { target: { value: "Cambio de talle" } });
    fireEvent.click(screen.getByRole("button", { name: /Agregar/ }));
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0]).not.toHaveProperty("warehouse_id");
  });

  it("con la feature: elige el depósito al crear (Devoluciones primero)", () => {
    feature.value = true;
    render(<ReturnReasonsModal open onOpenChange={vi.fn()} />);
    expect(calls.whEnabled).toContain(true);
    const sel = screen.getByRole("combobox", { name: "Depósito donde entra" }) as HTMLSelectElement;
    const opts = within(sel).getAllByRole("option").map((o) => o.textContent);
    expect(opts).toEqual(["Sin depósito (según el destino)", "Devoluciones", "Reserva"]);
    fireEvent.change(screen.getByPlaceholderText("Nuevo motivo"), { target: { value: "Producto fallado" } });
    fireEvent.change(sel, { target: { value: "w-dev" } });
    fireEvent.click(screen.getByRole("button", { name: /Agregar/ }));
    expect(calls.create[0]).toMatchObject({ label: "Producto fallado", warehouse_id: "w-dev" });
  });

  it("muestra el depósito del motivo y lo quita al editar", () => {
    feature.value = true;
    reasons.list = [reason({ warehouse_id: "w-dev" })];
    render(<ReturnReasonsModal open onOpenChange={vi.fn()} />);
    expect(screen.getByText("→ Devoluciones")).toBeTruthy();
    fireEvent.click(screen.getByTitle("Editar"));
    const selects = screen.getAllByRole("combobox", { name: "Depósito donde entra" }) as HTMLSelectElement[];
    // El primero es el de la fila en edición; el último, el de la fila de alta.
    expect(selects[0]!.value).toBe("w-dev");
    fireEvent.change(selects[0]!, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /Guardar/ }));
    expect(calls.update).toEqual([{ id: "r1", input: expect.objectContaining({ warehouse_id: null }) }]);
  });
});
