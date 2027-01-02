import { describe, expect, it, vi } from "vitest";
import { handlePosCodeScan, POS_CODE_COPY, type PosCodeScanDeps } from "@/modules/pos/screen/posCodeScan";
import type { PausedSale } from "@/modules/paused-sales/logic";
import type { PendingCharge } from "@/modules/pending-charges/logic";

const ID = "3f2b8c1e-9a4d-4b6f-8e21-7c5d0a9b1e42";
const STORE = "11111111-1111-4111-8111-111111111111";

function deps(over: Partial<PosCodeScanDeps> = {}): PosCodeScanDeps {
  return {
    storeId: STORE,
    offline: false,
    pausedList: [],
    getPendingCharge: vi.fn(async () => null),
    getPausedSale: vi.fn(async () => null),
    openPendingCharge: vi.fn(),
    resumePaused: vi.fn(),
    notify: vi.fn(),
    ...over,
  };
}

const paused = (o: Partial<PausedSale> = {}) => ({ id: ID, store_id: STORE, ...o }) as PausedSale;
const charge = (o: Partial<PendingCharge> = {}) => ({ id: ID, store_id: STORE, ...o }) as PendingCharge;

describe("handlePosCodeScan (HW-06)", () => {
  it("un código de producto sigue a la búsqueda de siempre", async () => {
    const d = deps();
    expect(await handlePosCodeScan("7790001001234", d)).toBe(false);
    expect(d.notify).not.toHaveBeenCalled();
  });

  it("un QR interno roto avisa y no se busca como producto", async () => {
    const d = deps();
    expect(await handlePosCodeScan("NSP1:pc:123", d)).toBe(true);
    expect(d.notify).toHaveBeenCalledWith(POS_CODE_COPY.invalid, "error");
  });

  it("abre el cobro en espera del negocio", async () => {
    const d = deps({ getPendingCharge: vi.fn(async () => charge()) });
    expect(await handlePosCodeScan(`NSP1:pc:${ID}`, d)).toBe(true);
    expect(d.getPendingCharge).toHaveBeenCalledWith(ID);
    expect(d.openPendingCharge).toHaveBeenCalledWith(ID);
  });

  it("un cobro de otro negocio (la RLS no lo devuelve) no se abre", async () => {
    const d = deps();
    await handlePosCodeScan(`NSP1:pc:${ID}`, d);
    expect(d.openPendingCharge).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledWith(POS_CODE_COPY.chargeMissing, "error");
  });

  it("un cobro de otra sucursal no se abre", async () => {
    const d = deps({ getPendingCharge: vi.fn(async () => charge({ store_id: "other" })) });
    await handlePosCodeScan(`NSP1:pc:${ID}`, d);
    expect(d.openPendingCharge).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledWith(POS_CODE_COPY.chargeOtherStore, "error");
  });

  it("retoma la pausada del servidor", async () => {
    const s = paused();
    const d = deps({ getPausedSale: vi.fn(async () => s) });
    await handlePosCodeScan(`NSP1:ps:${ID}`, d);
    expect(d.resumePaused).toHaveBeenCalledWith(s);
  });

  it("usa la pausada ya cargada (también sin conexión) sin ir al servidor", async () => {
    const s = paused({ localOnly: true } as Partial<PausedSale>);
    const d = deps({ offline: true, pausedList: [s] });
    await handlePosCodeScan(`NSP1:ps:${ID}`, d);
    expect(d.getPausedSale).not.toHaveBeenCalled();
    expect(d.resumePaused).toHaveBeenCalledWith(s);
  });

  it("sin conexión no busca en el servidor", async () => {
    const d = deps({ offline: true });
    await handlePosCodeScan(`NSP1:ps:${ID}`, d);
    await handlePosCodeScan(`NSP1:pc:${ID}`, d);
    expect(d.getPausedSale).not.toHaveBeenCalled();
    expect(d.getPendingCharge).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledWith(POS_CODE_COPY.offline, "error");
  });

  it("pausada inexistente, cerrada o de otro negocio / sucursal", async () => {
    const d = deps();
    await handlePosCodeScan(`NSP1:ps:${ID}`, d);
    expect(d.notify).toHaveBeenCalledWith(POS_CODE_COPY.pausedMissing, "error");
    const d2 = deps({ getPausedSale: vi.fn(async () => paused({ store_id: "other" })) });
    await handlePosCodeScan(`NSP1:ps:${ID}`, d2);
    expect(d2.resumePaused).not.toHaveBeenCalled();
    expect(d2.notify).toHaveBeenCalledWith(POS_CODE_COPY.pausedOtherStore, "error");
  });

  it("un error del servidor avisa sin romper el escáner", async () => {
    const d = deps({ getPausedSale: vi.fn(async () => Promise.reject(new Error("boom"))) });
    expect(await handlePosCodeScan(`NSP1:ps:${ID}`, d)).toBe(true);
    expect(d.notify).toHaveBeenCalledWith(POS_CODE_COPY.failed, "error");
  });
});

describe("handlePosCodeScan · credencial del cliente (HW-07)", () => {
  const TOKEN = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";

  it("asocia al cliente del negocio al carrito", async () => {
    const resolveCustomerQr = vi.fn(async () => ({ id: "c-1", name: "Ana" }));
    const attachCustomer = vi.fn();
    const d = deps({ resolveCustomerQr, attachCustomer });
    expect(await handlePosCodeScan(`NSP1:cu:${TOKEN}`, d)).toBe(true);
    expect(resolveCustomerQr).toHaveBeenCalledWith(TOKEN);
    expect(attachCustomer).toHaveBeenCalledWith({ id: "c-1", name: "Ana" });
    expect(d.notify).toHaveBeenCalledWith(`${POS_CODE_COPY.customerAttached}: Ana`, "info");
  });

  it("un token inexistente, revocado o de otro negocio da el mismo error genérico", async () => {
    const attachCustomer = vi.fn();
    const d = deps({ resolveCustomerQr: vi.fn(async () => null), attachCustomer });
    expect(await handlePosCodeScan(`NSP1:cu:${TOKEN}`, d)).toBe(true);
    expect(attachCustomer).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledWith("Cliente no encontrado", "error");
    expect(d.notify).toHaveBeenCalledTimes(1);
  });

  it("sin conexión no intenta resolver", async () => {
    const resolveCustomerQr = vi.fn(async () => ({ id: "c-1", name: "Ana" }));
    const d = deps({ offline: true, resolveCustomerQr, attachCustomer: vi.fn() });
    expect(await handlePosCodeScan(`NSP1:cu:${TOKEN}`, d)).toBe(true);
    expect(resolveCustomerQr).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledWith(POS_CODE_COPY.customerOffline, "error");
  });

  it("si la RPC falla no se busca como producto", async () => {
    const d = deps({ resolveCustomerQr: vi.fn(async () => Promise.reject(new Error("boom"))), attachCustomer: vi.fn() });
    expect(await handlePosCodeScan(`NSP1:cu:${TOKEN}`, d)).toBe(true);
    expect(d.notify).toHaveBeenCalledWith(POS_CODE_COPY.customerFailed, "error");
  });
});
