// HW-03: tickets de venta, Z y devolución por la cola ESC/POS.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildEscposJob,
  escposPrinterFor,
  returnTicketLines,
  saleInputFromTicket,
  saleTicketLines,
  zReportLines,
} from "@/lib/print/documentJobs";
import { decodeEscpos } from "@/lib/print/escpos";
import { defaultProfile, type PrintProfile } from "@/lib/print/profiles";
import type { Printer, PrintTarget } from "@/lib/print/printers";
import { enqueue, fromBase64, nextJob, parseQueue } from "@/lib/print/queue";
import { enqueueOnDevice, PRINT_QUEUE_EVENT, PRINT_QUEUE_KEY } from "@/lib/print/deviceQueue";
import { enqueueDocument } from "@/lib/print/printDocument";
import { decideLease } from "@/lib/print/workerLease";
import { webPrintJob } from "@/components/print/PrintQueueHost";
import { sampleTicketData } from "@/lib/tickets/sample";

const printer = (over: Partial<Printer> = {}): Printer => ({
  id: "11111111-1111-1111-1111-111111111111",
  store_id: "s1",
  cash_register_id: null,
  name: "Térmica caja",
  kind: "thermal_80",
  connection: "network",
  address: "127.0.0.1:9100",
  active: true,
  notes: null,
  last_test_at: null,
  last_test_ok: null,
  ...over,
});

const target = (profile: Partial<PrintProfile>, p: Printer | null = printer()): PrintTarget => ({
  printer: p,
  reason: p ? "assigned" : "browser",
  degraded: false,
  profile: { ...defaultProfile("sale"), ...profile },
});

const saleLines = () =>
  saleTicketLines(saleInputFromTicket(sampleTicketData({ legal_name: "Kiosco SRL", cuit: "20-1", address: null, ticket_footer: null } as never), "Kiosco Juan"));

describe("¿sale por ESC/POS?", () => {
  it("el default (web) sigue por el navegador", () => {
    expect(escposPrinterFor(target({}))).toBeNull();
    expect(buildEscposJob({ doc: "sale_ticket", label: "Venta", lines: saleLines(), target: target({}) })).toBeNull();
  });

  it("ESC/POS necesita una impresora directa (no del navegador, no A4)", () => {
    expect(escposPrinterFor(target({ output: "escpos" }, null))).toBeNull();
    expect(escposPrinterFor(target({ output: "escpos" }, printer({ connection: "browser" })))).toBeNull();
    expect(escposPrinterFor(target({ output: "escpos" }, printer({ kind: "a4" })))).toBeNull();
    expect(escposPrinterFor(target({ output: "escpos" }))).toBe(printer().id);
  });
});

describe("trabajo desde una venta", () => {
  it("un trabajo con las copias, corte y cajón una sola vez", () => {
    const job = buildEscposJob({
      doc: "sale_ticket",
      label: "Venta #0001042",
      lines: saleLines(),
      target: target({ output: "escpos", copies: 2, cut: "full", density: 6, openDrawer: true }),
    })!;
    expect(job.doc).toBe("sale_ticket");
    expect(job.printerId).toBe(printer().id);
    expect(job.label).toBe("Venta #0001042 (2 copias)");
    const { lines, events } = decodeEscpos(fromBase64(job.payload));
    expect(lines.filter((l) => l.includes("TOTAL"))).toHaveLength(2);
    expect(events.filter((e) => e.kind === "cut")).toEqual([
      { kind: "cut", partial: false },
      { kind: "cut", partial: false },
    ]);
    expect(events.filter((e) => e.kind === "drawer")).toHaveLength(1);
    expect(events.some((e) => e.kind === "density")).toBe(true);
  });

  it("el ticket trae negocio, ítems, total y medios de pago en 48 columnas", () => {
    const job = buildEscposJob({ doc: "sale_ticket", label: "V", lines: saleLines(), target: target({ output: "escpos" }) })!;
    const { lines, events } = decodeEscpos(fromBase64(job.payload));
    const text = lines.join("\n");
    expect(text).toContain("Kiosco Juan");
    expect(text).toContain("CUIT 20-1");
    expect(text).toContain("Venta #0001042");
    expect(text).toMatch(/2 x Remera básica negra M +\$ 9\.000,00/);
    expect(text).toMatch(/TOTAL +\$ 14\.000,00/);
    expect(text).toMatch(/Efectivo +\$ 10\.000,00/);
    expect(text).toContain("Descuento");
    expect(lines.every((l) => l.length <= 48)).toBe(true);
    expect(events.filter((e) => e.kind === "drawer")).toHaveLength(0);
  });

  it("58 mm por la impresora y CAE si la venta es fiscal", () => {
    const input = saleInputFromTicket(sampleTicketData(null), "Kiosco");
    input.fiscal = { cbteLabel: "Factura B", numero: "00003-00000012", cae: "75123456789012", caeVto: "10/01/2027", emissionType: "CAE", homologacion: false };
    const job = buildEscposJob({
      doc: "sale_ticket",
      label: "V",
      lines: saleTicketLines(input),
      target: target({ output: "escpos" }, printer({ kind: "thermal_58" })),
    })!;
    const { lines } = decodeEscpos(fromBase64(job.payload));
    expect(lines.every((l) => l.length <= 32)).toBe(true);
    expect(lines.join("\n")).toContain("Factura B N° 00003-00000012");
    expect(lines.join("\n")).toContain("75123456789012");
  });
});

