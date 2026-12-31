// @vitest-environment node
// OPS-24: nave_webhook con una base en memoria y la API de Nave falsa. El
// handler vive en supabase/functions/_shared/naveWebhookHandler.ts; la Edge
// sólo aplica el límite por IP y arma las dependencias reales.
//
// Reales: parseNotification / resolvePaymentCheckUrl (_shared/nave.ts) y
// verifyAndApply / syncIntent / INTENT_COLS / channelOf (_shared/nave_server.ts,
// con evaluatePayment y las transiciones condicionales + auditoría) e
// intentSecretScope. nave_server.ts importa createClient desde esm.sh: se
// mockea ese módulo (no se usa en el webhook) y se carga con import()
// dinámico, como mpWebhooks.test.ts. Falsos: la base y el cliente HTTP de Nave
// de la conexión (sin token OAuth real).
// Nave no firma sus avisos (URL fija por cuenta, ADR-202): la defensa es la
// re-consulta. "Firma inválida" equivale a un aviso forjado: payment_check_url
// a otro host (anti-SSRF), intent ajeno o pago inexistente (404).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleNaveWebhook, type NaveWebhookDeps } from "@/supabase/functions/_shared/naveWebhookHandler";
import { intentSecretScope } from "@/supabase/functions/_shared/paymentSecrets";
import paymentApproved from "@/tests/fixtures/webhooks/nave/payment-approved.json";
import paymentRejected from "@/tests/fixtures/webhooks/nave/payment-rejected.json";
import paymentAmountMismatch from "@/tests/fixtures/webhooks/nave/payment-amount-mismatch.json";
import paymentRequestDisabled from "@/tests/fixtures/webhooks/nave/payment-request-disabled.json";
import { createFakeDb, createFakeFetch, createWh, forbidGlobalFetch, jsonResponse, post, type Row } from "./webhookTestKit";

vi.mock("https://esm.sh/@supabase/supabase-js@2.47.10", () => ({
  createClient: () => {
    throw new Error("createClient no se usa en los tests de nave_webhook");
  },
}));

type AnyFn = (...args: never[]) => Promise<object>;
let real: {
  verifyAndApply: AnyFn;
  syncIntent: AnyFn;
  INTENT_COLS: string;
  channelOf: (providerKey: string) => "qr" | "point";
};
beforeAll(async () => {
  const path = "../../supabase/functions/_shared/nave_server.ts";
  real = await import(/* @vite-ignore */ path);
});

const TENANT = "11111111-2222-4333-8444-555555555555";
const HOOK = "https://proyecto.supabase.co/functions/v1/nave_webhook";
const SANDBOX_QR = "https://api-sandbox.ranty.io";

type Conn = { env: "sandbox" | "prod"; client: { request: (method: string, url: string) => Promise<Response> } };

type IntentFixture = { intent: { id: string; amount: number; preference_id: string; provider_key: string } };

const intentRow = (fx: IntentFixture, over: Row = {}): Row => ({
  id: fx.intent.id,
  tenant_id: TENANT,
  provider_key: fx.intent.provider_key,
  status: "pending",
  amount: fx.intent.amount,
  preference_id: fx.intent.preference_id,
  mp_payment_id: null,
  secret_store_id: null,
  ...over,
});

function setup(opts: { rows: Row[]; nave?: [string, Response | Error][]; conn?: boolean }) {
  const fake = createFakeDb({ mp_payment_intents: opts.rows, audit_logs: [] });
  const api = createFakeFetch(opts.nave ?? []);
  const conn: Conn = {
    env: "sandbox",
    client: { request: (method, url) => api.fetch(url, { method }) },
  };
  const deps: NaveWebhookDeps<Conn> = {
    db: () => fake.db,
    intentColumns: real.INTENT_COLS,
    channelOf: real.channelOf,
    secretScope: (db, id) => intentSecretScope(db, id),
    loadConnection: async () => (opts.conn === false ? null : conn),
    syncIntent: (db, c, row, source) => (real.syncIntent as unknown as NaveWebhookDeps<Conn>["syncIntent"])(db, c, row, source),
    verifyAndApply: (db, c, row, url, source) =>
      (real.verifyAndApply as unknown as NaveWebhookDeps<Conn>["verifyAndApply"])(db, c, row, url, source),
  };
  const { wh, log } = createWh();
  return { ...fake, api, wh, log, run: (req: Request) => handleNaveWebhook(req, wh, deps) };
}

const paymentUrl = (id: string) => `${SANDBOX_QR}/integrations/payments/${id}`;
const PAY_ID = paymentApproved.request.body.payment_id!;

let restoreFetch: () => void;
beforeEach(() => {
  restoreFetch = forbidGlobalFetch();
});
afterEach(() => restoreFetch());

