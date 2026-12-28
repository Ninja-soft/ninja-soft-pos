// @vitest-environment node
// OPS-24: payway_webhook con una base en memoria y la API de Payway falsa. El
// handler vive en supabase/functions/_shared/paywayWebhookHandler.ts; la Edge
// sólo aplica el límite por IP y arma las dependencias reales.
//
// Reales: decidePaymentStatus / paywayV2Base (_shared/payway.ts) e
// intentSecretScope. Falsos: la base, la apikey (loadProviderSecret) y la red.
// Payway no firma sus notificaciones (URL fija por cuenta, ADR-202): la
// defensa es re-verificar el pago con la apikey privada. "Firma inválida"
// equivale acá a un aviso forjado: id inexistente (404) o de otra operación.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handlePaywayWebhook, type PaywayWebhookDeps } from "@/supabase/functions/_shared/paywayWebhookHandler";
import { PAYWAY_V2 } from "@/supabase/functions/_shared/payway";
import { intentSecretScope } from "@/supabase/functions/_shared/paymentSecrets";
import paymentApproved from "@/tests/fixtures/webhooks/payway/payment-approved.json";
import paymentRejected from "@/tests/fixtures/webhooks/payway/payment-rejected.json";
import paymentAmountMismatch from "@/tests/fixtures/webhooks/payway/payment-amount-mismatch.json";
import paymentOtherSite from "@/tests/fixtures/webhooks/payway/payment-other-site-transaction.json";
import {
  createFakeDb,
  createFakeFetch,
  createWh,
  type Fault,
  forbidGlobalFetch,
  hangUntilAbort,
  jsonResponse,
  post,
  type Reply,
  type Row,
  sequence,
} from "./webhookTestKit";

const TENANT = "11111111-2222-4333-8444-555555555555";
const HOOK = "https://proyecto.supabase.co/functions/v1/payway_webhook";
const NOW = Date.parse("2027-01-05T12:00:00Z");
const RECENT = "2027-01-05T11:00:00Z";

type Fixture = typeof paymentApproved;

const intentRow = (fx: Fixture, over: Row = {}): Row => ({
  id: fx.intent.id,
  tenant_id: TENANT,
  provider_key: "payway",
  status: "pending",
  amount: fx.intent.amount,
  created_at: RECENT,
  mp_payment_id: null,
  secret_store_id: null,
  ...over,
});

function setup(opts: { rows: Row[]; payway?: Reply; apikey?: boolean; sandbox?: boolean; faults?: Fault[] }) {
  const fake = createFakeDb(
    {
      mp_payment_intents: opts.rows,
      tenant_payment_methods: [{ tenant_id: TENANT, provider_key: "payway", sandbox: opts.sandbox ?? false }],
    },
    { faults: opts.faults },
  );
  const api = createFakeFetch([
    [PAYWAY_V2.prod, opts.payway ?? jsonResponse({ error_type: "not_found_error" }, 404)],
    [PAYWAY_V2.sandbox, opts.payway ?? jsonResponse({ error_type: "not_found_error" }, 404)],
  ]);
  const deps: PaywayWebhookDeps = {
    db: () => fake.db,
    secretScope: (db, id) => intentSecretScope(db, id),
    loadProviderSecret: async () =>
      opts.apikey === false ? null : { secrets: { private_apikey: "pk-privada" }, scopeStoreId: null, rowId: "r" },
    fetch: api.fetch,
    now: () => NOW,
    timeoutMs: 50,
  };
  const { wh, log } = createWh();
  return { ...fake, api, wh, log, run: (req: Request) => handlePaywayWebhook(req, wh, deps) };
}

const hookUrl = (fx: Fixture) => `${HOOK}?${fx.request.query}`;

let restoreFetch: () => void;
beforeEach(() => {
  restoreFetch = forbidGlobalFetch();
});
afterEach(() => restoreFetch());

