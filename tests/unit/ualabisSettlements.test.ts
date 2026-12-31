// @vitest-environment node
// PAY-19 (ADR-295): liquidaciones de Ualá Bis por API para la conciliación.
// Sin red: el fetch se inyecta con respuestas sintéticas (repo público).
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  argDate,
  buildFindOrdersQuery,
  clearTokenCache,
  parseFindOrdersResponse,
  ualabisClient,
  UALABIS_FIND_LIMIT,
  type UalaCreds,
} from "@/supabase/functions/_shared/ualabis";
import { ualaSettlementLine, type SettlementLineInput } from "@/supabase/functions/_shared/processorData";
import { collectUalaSettlementLines } from "@/supabase/functions/_shared/ualabisSettlements";
import { ualaApprovedOrder, ualaRefundedOrder } from "../fixtures/processorPayments";
import {
  INTENT_A,
  UALA_ORDER_A,
  UALA_ORDER_B,
  UALA_ORDER_REFUNDED,
  ualaOrdersEmpty,
  ualaOrdersPage1,
  ualaOrdersPage2,
} from "../fixtures/ualabisSettlements";
import { findCardData } from "../fixtures/payments/load";

const CREDS: UalaCreds = { username: "kiosco", clientId: "client-123456", clientSecret: "secret-abcdef" };
const FROM = new Date("2026-12-24T03:00:00Z");
const TO = new Date("2026-12-31T02:59:59Z");

const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** Ualá simulado: token + GET /orders con dos páginas por last_search_key. */
function fakeUala(opts: { ordersStatus?: number; sameKeyForever?: boolean } = {}) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: string, _init?: RequestInit) => {
    calls.push(url);
    if (url.endsWith("/auth/token")) return res(200, { access_token: "tk", expires_in: 86400 });
    if (opts.ordersStatus) return res(opts.ordersStatus, { message: "Unauthorized" });
    if (opts.sameKeyForever) return res(200, { ...ualaOrdersPage1, has_more_items: true });
    const key = new URL(url).searchParams.get("last_search_key");
    if (!key) return res(200, ualaOrdersPage1);
    if (key === ualaOrdersPage1.last_search_key) return res(200, ualaOrdersPage2);
    return res(200, ualaOrdersEmpty);
  });
  return { calls, fetchImpl, client: ualabisClient({ creds: CREDS, env: "stage", fetchImpl }) };
}

beforeEach(() => clearTokenCache());

describe("GET /orders: query y página", () => {
  it("arma la query con fechas de creación, límite menor a 50 y la clave de la página", () => {
    const q = new URLSearchParams(buildFindOrdersQuery({ fromDate: "2026-12-01", toDate: "2026-12-31", limit: 100, lastSearchKey: "abc=" }));
    expect(q.get("limit")).toBe(String(UALABIS_FIND_LIMIT));
    expect(UALABIS_FIND_LIMIT).toBeLessThan(50);
    expect(q.get("fromDate")).toBe("2026-12-01");
    expect(q.get("toDate")).toBe("2026-12-31");
    expect(q.get("last_search_key")).toBe("abc=");
    expect(q.has("status")).toBe(false);
    expect(() => buildFindOrdersQuery({ fromDate: "01/12/2026", toDate: "2026-12-31" })).toThrow("invalid_date");
    expect(() => buildFindOrdersQuery({ fromDate: "2026-12-01", toDate: "2026-12-31", lastSearchKey: "a&b" })).toThrow();
  });

  it("lee orders, last_search_key y has_more_items", () => {
    expect(parseFindOrdersResponse(ualaOrdersPage1)).toMatchObject({ lastSearchKey: "c2VhcmNoLWtleS0x", hasMore: true });
    expect(parseFindOrdersResponse(ualaOrdersPage2)?.hasMore).toBe(false);
    expect(parseFindOrdersResponse(ualaOrdersEmpty)).toEqual({ orders: [], lastSearchKey: null, hasMore: false });
    // Sin has_more_items: hay otra página sólo si vino la clave y la página está llena.
    expect(parseFindOrdersResponse({ orders: [{}], last_search_key: "k" }, 1)?.hasMore).toBe(true);
    expect(parseFindOrdersResponse({ orders: [{}], last_search_key: "k" }, 2)?.hasMore).toBe(false);
    expect(parseFindOrdersResponse({ orders: "x" })).toBeNull();
    expect(parseFindOrdersResponse(null)).toBeNull();
  });

  it("la fecha del filtro es la de Argentina", () => {
    expect(argDate(new Date("2026-12-31T02:00:00Z"))).toBe("2026-12-30");
    expect(argDate(new Date("2026-12-31T03:00:00Z"))).toBe("2026-12-31");
  });

  it("findOrders llama al host de checkout con Bearer", async () => {
    const { calls, fetchImpl, client } = fakeUala();
    const r = await client.findOrders({ fromDate: "2026-12-24", toDate: "2026-12-30" });
    expect(r.ok).toBe(true);
    expect(calls[1]).toBe(
      `https://checkout.stage.developers.ar.ua.la/v2/api/orders?limit=${UALABIS_FIND_LIMIT}&fromDate=2026-12-24&toDate=2026-12-30`,
    );
    const init = fetchImpl.mock.calls[1]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tk");
    expect(init.method).toBe("GET");
  });
});