describe("nave_webhook · retorno y payloads descartables", () => {
  it("GET → pantalla neutra (no confirma el pago); otro método → 405", async () => {
    const s = setup({ rows: [] });
    const res = await s.run(new Request(`${HOOK}?view=return`));
    expect(await res.text()).toContain("<h1>Listo</h1>");
    expect((await s.run(new Request(HOOK, { method: "PUT" }))).status).toBe(405);
  });

  it("cuerpo no-JSON, sin external_payment_id uuid o de un intent desconocido → 200 sin consultar", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)] });
    expect((await s.run(post(HOOK, "no-json"))).status).toBe(200);
    await s.run(post(HOOK, { ...paymentApproved.request.body, external_payment_id: "no-es-uuid" }));
    await s.run(post(HOOK, { ...paymentApproved.request.body, external_payment_id: "99999999-8888-4777-8666-555555555555" }));
    expect(s.api.calls).toHaveLength(0);
    expect(s.writes).toHaveLength(0);
  });

  it("intent de otro proveedor (no nave / nave_point) → 200 sin consultar", async () => {
    const s = setup({ rows: [intentRow(paymentApproved, { provider_key: "getnet" })] });
    await s.run(post(HOOK, paymentApproved.request.body));
    expect(s.api.calls).toHaveLength(0);
  });
});

