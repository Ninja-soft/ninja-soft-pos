// @vitest-environment node
// PAY-02 · MODO: módulo puro único (_shared/modo.ts) y cliente compartido
// (_shared/modo_server.ts) con el dialecto real del SDK oficial "paga-con-modo".
// Fixtures: tests/fixtures/payments/modo/ (también en paymentContracts.test.ts).
import { describe, expect, it } from "vitest";
import {
  buildPaymentIntention,
  buildTokenRequest,
  decideModo,
  MODO_BASE_PREPROD,
  MODO_BASE_PROD,
  MODO_TOKEN_TTL_MS,
  modoBase,
  modoCredentials,
  parseCreatedIntention,
  parseIntentionStatus,
  parseNotification,
  parseTokenResponse,
} from "@/supabase/functions/_shared/modo";
import { createModoClient, ModoApiError } from "@/supabase/functions/_shared/modo_server";
import { loadPaymentFixture } from "@/tests/fixtures/payments/load";

const fx = (name: string) => loadPaymentFixture("modo", name).data;
const INTENT = "7c2e9b41-3a5d-4f8e-b1c6-2d9a0e5f7b13";

const decideFx = (name: string) => {
  const f = fx(name);
  return decideModo({
    expectedAmount: f.intent!.amount,
    intentId: f.intent!.id,
    remote: parseIntentionStatus(f.payload),
  });
};

describe("PAY-02 · decideModo (criterios de la tarjeta)", () => {
  it("ACCEPTED con monto exacto → approved", () => {
    expect(decideFx("intention-accepted")).toEqual({ status: "approved", state: "ACCEPTED" });
  });

  it("ACCEPTED con monto distinto (1 centavo) → no acredita", () => {
    const d = decideFx("intention-accepted-amount-short");
    expect(d.status).not.toBe("approved");
    expect(d.reason).toBe("amount_mismatch");
  });

  it("ACCEPTED de una referencia ajena → no acredita", () => {
    const d = decideFx("intention-accepted-other-reference");
    expect(d).toMatchObject({ status: "pending", reason: "reference_mismatch" });
  });

  it("body 'approved' sin re-consulta → queda pending", () => {
    // Sin la intención re-consultada no hay nada que aplicar, diga lo que diga el aviso.
    const notice = parseNotification({ ...fx("notification-accepted").payload as object, status: "approved" });
    expect(notice?.status).toBe("APPROVED");
    expect(decideModo({ expectedAmount: 1500, intentId: INTENT, remote: null })).toMatchObject({
      status: "pending",
      reason: "no_status",
    });
    // Y "approved" no es un estado del SDK: aunque lo devolviera la API, no acredita.
    expect(
      decideModo({ expectedAmount: 1500, intentId: INTENT, remote: parseIntentionStatus({ status: "approved", price: 1500 }) })
        .status,
    ).toBe("pending");
  });

  it("ACCEPTED sin price (campo no garantizado por el SDK) → pending", () => {
    expect(decideFx("intention-accepted-no-price")).toMatchObject({ status: "pending", reason: "amount_missing" });
  });

  it.each([
    ["intention-created-pending", "pending"],
    ["intention-rejected", "rejected"],
    ["intention-cancelled", "cancelled"],
  ])("%s → %s", (name, status) => {
    expect(decideFx(name).status).toBe(status);
  });

  it("EXPIRED / CANCELED → cancelled; price como string se compara en centavos", () => {
    const view = (o: object) => parseIntentionStatus(o);
    expect(decideModo({ expectedAmount: 10, intentId: INTENT, remote: view({ status: "EXPIRED" }) }).status).toBe("cancelled");
    expect(decideModo({ expectedAmount: 10, intentId: INTENT, remote: view({ status: "canceled" }) }).status).toBe("cancelled");
    expect(decideModo({ expectedAmount: 0.3, intentId: INTENT, remote: view({ status: "ACCEPTED", price: "0.30" }) }).status).toBe(
      "approved",
    );
  });

  it("la intención envuelta en data también se lee", () => {
    const v = parseIntentionStatus({ data: { status: "accepted", price: 1500, externalIntentionId: INTENT } });
    expect(v).toEqual({ state: "ACCEPTED", amount: 1500, extRef: INTENT, id: null });
  });
});

