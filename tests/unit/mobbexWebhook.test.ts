// @vitest-environment node
// OPS-24: mobbex_webhook con una base en memoria y la API de Mobbex falsa. El
// handler vive en supabase/functions/_shared/mobbexWebhookHandler.ts; la Edge
// sólo aplica el límite por IP y arma las dependencias reales.
//
// Reales: decideMobbex / operationLookupUrls / unwrapOperation /
// pickOperationFromList (_shared/mobbex.ts), checkHookToken (SEC-30, con una
// clave fija) e intentSecretScope. Falsos: la base, las credenciales
// (loadProviderSecret) y la red. Mobbex no firma sus avisos: la "firma" es el
// token `t` de la URL del webhook del checkout.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleMobbexWebhook, type MobbexWebhookDeps } from "@/supabase/functions/_shared/mobbexWebhookHandler";
import { MOBBEX_API } from "@/supabase/functions/_shared/mobbex";
import { signHookToken } from "@/supabase/functions/_shared/hookToken";
import { intentSecretScope } from "@/supabase/functions/_shared/paymentSecrets";
import operationApproved from "@/tests/fixtures/webhooks/mobbex/operation-approved.json";
import operationRejected from "@/tests/fixtures/webhooks/mobbex/operation-rejected.json";
import operationAmountMismatch from "@/tests/fixtures/webhooks/mobbex/operation-amount-mismatch.json";
import checkoutExpired from "@/tests/fixtures/webhooks/mobbex/checkout-expired.json";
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
const HOOK = "https://proyecto.supabase.co/functions/v1/mobbex_webhook";
const SECRET = new TextEncoder().encode("secreto-de-prueba-ops24");
const NEW = "2027-01-05T10:00:00Z";
const OLD = "2026-12-20T10:00:00Z";
const INTENT = operationApproved.intent.id;
const OP_URL = `${MOBBEX_API}/p/operations/op_3kQ9z7Wm`;
const LIST_URL = `${MOBBEX_API}/p/entity/operations?page=0&limit=20&reference=${INTENT}`;

const intentRow = (over: Row = {}): Row => ({
  id: INTENT,
  tenant_id: TENANT,
  provider_key: "mobbex",
  status: "pending",
  amount: operationApproved.intent.amount,
  created_at: NEW,
  mp_payment_id: null,
  secret_store_id: null,
  ...over,
});

function setup(opts: { rows: Row[]; mobbex?: [string, Reply][]; creds?: boolean; throwOnSelect?: boolean; faults?: Fault[] }) {
  const fake = createFakeDb(
    { mp_payment_intents: opts.rows },
    {
      faults: [
        ...(opts.throwOnSelect ? [{ table: "mp_payment_intents", op: "select" as const, message: "db caída" }] : []),
        ...(opts.faults ?? []),
      ],
    },
  );
  const api = createFakeFetch(opts.mobbex ?? []);
  const errors: unknown[][] = [];
  const deps: MobbexWebhookDeps = {
    db: () => fake.db,
    hookSecret: SECRET,
    secretScope: (db, id) => intentSecretScope(db, id),
    loadProviderSecret: async () =>
      opts.creds === false ? null : { secrets: { api_key: "ak", access_token: "at" }, scopeStoreId: null, rowId: "r" },
    fetch: api.fetch,
    log: { error: (...args: unknown[]) => errors.push(args) },
    timeoutMs: 50,
  };
  const { wh, log } = createWh();
  return { ...fake, api, wh, log, errors, run: (req: Request) => handleMobbexWebhook(req, wh, deps) };
}

const signedUrl = async () => `${HOOK}?intent=${INTENT}&t=${await signHookToken(INTENT, SECRET)}`;

let restoreFetch: () => void;
beforeEach(() => {
  restoreFetch = forbidGlobalFetch();
});
afterEach(() => restoreFetch());

describe("mobbex_webhook · entrada y token `t` (SEC-30)", () => {
  it("sin ?intent, GET o cuerpo no-JSON → 200 {ok:true} sin tocar la base", async () => {
    const s = setup({ rows: [intentRow()] });
    const res = await s.run(post(HOOK, operationApproved.request.body));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await s.run(new Request(`${HOOK}?intent=${INTENT}`));
    await s.run(post(await signedUrl(), "no-json"));
    expect(s.api.calls).toHaveLength(0);
    expect(s.writes).toHaveLength(0);
  });

  it("sin token en un intent nuevo → bad_token, sin re-consultar ni escribir", async () => {
    const s = setup({ rows: [intentRow()], mobbex: [[OP_URL, jsonResponse(operationApproved.mobbexResponse)]] });
    await s.run(post(`${HOOK}?intent=${INTENT}`, operationApproved.request.body));
    expect(s.log.notes).toEqual(["bad_token"]);
    expect(s.api.calls).toHaveLength(0);
    expect(s.writes).toHaveLength(0);
  });

  it("token falso → bad_token; intent viejo sin token → legacy y se procesa", async () => {
    const forged = setup({ rows: [intentRow({ created_at: OLD })] });
    await forged.run(post(`${HOOK}?intent=${INTENT}&t=${"A".repeat(22)}`, operationApproved.request.body));
    expect(forged.log.notes).toEqual(["bad_token"]);
    const legacy = setup({ rows: [intentRow({ created_at: OLD })], mobbex: [[OP_URL, jsonResponse(operationApproved.mobbexResponse)]] });
    await legacy.run(post(`${HOOK}?intent=${INTENT}`, operationApproved.request.body));
    expect(legacy.log.notes).toEqual(["legacy_no_token"]);
    expect(legacy.tables.mp_payment_intents![0]!.status).toBe("approved");
  });
});

