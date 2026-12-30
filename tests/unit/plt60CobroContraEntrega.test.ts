// @vitest-environment node
// PLT-60 · H171: cobro contra entrega en el reparto. Lógica pura de la app
// del repartidor: normalizar route_collections, sumar los cobros que siguen en
// la cola sin contarlos dos veces, validar el monto y armar la llamada a
// route_stop_collect. Y la cola offline: el mismo cobro mandado dos veces (con
// la respuesta perdida) se manda con el mismo event_id.
import { describe, expect, it } from "vitest";
import {
  applyPendingCollections,
  collectAmountError,
  collectArgs,
  moneyLabel,
  normalizeRouteCollections,
  stopPending,
} from "@/lib/logistics/collections";
import { isPermanentEventError, logisticsErrorMessage } from "@/lib/logistics/logic";
import { memoryStore, syncQueue, type QueuedAction, type Transport } from "@/lib/logistics/offline";

const ROUTE = "11111111-1111-4111-8111-111111111111";
const STOP_A = "22222222-2222-4222-8222-222222222222";
const STOP_B = "33333333-3333-4333-8333-333333333333";

const raw = {
  route_id: ROUTE,
  status: "en_curso",
  settled_at: null,
  settlement: null,
  total: "3000.00",
  collected: 500,
  pending: 2500,
  to_settle: 500,
  by_method: { cash: "500.00", bogus: 9 },
  stops: [
    { stop_id: STOP_A, seq: 1, due: 2000, collected: 0, pending: 2000 },
    { stop_id: STOP_B, seq: 2, due: 1000, collected: 500, pending: 500 },
  ],
  collections: [{ id: "c1", event_id: "e-old", stop_id: STOP_B, amount: "500", method: "cash", status: "a_rendir", collected_at: "2026-12-29T12:00:00Z" }],
};

function collect(id: string, stop: string, amount: number, method = "cash", over: Partial<QueuedAction> = {}): QueuedAction {
  return {
    id,
    kind: "collect",
    routeId: ROUTE,
    stopId: stop,
    payload: { id, event_id: id, stop_id: stop, amount, method, route_id: ROUTE, occurred_at: "2026-12-29T13:00:00.000Z" },
    media: [],
    createdAt: `2026-12-29T13:00:0${id.length % 10}.000Z`,
    attempts: 0,
    lastError: null,
    failed: false,
    ...over,
  };
}

describe("PLT-60 · route_collections normalizado", () => {
  it("números como número, medios desconocidos afuera", () => {
    const c = normalizeRouteCollections(raw);
    expect(c.total).toBe(3000);
    expect(c.by_method).toEqual({ cash: 500 });
    expect(c.collections[0]).toMatchObject({ amount: 500, method: "cash", status: "a_rendir" });
    expect(stopPending(c, STOP_A)).toBe(2000);
    expect(stopPending(c, "otra")).toBe(0);
    expect(stopPending(null, STOP_A)).toBe(0);
  });
});

describe("PLT-60 · cobros en la cola (sin señal)", () => {
  const base = normalizeRouteCollections(raw);

  it("suma lo encolado a la parada, a la hoja y al medio", () => {
    const out = applyPendingCollections(base, [collect("e1", STOP_A, 1500), collect("e2", STOP_A, 500, "transfer")]);
    expect(out.stops.find((s) => s.stop_id === STOP_A)).toMatchObject({ collected: 2000, pending: 0 });
    expect(out).toMatchObject({ collected: 2500, pending: 500, to_settle: 2500 });
    expect(out.by_method).toEqual({ cash: 2000, transfer: 500 });
  });

  it("no cuenta dos veces un cobro que el servidor ya guardó (respuesta perdida)", () => {
    const out = applyPendingCollections(base, [collect("e-old", STOP_B, 500)]);
    expect(out).toBe(base);
  });

  it("ignora fallidos, otras hojas y otras acciones", () => {
    const other: QueuedAction = { ...collect("e3", STOP_A, 100), routeId: "otra" };
    const failed = collect("e4", STOP_A, 100, "cash", { failed: true });
    const ev: QueuedAction = { ...collect("e5", STOP_A, 100), kind: "event", eventType: "entregado" };
    expect(applyPendingCollections(base, [other, failed, ev])).toBe(base);
  });
});

describe("PLT-60 · monto y llamada", () => {
  it("valida contra lo pendiente", () => {
    expect(collectAmountError(0, 100)).toMatch(/monto/);
    expect(collectAmountError(Number.NaN, 100)).toMatch(/monto/);
    expect(collectAmountError(100.001, 100)).toBeNull();
    expect(collectAmountError(100.01, 100)).toMatch(/más de lo pendiente/);
    expect(collectAmountError(40, 100)).toBeNull();
  });

  it("route_stop_collect con el id del teléfono", () => {
    expect(collectArgs(collect("e9", STOP_A, 1234.567, "qr"))).toEqual({
      p_event_id: "e9",
      p_stop: STOP_A,
      p_amount: 1234.57,
      p_method: "qr",
      p_occurred_at: "2026-12-29T13:00:00.000Z",
    });
  });

  it("monto en pesos", () => {
    expect(moneyLabel(1500)).toMatch(/^\$ 1\.500$/);
    expect(moneyLabel(12.5)).toMatch(/^\$ 12,5$/);
  });

  it("errores de cobro: no se reintentan y tienen texto", () => {
    for (const code of ["amount_exceeds_pending", "nothing_to_collect", "route_settled"]) {
      expect(isPermanentEventError(new Error(code))).toBe(true);
    }
    expect(isPermanentEventError(new Error("Failed to fetch"))).toBe(false);
    expect(logisticsErrorMessage(new Error("amount_exceeds_pending"))).toMatch(/pendiente/);
    expect(logisticsErrorMessage(new Error("route_not_closed"))).toMatch(/cierra/);
    expect(logisticsErrorMessage(new Error("no_open_shift"))).toMatch(/caja/);
  });
});

describe("PLT-60 · cola offline idempotente", () => {
  it("un cobro con la respuesta perdida se reenvía con el mismo event_id", async () => {
    const store = memoryStore([collect("e1", STOP_A, 2000)]);
    const seen: string[] = [];
    let lose = true;
    const transport: Transport = {
      upload: async () => undefined,
      send: async (a) => {
        seen.push(collectArgs(a).p_event_id);
        if (lose) {
          lose = false;
          throw new Error("Failed to fetch");
        }
        return { ok: true, duplicate: true };
      },
    };
    const first = await syncQueue(store, transport, isPermanentEventError);
    expect(first).toMatchObject({ sent: 0, offline: true, pending: 1 });
    const second = await syncQueue(store, transport, isPermanentEventError);
    expect(second).toMatchObject({ sent: 1, pending: 0 });
    expect(seen).toEqual(["e1", "e1"]);
  });

  it("un cobro rechazado por monto queda fallido y no traba la cola", async () => {
    const store = memoryStore([collect("e1", STOP_A, 9999), collect("e22", STOP_B, 100)]);
    const transport: Transport = {
      upload: async () => undefined,
      send: async (a) => {
        if (collectArgs(a).p_amount > 5000) throw new Error("amount_exceeds_pending");
        return { ok: true };
      },
    };
    const r = await syncQueue(store, transport, isPermanentEventError);
    expect(r).toMatchObject({ sent: 1, failed: 1, pending: 0 });
    expect([...store.items.values()].map((a) => a.failed)).toEqual([true]);
  });
});
