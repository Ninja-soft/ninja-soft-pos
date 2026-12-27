// PRD-69: aviso de ventas offline del turno que no entran en el cierre / el Z.
// Texto puro, cuenta de la cola local por turno y el aviso en el modal de
// cierre (avisa, no bloquea).
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { offlineShiftReviewText } from "@/lib/pos/offline/shiftReview";
import { OfflineQueue, memoryQueueStore, type OfflineQueueEntry } from "@/lib/pos/offline/queue";

const review = vi.hoisted(() => ({ count: 0 as number | undefined }));
vi.mock("@/modules/pos/offline/hooks", () => ({
  useShiftOfflineReview: (shiftId: string | null) => ({ data: shiftId ? review.count : undefined }),
}));
vi.mock("@/modules/cash/hooks", () => ({
  useShiftMovements: () => ({ data: undefined }),
}));

import { CloseShiftModal } from "@/components/pos/PosModals";
import { OfflineShiftReviewNotice } from "@/components/pos/OfflineShiftReviewNotice";

describe("offlineShiftReviewText", () => {
  it("sin ventas no hay aviso", () => {
    expect(offlineShiftReviewText({ local: 0, server: 0, context: "close" })).toBeNull();
    expect(offlineShiftReviewText({ local: -2, server: Number.NaN, context: "close" })).toBeNull();
  });

  it("cierre: suma dispositivo y servidor, y aclara que se puede cerrar", () => {
    const t = offlineShiftReviewText({ local: 1, server: 2, context: "close" })!;
    expect(t.title).toBe("3 ventas offline de este turno no entran en el cierre");
    expect(t.body).toMatch(/^1 sin registrar en este dispositivo y 2 en revisión\./);
    expect(t.body).toMatch(/Podés cerrar igual/);
    expect(offlineShiftReviewText({ local: 0, server: 1, context: "close" })!.title).toBe(
      "1 venta offline de este turno no entra en el cierre",
    );
  });

  it("Z: sólo cuenta las del servidor", () => {
    expect(offlineShiftReviewText({ local: 3, server: 0, context: "z" })).toBeNull();
    expect(offlineShiftReviewText({ local: 0, server: 2, context: "z" })!.title).toBe(
      "2 ventas offline de este turno quedaron para revisión",
    );
    expect(offlineShiftReviewText({ local: 0, server: 1, context: "z" })!.title).toBe(
      "1 venta offline de este turno quedó para revisión",
    );
  });
});

describe("OfflineQueue.shiftCounts", () => {
  const entry = (id: string, shift: string, status: "pending" | "hold", user = "u1"): OfflineQueueEntry =>
    ({
      client_sale_id: id,
      tenant_id: "t1",
      user_id: user,
      shift_id: shift,
      sold_at: `2026-12-27T10:00:0${id.length}Z`,
      status,
    }) as unknown as OfflineQueueEntry;

  it("filtra por negocio, usuario y turno, y separa pendientes de retenidas", async () => {
    const q = new OfflineQueue(
      memoryQueueStore([
        entry("a", "s1", "pending"),
        entry("bb", "s1", "hold"),
        entry("ccc", "s1", "hold"),
        entry("dddd", "s2", "pending"),
        entry("eeeee", "s1", "hold", "u2"),
      ]),
    );
    expect(await q.shiftCounts({ tenantId: "t1", userId: "u1" }, "s1")).toEqual({ pending: 1, hold: 2 });
    expect(await q.shiftCounts({ tenantId: "t1", userId: "u1" }, "s3")).toEqual({ pending: 0, hold: 0 });
  });
});

describe("CloseShiftModal · aviso de ventas offline (PRD-69)", () => {
  beforeEach(() => {
    review.count = 0;
  });

  const renderModal = (offlineLocal?: number, canReview = true) =>
    render(
      <CloseShiftModal
        open
        onOpenChange={() => {}}
        onConfirm={() => {}}
        loading={false}
        shiftId="shift-1"
        opening={0}
        offlineLocal={offlineLocal}
        canReview={canReview}
      />,
    );

  it("sin ventas offline pendientes no muestra el aviso", () => {
    renderModal(0);
    expect(screen.queryByText(/ventas? offline de este turno/)).toBeNull();
  });

  it("avisa con la cuenta y el link a la bandeja, sin bloquear el cierre", () => {
    review.count = 2;
    renderModal(1);
    expect(screen.getByText("3 ventas offline de este turno no entran en el cierre")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ver ventas offline" })).toHaveAttribute("href", "/ventas-offline");
    expect(screen.getByRole("button", { name: "Cerrar caja" })).toBeEnabled();
  });

  it("al cajero no le ofrece el link a la bandeja (es de dueño y encargado)", () => {
    review.count = 1;
    renderModal(0, false);
    expect(screen.getByText("1 venta offline de este turno no entra en el cierre")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Ver ventas offline" })).toBeNull();
  });

  it("aviso del Z: sólo las del servidor", () => {
    render(<OfflineShiftReviewNotice context="z" server={1} local={5} />);
    expect(screen.getByText("1 venta offline de este turno quedó para revisión")).toBeInTheDocument();
  });
});