describe("mobbex_webhook · acreditación", () => {
  it("aprobado: re-consulta la operación con las credenciales del comercio y acredita", async () => {
    const s = setup({ rows: [intentRow()], mobbex: [[OP_URL, jsonResponse(operationApproved.mobbexResponse)]] });
    const res = await s.run(post(await signedUrl(), operationApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.api.calls.map((c) => c.url)).toEqual([OP_URL]);
    expect(s.api.calls[0]!.init.headers).toEqual({ "x-api-key": "ak", "x-access-token": "at", Accept: "application/json" });
    expect(s.tables.mp_payment_intents![0]).toMatchObject({ status: "approved", mp_payment_id: "op_3kQ9z7Wm" });
    expect(s.log).toMatchObject({ tenant: TENANT, done: true, fails: [], notes: [] });
  });

  it("reentrega de un aviso ya acreditado: idempotente (no re-consulta ni escribe)", async () => {
    const s = setup({ rows: [intentRow()], mobbex: [[OP_URL, jsonResponse(operationApproved.mobbexResponse)]] });
    const url = await signedUrl();
    await s.run(post(url, operationApproved.request.body));
    await s.run(post(url, operationApproved.request.body));
    expect(s.api.calls).toHaveLength(1);
    expect(s.updates()).toHaveLength(1);
  });

  it("approved gana sobre un intent cancelado (plata cobrada, queda para conciliar)", async () => {
    const s = setup({ rows: [intentRow({ status: "cancelled" })], mobbex: [[OP_URL, jsonResponse(operationApproved.mobbexResponse)]] });
    await s.run(post(await signedUrl(), operationApproved.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
  });

  it("intento rechazado con el checkout abierto → el intent sigue pendiente", async () => {
    const s = setup({ rows: [intentRow()], mobbex: [[OP_URL, jsonResponse(operationRejected.mobbexResponse)]] });
    await s.run(post(await signedUrl(), operationRejected.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("pending");
    expect(s.updates()[0]!.values).toEqual({ status: "pending", mp_payment_id: "op_3kQ9z7Wm" });
  });

  it("checkout:expired sin operación aprobada → rejected (busca por reference)", async () => {
    const s = setup({ rows: [intentRow()], mobbex: [[LIST_URL, jsonResponse(checkoutExpired.mobbexResponse)]] });
    await s.run(post(await signedUrl(), checkoutExpired.request.body));
    expect(s.api.calls.map((c) => c.url)).toEqual([LIST_URL]);
    expect(s.tables.mp_payment_intents![0]).toMatchObject({ status: "rejected", mp_payment_id: null });
  });

  it("monto distinto: Mobbex dice aprobado pero no se toca el intent", async () => {
    const s = setup({ rows: [intentRow()], mobbex: [[OP_URL, jsonResponse(operationAmountMismatch.mobbexResponse)]] });
    await s.run(post(await signedUrl(), operationAmountMismatch.request.body));
    expect(s.writes).toHaveLength(0);
    expect(s.errors[0]![0]).toBe("[mobbex_webhook] amount_mismatch, leaving as is");
    expect(s.log.done).toBe(false);
  });

  it("operación de otro intent (reference distinta) → cae al listado por reference y no acredita", async () => {
    const foreign = JSON.parse(JSON.stringify(operationApproved.mobbexResponse));
    foreign.data.transaction.payment.reference = "otro-intent";
    const s = setup({
      rows: [intentRow()],
      mobbex: [
        [OP_URL, jsonResponse(foreign)],
        [LIST_URL, jsonResponse({ result: true, data: { docs: [] } })],
      ],
    });
    await s.run(post(await signedUrl(), operationApproved.request.body));
    expect(s.api.calls.map((c) => c.url)).toEqual([OP_URL, LIST_URL]);
    expect(s.writes).toHaveLength(0);
  });
});

describe("mobbex_webhook · errores: 503 en lo transitorio, 200 en lo permanente (PAY-29)", () => {
  const expectRetry = async (res: Response) => {
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.json()).toEqual({ ok: false, retry: true });
  };

  it("Mobbex caído (500 / red) → no se puede verificar: 503 para que reintente, sin escribir", async () => {
    const s = setup({
      rows: [intentRow()],
      mobbex: [
        [OP_URL, jsonResponse({}, 500)],
        [LIST_URL, new Error("ECONNRESET")],
      ],
    });
    await expectRetry(await s.run(post(await signedUrl(), operationApproved.request.body)));
    expect(s.writes).toHaveLength(0);
    expect(s.log.fails).toEqual(["Mobbex no respondió al consultar la operación"]);
  });

  it("Mobbex 502 en la operación y el listado vacío → 503 (no se sabe si existe)", async () => {
    const s = setup({
      rows: [intentRow()],
      mobbex: [
        [OP_URL, jsonResponse({}, 502)],
        [LIST_URL, jsonResponse({ result: true, data: { docs: [] } })],
      ],
    });
    await expectRetry(await s.run(post(await signedUrl(), operationApproved.request.body)));
    expect(s.log.fails).toEqual(["Mobbex respondió 502 al consultar la operación"]);
  });

  it("Mobbex colgado: las re-consultas vencen por el tope → 503 sin escribir", async () => {
    const s = setup({ rows: [intentRow()], mobbex: [[MOBBEX_API, hangUntilAbort]] });
    await expectRetry(await s.run(post(await signedUrl(), operationApproved.request.body)));
    expect(s.api.calls.every((c) => c.init.signal instanceof AbortSignal)).toBe(true);
    expect(s.writes).toHaveLength(0);
  });

  it("la operación falla pero el listado la resuelve → acredita (200), sin reintento", async () => {
    const s = setup({
      rows: [intentRow()],
      mobbex: [
        [OP_URL, jsonResponse({}, 503)],
        [LIST_URL, jsonResponse({ result: true, data: { docs: [operationApproved.mobbexResponse.data] } })],
      ],
    });
    const res = await s.run(post(await signedUrl(), operationApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
  });

  it("operación inexistente (Mobbex 200 con result:false / 404) es permanente → 200 sin escribir", async () => {
    const s = setup({
      rows: [intentRow()],
      mobbex: [
        [OP_URL, jsonResponse({ result: false, code: "NOT_FOUND" })],
        [LIST_URL, jsonResponse({}, 404)],
      ],
    });
    const res = await s.run(post(await signedUrl(), operationApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.writes).toHaveLength(0);
    expect(s.errors[0]![0]).toBe("[mobbex_webhook] operation_not_found, leaving as is");
  });

  it("reintento después de un 503: acredita una vez y la reentrega posterior no re-aplica", async () => {
    const s = setup({
      rows: [intentRow()],
      mobbex: [
        [OP_URL, sequence(new Error("ECONNRESET"), jsonResponse(operationApproved.mobbexResponse))],
        [LIST_URL, sequence(new Error("ECONNRESET"), jsonResponse({ result: true, data: { docs: [] } }))],
      ],
    });
    const url = await signedUrl();
    expect((await s.run(post(url, operationApproved.request.body))).status).toBe(503);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("pending");
    expect((await s.run(post(url, operationApproved.request.body))).status).toBe(200);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
    const calls = s.api.calls.length;
    const writes = s.writes.length;
    expect((await s.run(post(url, operationApproved.request.body))).status).toBe(200);
    expect(s.api.calls).toHaveLength(calls); // sale por "ya acreditado" sin re-consultar
    expect(s.writes).toHaveLength(writes);
  });

  it("sin credenciales → 200 registrado como error, sin consultar", async () => {
    const s = setup({ rows: [intentRow()], creds: false });
    expect((await s.run(post(await signedUrl(), operationApproved.request.body))).status).toBe(200);
    expect(s.api.calls).toHaveLength(0);
    expect(s.log.fails).toEqual(["sin credenciales de Mobbex"]);
    expect(s.errors[0]).toEqual(["[mobbex_webhook] no_credentials, leaving pending", { intentId: INTENT }]);
  });

  it("error inesperado (base caída al leer) → 503 y queda como error", async () => {
    const s = setup({ rows: [intentRow()], throwOnSelect: true });
    await expectRetry(await s.run(post(await signedUrl(), operationApproved.request.body)));
    expect(s.log.fails).toEqual(["db caída"]);
    expect(s.errors[0]).toEqual(["[mobbex_webhook] unexpected", "Error: db caída"]);
  });

  it("el cuerpo se corta después de los headers (red / tope) → 503, no se toma como inexistente", async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(new Error("ECONNRESET"));
          },
        }),
        { status: 200 },
      );
    const s = setup({ rows: [intentRow()], mobbex: [[OP_URL, broken], [LIST_URL, broken]] });
    await expectRetry(await s.run(post(await signedUrl(), operationApproved.request.body)));
    expect(s.writes).toHaveLength(0);
  });

  it("checkout:expired con Mobbex caído → 503, nunca rechaza el intent a ciegas", async () => {
    const s = setup({ rows: [intentRow()], mobbex: [[LIST_URL, jsonResponse({}, 503)]] });
    await expectRetry(await s.run(post(await signedUrl(), checkoutExpired.request.body)));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("pending");
    expect(s.writes).toHaveLength(0);
  });

  it("base caída al escribir el estado → 503 (Mobbex reintenta)", async () => {
    const s = setup({
      rows: [intentRow()],
      mobbex: [[OP_URL, jsonResponse(operationApproved.mobbexResponse)]],
      faults: [{ table: "mp_payment_intents", op: "update", message: "db caída" }],
    });
    await expectRetry(await s.run(post(await signedUrl(), operationApproved.request.body)));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("pending");
  });
});