describe("Z y devolución", () => {
  it("cierre Z con totales y medios", () => {
    const text = decodeEscpos(
      fromBase64(
        buildEscposJob({
          doc: "z_report",
          label: "Z",
          lines: zReportLines({
            business: "Kiosco",
            where: "Centro · Caja 1",
            shiftId: "abcdef12-3456",
            openedAt: "2026-12-29T08:00:00",
            printedAt: new Date("2026-12-29T20:00:00"),
            opening: 1000,
            salesTotal: 5000,
            income: 200,
            expense: 300,
            cashExpected: 3900,
            byMethod: { cash: 3000, debit: 2000 },
          }),
          target: target({ output: "escpos" }),
        })!.payload,
      ),
    ).lines.join("\n");
    expect(text).toContain("REPORTE Z");
    expect(text).toContain("abcdef12");
    expect(text).toMatch(/EFECTIVO ESPERADO +\$ 3\.900,00/);
    expect(text).toMatch(/Débito +\$ 2\.000,00/);
  });

  it("devolución con vale", () => {
    const lines = returnTicketLines({
      business: "Kiosco",
      number: 7,
      createdAt: "2026-12-29T10:00:00",
      items: [{ name: "Gorra", qty: 1, subtotal: 3500 }],
      total: 3500,
      refundLabel: "Vale",
      voucher: { code: "VALE-ABC", expiresAt: null },
    });
    const text = decodeEscpos(fromBase64(buildEscposJob({ doc: "return", label: "D", lines, target: target({ output: "escpos" }) })!.payload)).lines.join("\n");
    expect(text).toContain("Devolución #7");
    expect(text).toContain("VALE-ABC");
    expect(text).toMatch(/TOTAL DEVUELTO +\$ 3\.500,00/);
  });
});

describe("cola del equipo", () => {
  // Node 22+ trae su propio localStorage, que en jsdom no anda: uno en memoria.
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

  it("enqueueDocument encola 1 trabajo pendiente y avisa a la pestaña", () => {
    const spy = vi.fn();
    window.addEventListener(PRINT_QUEUE_EVENT, spy);
    expect(enqueueDocument({ doc: "sale_ticket", label: "Venta #1", lines: saleLines(), target: target({ output: "escpos" }) })).toBe(true);
    window.removeEventListener(PRINT_QUEUE_EVENT, spy);
    const q = parseQueue(JSON.parse(window.localStorage.getItem(PRINT_QUEUE_KEY)!));
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ doc: "sale_ticket", status: "pending", printerId: printer().id });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("con salida web no encola nada", () => {
    expect(enqueueDocument({ doc: "sale_ticket", label: "V", lines: saleLines(), target: target({}) })).toBe(false);
    expect(window.localStorage.getItem(PRINT_QUEUE_KEY)).toBeNull();
  });

  it("enqueueOnDevice sin storage devuelve false", () => {
    window.localStorage.setItem = () => {
      throw new Error("quota");
    };
    expect(enqueueOnDevice({ doc: "test", label: "x", printerId: "p", payload: "" })).toBe(false);
  });

  it("nextJob respeta el filtro del procesador", () => {
    let q = enqueue([], { id: "a", doc: "label", label: "ML", printerId: "label", payload: "" }, 1);
    q = enqueue(q, { id: "b", doc: "sale_ticket", label: "V", printerId: "p1", payload: "" }, 2);
    expect(nextJob(q, 10)?.id).toBe("a");
    expect(nextJob(q, 10, (j) => j.printerId !== "label")?.id).toBe("b");
  });

  it("respaldo por el navegador: texto del ticket, nunca ZPL", () => {
    const job = { ...buildEscposJob({ doc: "sale_ticket", label: "V", lines: saleLines(), target: target({ output: "escpos" }) })!, id: "x", status: "failed" as const, attempts: 3, maxAttempts: 3, lastError: "offline", createdAt: 1, updatedAt: 1, nextAttemptAt: 1 };
    const print = vi.fn(() => true);
    expect(webPrintJob(job, print)).toBe(true);
    expect((print.mock.calls[0] as unknown as [string[]])[0].join("\n")).toContain("TOTAL");
    expect(webPrintJob({ ...job, doc: "etiqueta_envio" }, print)).toBe(false);
  });
});

describe("un solo procesador por equipo", () => {
  it("toma, renueva, respeta al vivo y recupera al muerto", () => {
    expect(decideLease(null, "a", 0)).toMatchObject({ held: true, recoverable: true });
    const live = { owner: "a", until: 6000 };
    expect(decideLease(live, "a", 1000)).toMatchObject({ held: true, recoverable: false, lease: { owner: "a", until: 7000 } });
    expect(decideLease(live, "b", 1000)).toMatchObject({ held: false });
    expect(decideLease(live, "b", 1000, { force: true })).toMatchObject({ held: true, recoverable: false });
    expect(decideLease(live, "b", 6001)).toMatchObject({ held: true, recoverable: true });
  });
});