describe("ualaSettlementLine", () => {
  it("APPROVED: bruto, comisión, IVA y neto; line_key = uuid", () => {
    const l = ualaSettlementLine(ualaApprovedOrder)!;
    expect(l).toMatchObject({
      provider_key: "ualabis",
      line_key: ualaApprovedOrder.uuid,
      external_id: ualaApprovedOrder.uuid,
      external_reference: ualaApprovedOrder.external_reference,
      kind: "payment",
      status: "approved",
      gross: 15000,
      fee: 735,
      taxes: 154.35,
      net: 14110.65,
      refunded: 0,
      released: true,
      release_date: "2026-12-29T10:02:00.000Z",
      card_brand: "Visa",
      last4: "4242",
      installments: 3,
      payer: null,
      description: null,
    });
    expect(l.fee_detail.map((f) => f.kind)).toEqual(["fee", "tax"]);
  });

  it("REFUNDED: entra devuelta, con neto 0 y sin comisiones", () => {
    const l = ualaSettlementLine(ualaRefundedOrder)!;
    expect(l).toMatchObject({ status: "refunded", gross: 15000, refunded: 15000, fee: 0, taxes: 0, net: 0, release_date: null });
    expect(l.fee_detail).toEqual([]);
  });

  it("PENDING, PROCESSED, REJECTED y basura no se importan", () => {
    for (const status of ["PENDING", "PROCESSED", "PROCCESED", "REJECTED", ""]) {
      expect(ualaSettlementLine({ ...ualaApprovedOrder, status }), status).toBeNull();
    }
    expect(ualaSettlementLine({ ...ualaApprovedOrder, uuid: undefined })).toBeNull();
    expect(ualaSettlementLine({ ...ualaApprovedOrder, amount: undefined })).toBeNull();
    expect(ualaSettlementLine(null)).toBeNull();
  });
});

describe("collectUalaSettlementLines (sync)", () => {
  it("pagina por last_search_key (2 páginas) y sólo guarda APPROVED y REFUNDED", async () => {
    const { calls, client } = fakeUala();
    const r = await collectUalaSettlementLines(client, FROM, TO);
    expect(r.pages).toBe(2);
    expect(r.fetched).toBe(5);
    expect(r.truncated).toBe(false);
    expect(r.unauthorized).toBe(false);
    expect(r.error).toBeUndefined();
    expect(r.lines.map((l) => l.line_key).sort()).toEqual([UALA_ORDER_A, UALA_ORDER_B, UALA_ORDER_REFUNDED].sort());
    const orderCalls = calls.filter((u) => u.includes("/orders?"));
    expect(orderCalls).toHaveLength(2);
    expect(new URL(orderCalls[0]!).searchParams.get("fromDate")).toBe("2026-12-24");
    expect(new URL(orderCalls[0]!).searchParams.get("toDate")).toBe("2026-12-30");
    expect(new URL(orderCalls[1]!).searchParams.get("last_search_key")).toBe(ualaOrdersPage1.last_search_key);
    const b = r.lines.find((l) => l.line_key === UALA_ORDER_B)!;
    expect(b).toMatchObject({ gross: 2000, fee: 98, taxes: 20.58, net: 1881.42 });
    const ref = r.lines.find((l) => l.line_key === UALA_ORDER_REFUNDED)!;
    expect(ref.status).toBe("refunded");
    expect(r.lines.find((l) => l.line_key === UALA_ORDER_A)!.external_reference).toBe(INTENT_A);
  });

  it("sincronizar dos veces deja la misma cantidad de líneas (upsert por tenant, provider, line_key)", async () => {
    const table = new Map<string, SettlementLineInput>();
    const upsert = (lines: SettlementLineInput[]) => {
      for (const l of lines) table.set(`tenant-1|${l.provider_key}|${l.line_key}`, l);
    };
    upsert((await collectUalaSettlementLines(fakeUala().client, FROM, TO)).lines);
    const first = table.size;
    clearTokenCache();
    upsert((await collectUalaSettlementLines(fakeUala().client, FROM, TO)).lines);
    expect(first).toBe(3);
    expect(table.size).toBe(first);
  });

  it("un 401 marca la credencial rechazada y sale sin reintentar en loop", async () => {
    const { calls, client } = fakeUala({ ordersStatus: 401 });
    const r = await collectUalaSettlementLines(client, FROM, TO);
    expect(r).toMatchObject({ unauthorized: true, error: "ualabis_unauthorized", lines: [], pages: 0 });
    // El cliente renueva el token una sola vez; después no se vuelve a pedir.
    expect(calls.filter((u) => u.includes("/orders?"))).toHaveLength(2);
  });

  it("otro error del listado no es de credencial", async () => {
    const { client } = fakeUala({ ordersStatus: 500 });
    const r = await collectUalaSettlementLines(client, FROM, TO);
    expect(r.unauthorized).toBe(false);
    expect(r.error).toMatch(/^ualabis_orders_500/);
  });

  it("si Ualá repite la clave de la página, corta (nunca da vueltas)", async () => {
    const { calls, client } = fakeUala({ sameKeyForever: true });
    const r = await collectUalaSettlementLines(client, FROM, TO);
    expect(calls.filter((u) => u.includes("/orders?"))).toHaveLength(2);
    expect(r.lines.map((l) => l.line_key)).toEqual([UALA_ORDER_A]);
  });

  it("respeta el tope de órdenes", async () => {
    const { client } = fakeUala({ sameKeyForever: true });
    const r = await collectUalaSettlementLines(client, FROM, TO, { maxOrders: 1 });
    expect(r.truncated).toBe(true);
  });

  it("las líneas no traen PAN, titular ni pagador", async () => {
    const r = await collectUalaSettlementLines(fakeUala().client, FROM, TO);
    const text = JSON.stringify(r.lines);
    expect(findCardData(text)).toEqual([]);
    expect(text).not.toMatch(/TITULAR|Sintético|holder/i);
  });
});