describe("PAY-02 · armado de pedidos", () => {
  it("modoBase por switch Sandbox, con overrides", () => {
    expect(modoBase(false)).toBe(MODO_BASE_PROD);
    expect(modoBase(true)).toBe(MODO_BASE_PREPROD);
    expect(modoBase(null, { prod: "https://x.test/merchants/" })).toBe("https://x.test/merchants");
    expect(modoBase(true, { prod: "https://x.test" })).toBe(MODO_BASE_PREPROD);
  });

  it("credenciales: keys nuevas o históricas; sin alguna → null", () => {
    expect(modoCredentials({ username: "u", password: "p", store_id: "s1" })).toEqual({
      username: "u",
      password: "p",
      storeId: "s1",
    });
    expect(modoCredentials({ client_id: "u", client_secret: "p" })).toEqual({ username: "u", password: "p", storeId: null });
    expect(modoCredentials({ username: "u" })).toBeNull();
    expect(modoCredentials(null)).toBeNull();
  });

  it("buildTokenRequest = POST /middleman/token {username, password}", () => {
    const r = buildTokenRequest(MODO_BASE_PROD, { username: "u", password: "p" });
    expect(r.url).toBe(`${MODO_BASE_PROD}/middleman/token`);
    expect(r.method).toBe("POST");
    expect(JSON.parse(r.body!)).toEqual({ username: "u", password: "p" });
  });

  it("buildPaymentIntention con el body del SDK", () => {
    expect(buildPaymentIntention({ intentId: INTENT, amount: 1499.999, title: "Venta", storeId: "s1" })).toEqual({
      productName: "Venta",
      price: 1500,
      quantity: 1,
      terminalId: "123",
      storeId: "s1",
      externalIntentionId: INTENT,
      currency: "ARS",
    });
    expect(buildPaymentIntention({ intentId: INTENT, amount: 10 })).not.toHaveProperty("storeId");
  });

  it("parseCreatedIntention: CREATED + deeplink; sin checkout o sin CREATED → error", () => {
    const c = parseCreatedIntention(fx("intention-created").payload);
    expect(c.ok && c.intention.initPoint).toMatch(/^https:\/\//);
    expect(parseCreatedIntention({ status: "CREATED", id: "x" })).toEqual({ ok: false, error: "no_checkout" });
    expect(parseCreatedIntention({ status: "ERROR", id: "x", qr: "q" })).toEqual({ ok: false, error: "not_created" });
  });

  it("parseTokenResponse: vence con el exp del JWT, techo de 10 min", () => {
    const now = Date.parse("2026-12-29T10:00:00Z");
    const t = parseTokenResponse(fx("token").payload, now);
    expect(t?.token.split(".")).toHaveLength(3);
    expect(t?.expiresAt).toBe(now + MODO_TOKEN_TTL_MS); // exp lejano → techo
    const soon = Math.floor(now / 1000) + 120; // vence en 2 min
    const jwt = `x.${Buffer.from(JSON.stringify({ exp: soon })).toString("base64url")}.y`;
    expect(parseTokenResponse({ accessToken: jwt }, now)?.expiresAt).toBe(soon * 1000 - 60_000);
    expect(parseTokenResponse({ accessToken: "Bearer abc" }, now)?.token).toBe("abc");
    expect(parseTokenResponse({}, now)).toBeNull();
  });

  it("parseNotification: dialecto del SDK", () => {
    expect(parseNotification(fx("notification-accepted").payload)).toEqual({
      id: "b8f1c2d3-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      externalIntentionId: INTENT,
      status: "ACCEPTED",
    });
    expect(parseNotification("x")).toBeNull();
  });
});

describe("PAY-02 · cliente compartido (token cacheado)", () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  function fakeApi(opts: { getStatus?: number } = {}) {
    const calls: { url: string; method: string; auth?: string }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      const h = (init.headers ?? {}) as Record<string, string>;
      calls.push({ url, method: String(init.method), auth: h.Authorization });
      if (url.endsWith("/middleman/token")) return json(200, { accessToken: "tok" });
      if (url.includes("/ecommerce/payment-intention/")) return json(opts.getStatus ?? 200, { status: "CREATED" });
      return json(404, {});
    };
    return { fetch, calls };
  }
  const creds = { username: "u", password: "p", storeId: null };

  it("reusa el token entre llamadas y lo manda como Bearer", async () => {
    const api = fakeApi();
    const cache = new Map();
    const c = createModoClient(MODO_BASE_PREPROD, creds, { fetch: api.fetch, cache });
    await c.getIntention("pi-1");
    await createModoClient(MODO_BASE_PREPROD, creds, { fetch: api.fetch, cache }).getIntention("pi-1");
    expect(api.calls.map((x) => x.url)).toEqual([
      `${MODO_BASE_PREPROD}/middleman/token`,
      `${MODO_BASE_PREPROD}/ecommerce/payment-intention/pi-1`,
      `${MODO_BASE_PREPROD}/ecommerce/payment-intention/pi-1`,
    ]);
    expect(api.calls[1]?.auth).toBe("Bearer tok");
  });

  it("un 401 de MODO invalida el token cacheado", async () => {
    const api = fakeApi({ getStatus: 401 });
    const cache = new Map();
    const c = createModoClient(MODO_BASE_PROD, creds, { fetch: api.fetch, cache });
    expect((await c.getIntention("pi-1")).status).toBe(401);
    expect(cache.size).toBe(0);
  });

  it("token rechazado o red caída → ModoApiError", async () => {
    const reject = createModoClient(MODO_BASE_PROD, creds, {
      fetch: async () => json(401, { error: "bad" }),
      cache: new Map(),
    });
    await expect(reject.token()).rejects.toMatchObject({ kind: "http", status: 401 });
    const down = createModoClient(MODO_BASE_PROD, creds, {
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
      cache: new Map(),
    });
    await expect(down.token()).rejects.toBeInstanceOf(ModoApiError);
  });
});
