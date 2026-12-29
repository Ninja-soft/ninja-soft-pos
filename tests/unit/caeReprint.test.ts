// FIS-002 · ADR-232: marca local de ticket impreso sin CAE y polling acotado.
import { beforeEach, describe, expect, it } from "vitest";
import {
  docHasCae,
  fiscalPollDelay,
  getProvisionalMark,
  markCaeReprint,
  markOfflineTicketPrinted,
  markProvisionalPrint,
  needsCaeReprint,
  offlineSaleSynced,
  pruneMarks,
} from "@/lib/tickets/caeReprint";

const CAE = { status: "aprobado", cae: "75123456789012", cbte_nro: 45 };

beforeEach(() => {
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

describe("docHasCae", () => {
  it("sólo aprobado con CAE y número", () => {
    expect(docHasCae(CAE)).toBe(true);
    expect(docHasCae({ status: "pendiente", cae: null, cbte_nro: null })).toBe(false);
    expect(docHasCae({ status: "aprobado", cae: null, cbte_nro: 1 })).toBe(false);
    expect(docHasCae(null)).toBe(false);
  });
});

describe("needsCaeReprint", () => {
  it("provisorio impreso + CAE nuevo → sí; ya reimpreso → no", () => {
    expect(needsCaeReprint({ mark: null, doc: CAE })).toBe(false);
    markProvisionalPrint("s1");
    expect(needsCaeReprint({ mark: getProvisionalMark("s1"), doc: { status: "pendiente" } })).toBe(false);
    expect(needsCaeReprint({ mark: getProvisionalMark("s1"), doc: CAE })).toBe(true);
    markCaeReprint("s1");
    expect(needsCaeReprint({ mark: getProvisionalMark("s1"), doc: CAE })).toBe(false);
  });

  it("venta offline: sólo si su ticket OFF-… se imprimió en este equipo", () => {
    markOfflineTicketPrinted("client-1");
    offlineSaleSynced("client-1", "sale-1");
    offlineSaleSynced("client-2", "sale-2"); // OFF-… nunca impreso
    expect(getProvisionalMark("sale-1")?.offline).toBe(true);
    expect(getProvisionalMark("sale-2")).toBeNull();
    expect(needsCaeReprint({ mark: getProvisionalMark("sale-1"), hasCae: true })).toBe(true);
    expect(needsCaeReprint({ mark: getProvisionalMark("sale-2"), hasCae: true })).toBe(false);
    markCaeReprint("sale-1");
    expect(needsCaeReprint({ mark: getProvisionalMark("sale-1"), hasCae: true })).toBe(false);
  });

  it("un provisorio nuevo después de reimprimir vuelve a sugerir", () => {
    markProvisionalPrint("s2");
    markCaeReprint("s2");
    markProvisionalPrint("s2");
    expect(needsCaeReprint({ mark: getProvisionalMark("s2"), doc: CAE })).toBe(true);
  });
});

describe("pruneMarks", () => {
  it("descarta las viejas y las inválidas", () => {
    const now = Date.parse("2026-12-01T00:00:00Z");
    const out = pruneMarks(
      {
        a: { provisionalAt: "2026-11-30T00:00:00Z" },
        b: { provisionalAt: "2026-01-01T00:00:00Z" },
        c: { provisionalAt: "basura" },
      },
      now,
    );
    expect(Object.keys(out)).toEqual(["a"]);
  });
});

describe("fiscalPollDelay", () => {
  const pending = [{ status: "pendiente" }];
  it("sin comprobante en camino no consulta", () => {
    expect(fiscalPollDelay({ docs: [{ status: "aprobado" }], elapsedMs: 0 })).toBe(false);
    expect(fiscalPollDelay({ docs: [], elapsedMs: 0 })).toBe(false);
  });
  it("cada 5 s hasta 2 min, después manual", () => {
    expect(fiscalPollDelay({ docs: pending, elapsedMs: 1_000 })).toBe(5_000);
    expect(fiscalPollDelay({ docs: [{ status: "enviando" }], elapsedMs: 119_000 })).toBe(5_000);
    expect(fiscalPollDelay({ docs: pending, elapsedMs: 120_000 })).toBe(false);
  });
  it("una devolución en camino no mantiene el polling", () => {
    expect(fiscalPollDelay({ docs: [{ status: "aprobado", origin: "sale" }, { status: "pendiente", origin: "return" }], elapsedMs: 0 })).toBe(false);
  });
  it("ticket recién cobrado: rápido al principio", () => {
    const o = { docs: pending, fastMs: 2_000, fastForMs: 20_000 };
    expect(fiscalPollDelay({ ...o, elapsedMs: 5_000 })).toBe(2_000);
    expect(fiscalPollDelay({ ...o, elapsedMs: 25_000 })).toBe(5_000);
  });
});