describe("payway_webhook · retorno, método y correlación", () => {
  it("GET ?view=cancel / success devuelven la pantalla neutra; otro método → 405", async () => {
    const s = setup({ rows: [] });
    expect(await (await s.run(new Request(`${HOOK}?view=cancel`))).text()).toContain("Pago cancelado");
    expect(await (await s.run(new Request(`${HOOK}?view=success`))).text()).toContain("¡Listo!");
    expect((await s.run(new Request(HOOK, { method: "DELETE" }))).status).toBe(405);
    expect(s.api.calls).toHaveLength(0);
  });

  it("sin ?i válido (o con el UUID entero) → 200 sin consultar", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], payway: jsonResponse(paymentApproved.paywayResponse) });
    expect((await s.run(post(HOOK, paymentApproved.request.body))).status).toBe(200);
    await s.run(post(`${HOOK}?i=${paymentApproved.intent.id}`, paymentApproved.request.body));
    expect(s.api.calls).toHaveLength(0);
    expect(s.writes).toHaveLength(0);
  });

  it("prefijo ambiguo (dos intents pendientes) o intent de más de 48 h → no acredita", async () => {
    const twin = intentRow(paymentApproved, { id: `${paymentApproved.intent.id.slice(0, 14)}aaaa-bbbb-cccccccccccc` });
    const ambiguous = setup({ rows: [intentRow(paymentApproved), twin], payway: jsonResponse(paymentApproved.paywayResponse) });
    await ambiguous.run(post(hookUrl(paymentApproved), paymentApproved.request.body));
    const old = setup({
      rows: [intentRow(paymentApproved, { created_at: "2027-01-03T11:00:00Z" })],
      payway: jsonResponse(paymentApproved.paywayResponse),
    });
    await old.run(post(hookUrl(paymentApproved), paymentApproved.request.body));
    expect(ambiguous.api.calls.length + old.api.calls.length).toBe(0);
    expect(ambiguous.writes.length + old.writes.length).toBe(0);
  });
});

describe("payway_webhook · acreditación", () => {
  it("aprobado: re-verifica GET /payments/{id} con la apikey privada y acredita", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], payway: jsonResponse(paymentApproved.paywayResponse) });
    const res = await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(s.api.calls).toHaveLength(1);
    expect(s.api.calls[0]!.url).toBe(`${PAYWAY_V2.prod}/payments/98765432`);
    expect(s.api.calls[0]!.init.headers).toEqual({ apikey: "pk-privada" });
    expect(s.tables.mp_payment_intents![0]).toMatchObject({ status: "approved", mp_payment_id: "98765432" });
    expect(s.log).toMatchObject({ tenant: TENANT, done: true, fails: [] });
  });

  it("sandbox del medio → consulta la API de developers", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], payway: jsonResponse(paymentApproved.paywayResponse), sandbox: true });
    await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body));
    expect(s.api.calls[0]!.url).toBe(`${PAYWAY_V2.sandbox}/payments/98765432`);
  });

  it("reentrega de un aviso ya acreditado: idempotente (el intent ya no está pendiente)", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], payway: jsonResponse(paymentApproved.paywayResponse) });
    await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body));
    const res = await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.api.calls).toHaveLength(1);
    expect(s.updates()).toHaveLength(1);
  });

  it("rechazado → rejected", async () => {
    const s = setup({ rows: [intentRow(paymentRejected)], payway: jsonResponse(paymentRejected.paywayResponse) });
    await s.run(post(hookUrl(paymentRejected), paymentRejected.request.body));
    expect(s.tables.mp_payment_intents![0]).toMatchObject({ status: "rejected", mp_payment_id: "98765432" });
  });

  it("monto distinto: Payway dice approved pero queda rejected", async () => {
    const s = setup({ rows: [intentRow(paymentAmountMismatch)], payway: jsonResponse(paymentAmountMismatch.paywayResponse) });
    await s.run(post(hookUrl(paymentAmountMismatch), paymentAmountMismatch.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("rejected");
  });

  it("pago en revisión: guarda sólo el id para que el poll del POS lo re-verifique", async () => {
    const review = { ...paymentApproved.paywayResponse, status: "review" };
    const s = setup({ rows: [intentRow(paymentApproved)], payway: jsonResponse(review) });
    await s.run(post(hookUrl(paymentApproved), { payments: [{ id: "98765432" }] }));
    expect(s.updates()[0]!.values).toEqual({ mp_payment_id: "98765432" });
    expect(s.tables.mp_payment_intents![0]!.status).toBe("pending");
  });
});