describe("nave_webhook · acreditación", () => {
  it("aprobado: re-consulta el pago en el host Nave del ambiente, acredita y audita", async () => {
    const s = setup({
      rows: [intentRow(paymentApproved)],
      nave: [[paymentUrl(PAY_ID), jsonResponse(paymentApproved.naveResponse)]],
    });
    const res = await s.run(post(HOOK, paymentApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.api.calls.map((c) => [c.init.method, c.url])).toEqual([["GET", paymentUrl(PAY_ID)]]);
    expect(s.tables.mp_payment_intents![0]).toMatchObject({ status: "approved", mp_payment_id: PAY_ID });
    expect(s.tables.audit_logs).toHaveLength(1);
    expect(s.tables.audit_logs![0]).toMatchObject({
      tenant_id: TENANT,
      action: "nave_payment_approved",
      after_data: { source: "webhook", payment_id: PAY_ID, previous_status: "pending" },
    });
    expect(s.log).toMatchObject({ tenant: TENANT, done: true, fails: [] });
  });

  it("reentrega del mismo aviso: vuelve a verificar pero no duplica la acreditación ni la auditoría", async () => {
    const s = setup({
      rows: [intentRow(paymentApproved)],
      nave: [[paymentUrl(PAY_ID), jsonResponse(paymentApproved.naveResponse)]],
    });
    await s.run(post(HOOK, paymentApproved.request.body));
    const res = await s.run(post(HOOK, paymentApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.updates().map((u) => u.affected)).toEqual([1, 0]);
    expect(s.tables.audit_logs).toHaveLength(1);
  });

  it("rechazado → rejected + auditoría nave_payment_rejected", async () => {
    const s = setup({
      rows: [intentRow(paymentRejected)],
      nave: [[paymentUrl(PAY_ID), jsonResponse(paymentRejected.naveResponse)]],
    });
    await s.run(post(HOOK, paymentRejected.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("rejected");
    expect(s.tables.audit_logs![0]!.action).toBe("nave_payment_rejected");
  });

  it("monto distinto: Nave dice APPROVED pero queda rejected + nave_payment_mismatch", async () => {
    const s = setup({
      rows: [intentRow(paymentAmountMismatch)],
      nave: [[paymentUrl(PAY_ID), jsonResponse(paymentAmountMismatch.naveResponse)]],
    });
    await s.run(post(HOOK, paymentAmountMismatch.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("rejected");
    expect(s.tables.audit_logs![0]).toMatchObject({ action: "nave_payment_mismatch", after_data: { paid_amount: 10000 } });
  });

  it("baja de la payment_request (DISABLED) → re-consulta y cancela el intent pendiente", async () => {
    const pr = paymentRequestDisabled.intent.preference_id;
    const s = setup({
      rows: [intentRow(paymentRequestDisabled)],
      nave: [[`${SANDBOX_QR}/integrations/payment_requests/${pr}`, jsonResponse(paymentRequestDisabled.naveResponse)]],
    });
    const res = await s.run(post(HOOK, paymentRequestDisabled.request.body));
    expect(res.status).toBe(200);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("cancelled");
    expect(s.tables.audit_logs![0]!.action).toBe("nave_payment_request_cancelled");
  });

  it("PAY-26: un pago aprobado sobre un intent vencido por el barrido se acredita", async () => {
    const s = setup({
      rows: [intentRow(paymentApproved, { status: "expired" })],
      nave: [[paymentUrl(PAY_ID), jsonResponse(paymentApproved.naveResponse)]],
    });
    await s.run(post(HOOK, paymentApproved.request.body));
    expect(s.tables.mp_payment_intents![0]).toMatchObject({ status: "approved", mp_payment_id: PAY_ID });
    expect(s.tables.audit_logs![0]).toMatchObject({
      action: "nave_payment_approved",
      after_data: { previous_status: "expired" },
    });
  });

  it("PAY-26: aviso de la payment_request con pago aprobado sobre un intent vencido → syncIntent lo acredita", async () => {
    const pr = paymentApproved.intent.preference_id;
    const s = setup({
      rows: [intentRow(paymentApproved, { status: "expired" })],
      nave: [
        [
          `${SANDBOX_QR}/integrations/payment_requests/${pr}`,
          jsonResponse({ id: pr, status: "SUCCESS_PROCESSED", payment_attempts: { payments: [{ payment_id: PAY_ID, status: "APPROVED" }] } }),
        ],
        [paymentUrl(PAY_ID), jsonResponse(paymentApproved.naveResponse)],
      ],
    });
    const res = await s.run(post(HOOK, { payment_request_id: pr, status: "SUCCESS_PROCESSED", external_payment_id: paymentApproved.intent.id }));
    expect(res.status).toBe(200);
    expect(s.tables.mp_payment_intents![0]).toMatchObject({ status: "approved", mp_payment_id: PAY_ID });
    expect(s.tables.audit_logs).toHaveLength(1);
  });

  it("PAY-26: la baja de la payment_request no cambia un intent vencido", async () => {
    const pr = paymentRequestDisabled.intent.preference_id;
    const s = setup({
      rows: [intentRow(paymentRequestDisabled, { status: "expired" })],
      nave: [[`${SANDBOX_QR}/integrations/payment_requests/${pr}`, jsonResponse(paymentRequestDisabled.naveResponse)]],
    });
    await s.run(post(HOOK, paymentRequestDisabled.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("expired");
    expect(s.tables.audit_logs).toHaveLength(0);
  });

  it("baja de una payment_request ajena → 200 sin consultar", async () => {
    const s = setup({ rows: [intentRow(paymentRequestDisabled)] });
    await s.run(post(HOOK, { ...paymentRequestDisabled.request.body, payment_request_id: "otra-pr" }));
    expect(s.api.calls).toHaveLength(0);
    expect(s.writes).toHaveLength(0);
  });
});

describe("nave_webhook · avisos forjados (anti-SSRF) y errores", () => {
  it("payment_check_url a otro host → consulta igual la base confiable de Nave, nunca la URL del cuerpo", async () => {
    const s = setup({
      rows: [intentRow(paymentApproved)],
      nave: [[paymentUrl(PAY_ID), jsonResponse(paymentApproved.naveResponse)]],
    });
    await s.run(post(HOOK, { ...paymentApproved.request.body, payment_check_url: `https://evil.example/integrations/payments/${PAY_ID}` }));
    expect(s.api.calls.map((c) => c.url)).toEqual([paymentUrl(PAY_ID)]);
  });

  it("payment_id inseguro para un path → 200 sin consultar", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)] });
    await s.run(post(HOOK, { ...paymentApproved.request.body, payment_id: "../../admin" }));
    expect(s.api.calls).toHaveLength(0);
  });

  it("pago inexistente para el comercio (404) → 200 descartado, sin escribir", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], nave: [[paymentUrl(PAY_ID), jsonResponse({}, 404)]] });
    const res = await s.run(post(HOOK, paymentApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.writes).toHaveLength(0);
    expect(s.log.fails).toEqual([]);
  });

  it("Nave 500 al verificar → 503 para que Nave reintente, sin escribir", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], nave: [[paymentUrl(PAY_ID), jsonResponse({}, 500)]] });
    const res = await s.run(post(HOOK, paymentApproved.request.body));
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("retry");
    expect(s.writes).toHaveLength(0);
    expect(s.log.fails).toEqual(["Nave: error 500 al verificar el pago"]);
  });

  it("red / auth de Nave caída → 503", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], nave: [[paymentUrl(PAY_ID), new Error("ECONNRESET")]] });
    const res = await s.run(post(HOOK, paymentApproved.request.body));
    expect(res.status).toBe(503);
    expect(s.log.fails).toEqual(["ECONNRESET"]);
  });

  it("Nave 500 al sincronizar una baja → 503", async () => {
    const pr = paymentRequestDisabled.intent.preference_id;
    const s = setup({
      rows: [intentRow(paymentRequestDisabled)],
      nave: [[`${SANDBOX_QR}/integrations/payment_requests/${pr}`, jsonResponse({}, 500)]],
    });
    const res = await s.run(post(HOOK, paymentRequestDisabled.request.body));
    expect(res.status).toBe(503);
    expect(s.log.fails).toEqual(["Nave: error nave_error al sincronizar"]);
  });

  it("sin conexión de Nave → 200 registrado como error", async () => {
    const s = setup({ rows: [intentRow(paymentApproved)], conn: false });
    const res = await s.run(post(HOOK, paymentApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.log.fails).toEqual(["sin conexión de Nave"]);
  });
});