describe("payway_webhook · avisos forjados y errores: 503 en lo transitorio, 200 en lo permanente (PAY-29)", () => {
  it("pago de otra operación (site_transaction_id ≠ intent) → se ignora sin escribir", async () => {
    const s = setup({ rows: [intentRow(paymentOtherSite)], payway: jsonResponse(paymentOtherSite.paywayResponse) });
    await s.run(post(hookUrl(paymentOtherSite), paymentOtherSite.request.body));
    expect(s.api.calls).toHaveLength(1);
    expect(s.writes).toHaveLength(0);
    expect(s.log.done).toBe(false);
  });

  it("id inexistente en Payway (404) → error registrado, sin escribir", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)] });
    await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body));
    expect(s.writes).toHaveLength(0);
    expect(s.log.fails).toEqual(["Payway respondió 404 al consultar el pago"]);
  });

  it("cuerpo sin id de pago (o no-JSON) → 200 sin consultar", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], payway: jsonResponse(paymentApproved.paywayResponse) });
    await s.run(post(hookUrl(paymentApproved), { status: "approved" }));
    await s.run(post(hookUrl(paymentApproved), "no-json"));
    expect(s.api.calls).toHaveLength(0);
  });

  const expectRetry = async (res: Response) => {
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.text()).toBe("retry");
  };

  it("Payway caído (red) → 503 para que reintente, sin escribir", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], payway: new Error("ETIMEDOUT") });
    await expectRetry(await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body)));
    expect(s.writes).toHaveLength(0);
    expect(s.log.fails).toEqual(["Payway no respondió"]);
  });

  it("Payway 5xx / 429 → 503; colgado → vence el tope → 503", async () => {
    for (const payway of [new Response("err", { status: 500 }), new Response("lim", { status: 429 }), hangUntilAbort]) {
      const s = setup({ rows: [intentRow(paymentApproved)], payway });
      await expectRetry(await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body)));
      expect(s.writes).toHaveLength(0);
    }
  });

  it("apikey rechazada (401) es permanente → 200", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], payway: jsonResponse({ error_type: "authentication_error" }, 401) });
    const res = await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.log.fails).toEqual(["Payway respondió 401 al consultar el pago"]);
  });

  it("reintento después de un 503: acredita una vez y la reentrega posterior no re-aplica", async () => {
    const s = setup({
      rows: [intentRow(paymentApproved)],
      payway: sequence(new Response("err", { status: 503 }), jsonResponse(paymentApproved.paywayResponse)),
    });
    expect((await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body))).status).toBe(503);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("pending");
    expect((await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body))).status).toBe(200);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
    expect((await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body))).status).toBe(200);
    expect(s.api.calls).toHaveLength(2); // ya no está pendiente: no re-consulta
    expect(s.updates()).toHaveLength(1);
  });

  it("base caída al leer el intent, el ambiente del medio o al escribir → 503", async () => {
    const faults: Fault[] = [
      { table: "mp_payment_intents", op: "select", message: "db caída" },
      { table: "tenant_payment_methods", op: "select", message: "db caída" },
      { table: "mp_payment_intents", op: "update", message: "db caída" },
    ];
    for (const fault of faults) {
      const s = setup({
        rows: [intentRow(paymentApproved)],
        payway: jsonResponse(paymentApproved.paywayResponse),
        faults: [fault],
      });
      await expectRetry(await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body)));
      expect(s.log.fails).toEqual(["db caída"]);
    }
  });

  it("sin apikey privada → 200 sin consultar", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], apikey: false });
    await s.run(post(hookUrl(paymentApproved), paymentApproved.request.body));
    expect(s.api.calls).toHaveLength(0);
    expect(s.log.fails).toEqual(["sin apikey privada de Payway"]);
  });
});
