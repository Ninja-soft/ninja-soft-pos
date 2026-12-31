// @vitest-environment node
// OPS-24: getnet_webhook con una base en memoria y la API de Getnet falsa. El
// handler vive en supabase/functions/_shared/getnetWebhookHandler.ts; la Edge
// sólo aplica el límite por IP y arma las dependencias reales.
//
// Reales: decideFor / fetchGetnetOrderFor (_shared/getnet.ts, con el fetch
// falso), checkHookToken (SEC-30, con una clave fija) e intentSecretScope.
// Falsos: la base, la credencial (loadGetnetSlot) y el token OAuth
// (getnetAuth): su lógica tiene sus propios tests (getnetProfiles.test.ts).
// Getnet no firma sus avisos: la "firma" es el token `t` de la URL por orden.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleGetnetWebhook, type GetnetWebhookDeps } from "@/supabase/functions/_shared/getnetWebhookHandler";
import { GETNET_ORDERS_URL, GETNET_PROFILES } from "@/supabase/functions/_shared/getnet";
import { signHookToken } from "@/supabase/functions/_shared/hookToken";
import { intentSecretScope } from "@/supabase/functions/_shared/paymentSecrets";
import orderApproved from "@/tests/fixtures/webhooks/getnet/order-approved.json";
import orderRejected from "@/tests/fixtures/webhooks/getnet/order-rejected.json";
import orderAmountMismatch from "@/tests/fixtures/webhooks/getnet/order-amount-mismatch.json";
import webcheckoutPaid from "@/tests/fixtures/webhooks/getnet/webcheckout-paid.json";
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
const HOOK = "https://proyecto.supabase.co/functions/v1/getnet_webhook";
const SECRET = new TextEncoder().encode("secreto-de-prueba-ops24");
const NEW = "2027-01-05T10:00:00Z"; // posterior a HOOK_TOKEN_SINCE: exige `t`
const OLD = "2026-12-20T10:00:00Z"; // anterior: sin `t` es legacy
const WEB_CHECKOUT_API = GETNET_PROFILES.global_prod.apiBase;

type Fixture = typeof orderApproved;

const intentRow = (fx: { intent: { id: string; amount: number; preference_id: string } }, over: Row = {}): Row => ({
  id: fx.intent.id,
  tenant_id: TENANT,
  provider_key: "getnet",
  status: "pending",
  amount: fx.intent.amount,
  preference_id: fx.intent.preference_id,
  created_at: NEW,
  mp_payment_id: null,
  secret_store_id: null,
  ...over,
});

function setup(opts: {
  rows: Row[];
  getnet?: Reply;
  profile?: keyof typeof GETNET_PROFILES;
  creds?: boolean;
  authOk?: boolean;
  /** HTTP de los intentos de token cuando authOk es false (0 = red). */
  authAttempts?: number[];
  faults?: Fault[];
}) {
  const fake = createFakeDb({ mp_payment_intents: opts.rows }, { faults: opts.faults });
  const profile = GETNET_PROFILES[opts.profile ?? "geopagos"];
  const api = createFakeFetch([[profile.apiBase, opts.getnet ?? jsonResponse({}, 404)]]);
  const errors: unknown[][] = [];
  const slots: Row[] = [];
  const deps: GetnetWebhookDeps = {
    db: () => fake.db,
    hookSecret: SECRET,
    secretScope: (db, id) => intentSecretScope(db, id),
    loadSlot: async (_db, tenantId, slot, o) => {
      slots.push({ tenantId, slot, ...o });
      if (opts.creds === false) return null;
      return { secrets: { client_id: "cid", client_secret: "csec" }, scopeStoreId: null, rowId: "secret-row" };
    },
    auth: async () =>
      opts.authOk === false
        ? { ok: false, attempts: (opts.authAttempts ?? [401]).map((http_status) => ({ http_status })) }
        : { ok: true, profile, token: "tok-getnet" },
    fetch: api.fetch,
    log: { error: (...args: unknown[]) => errors.push(args) },
    timeoutMs: 50,
  };
  const { wh, log } = createWh();
  const run = (req: Request) => handleGetnetWebhook(req, wh, deps);
  return { ...fake, api, deps, wh, log, run, errors, slots };
}

const tokenUrl = async (fx: Fixture) =>
  `${HOOK}?${fx.request.query}&t=${await signHookToken(fx.intent.id, SECRET)}`;

let restoreFetch: () => void;
beforeEach(() => {
  restoreFetch = forbidGlobalFetch();
});
afterEach(() => restoreFetch());

describe("getnet_webhook · pantallas de retorno y método", () => {
  it("GET ?view=failed y ?view=success devuelven la pantalla neutra sin tocar la base", async () => {
    const s = setup({ rows: [] });
    const failed = await s.run(new Request(`${HOOK}?view=failed`));
    expect(failed.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(await failed.text()).toContain("Pago no completado");
    expect(await (await s.run(new Request(`${HOOK}?view=success`))).text()).toContain("¡Listo!");
    expect((await s.run(new Request(HOOK, { method: "PUT" }))).status).toBe(405);
    expect(s.writes).toHaveLength(0);
    expect(s.api.calls).toHaveLength(0);
  });
});

describe("getnet_webhook · token `t` de la URL (SEC-30)", () => {
  it("sin token en un intent nuevo → bad_token, 200, sin re-consultar ni escribir", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: jsonResponse(orderApproved.getnetResponse) });
    const res = await s.run(post(`${HOOK}?${orderApproved.request.query}`, orderApproved.request.body));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(s.log.notes).toEqual(["bad_token"]);
    expect(s.api.calls).toHaveLength(0);
    expect(s.writes).toHaveLength(0);
  });

  it("token de otro intent → bad_token (también en intents viejos)", async () => {
    const s = setup({ rows: [intentRow(orderApproved, { created_at: OLD })], getnet: jsonResponse(orderApproved.getnetResponse) });
    const t = await signHookToken("99999999-8888-4777-8666-555555555555", SECRET);
    await s.run(post(`${HOOK}?${orderApproved.request.query}&t=${t}`, orderApproved.request.body));
    expect(s.log.notes).toEqual(["bad_token"]);
    expect(s.api.calls).toHaveLength(0);
  });

  it("intent anterior a HOOK_TOKEN_SINCE sin token → legacy_no_token y se procesa", async () => {
    const s = setup({ rows: [intentRow(orderApproved, { created_at: OLD })], getnet: jsonResponse(orderApproved.getnetResponse) });
    await s.run(post(`${HOOK}?${orderApproved.request.query}`, orderApproved.request.body));
    expect(s.log.notes).toEqual(["legacy_no_token"]);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
  });

  it("aviso de otra orden (uuid del cuerpo ≠ preference_id) → 200 sin re-consultar", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: jsonResponse(orderApproved.getnetResponse) });
    await s.run(post(await tokenUrl(orderApproved), { data: { order: { uuid: "ord_otra" } } }));
    expect(s.api.calls).toHaveLength(0);
    expect(s.writes).toHaveLength(0);
    expect(s.log.done).toBe(false);
  });
});

describe("getnet_webhook · acreditación", () => {
  it("aprobado: re-consulta la orden con el token del negocio, acredita y audita", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: jsonResponse(orderApproved.getnetResponse) });
    const res = await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.api.calls).toHaveLength(1);
    expect(s.api.calls[0]!.url).toBe(`${GETNET_ORDERS_URL}/${orderApproved.intent.preference_id}`);
    expect((s.api.calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer tok-getnet");
    expect(s.slots).toEqual([{ tenantId: TENANT, slot: "web_checkout", scopeStoreId: null }]);
    const intent = s.tables.mp_payment_intents![0]!;
    expect(intent.status).toBe("approved");
    // Geopagos no da payment id: queda el id de la orden.
    expect(intent.mp_payment_id).toBe(orderApproved.intent.preference_id);
    expect(s.tables.audit_logs).toHaveLength(1);
    expect(s.tables.audit_logs![0]).toMatchObject({
      tenant_id: TENANT,
      actor_user_id: null,
      entity_id: orderApproved.intent.id,
      action: "getnet_payment_approved",
      after_data: { order_id: orderApproved.intent.preference_id, state: "APPROVED", via: "webhook", previous_status: "pending" },
    });
    expect(s.log).toMatchObject({ tenant: TENANT, done: true, fails: [], notes: [] });
  });

  it("reentrega de un aviso ya acreditado: idempotente (no re-consulta ni escribe)", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: jsonResponse(orderApproved.getnetResponse) });
    const url = await tokenUrl(orderApproved);
    await s.run(post(url, orderApproved.request.body));
    const writesAfterFirst = s.writes.length;
    const res = await s.run(post(url, orderApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.api.calls).toHaveLength(1);
    expect(s.writes).toHaveLength(writesAfterFirst);
    expect(s.tables.audit_logs).toHaveLength(1);
  });

  it("un intent que el POS dio por rechazado pasa a approved si Getnet lo confirma", async () => {
    const s = setup({ rows: [intentRow(orderApproved, { status: "rejected" })], getnet: jsonResponse(orderApproved.getnetResponse) });
    await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
    expect(s.tables.audit_logs![0]!.after_data).toMatchObject({ previous_status: "rejected" });
  });

  it("PAY-26: un intent vencido por el barrido pasa a approved si Getnet lo confirma (una sola vez)", async () => {
    const s = setup({ rows: [intentRow(orderApproved, { status: "expired" })], getnet: jsonResponse(orderApproved.getnetResponse) });
    const url = await tokenUrl(orderApproved);
    await s.run(post(url, orderApproved.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
    expect(s.tables.audit_logs).toHaveLength(1);
    expect(s.tables.audit_logs![0]!.after_data).toMatchObject({ previous_status: "expired" });
    // Reentrega: idempotente, sin segunda transición ni auditoría.
    await s.run(post(url, orderApproved.request.body));
    expect(s.tables.audit_logs).toHaveLength(1);
  });

  it("PAY-26: un rechazo sobre un intent vencido no lo cambia", async () => {
    const s = setup({ rows: [intentRow(orderRejected, { status: "expired" })], getnet: jsonResponse(orderRejected.getnetResponse) });
    await s.run(post(await tokenUrl(orderRejected), orderRejected.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("expired");
    expect(s.tables.audit_logs ?? []).toHaveLength(0);
  });

  it("rechazado: el intent pendiente pasa a rejected sin payment id", async () => {
    const s = setup({ rows: [intentRow(orderRejected)], getnet: jsonResponse(orderRejected.getnetResponse) });
    await s.run(post(await tokenUrl(orderRejected), orderRejected.request.body));
    expect(s.tables.mp_payment_intents![0]).toMatchObject({ status: "rejected", mp_payment_id: null });
    expect(s.tables.audit_logs![0]!.action).toBe("getnet_payment_rejected");
  });

  it("monto distinto: Getnet dice APPROVED pero no acredita (rejected, amount_mismatch)", async () => {
    const s = setup({ rows: [intentRow(orderAmountMismatch)], getnet: jsonResponse(orderAmountMismatch.getnetResponse) });
    await s.run(post(await tokenUrl(orderAmountMismatch), orderAmountMismatch.request.body));
    expect(s.tables.mp_payment_intents![0]!.status).toBe("rejected");
    expect(s.tables.audit_logs![0]).toMatchObject({
      action: "getnet_payment_rejected",
      after_data: { reason: "amount_mismatch", state: "APPROVED" },
    });
  });

  it("orden todavía pendiente en Getnet: 200 sin escribir", async () => {
    const pending = { data: { attributes: { status: "PENDING" } } };
    const s = setup({ rows: [intentRow(orderApproved)], getnet: jsonResponse(pending) });
    await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body));
    expect(s.writes).toHaveLength(0);
    expect(s.log.done).toBe(false);
  });

  it("Web Checkout (sin ?intent): el payment_intent_id del cuerpo elige el intent y acredita con el payment id", async () => {
    const s = setup({
      rows: [intentRow(webcheckoutPaid)],
      profile: "global_prod",
      getnet: jsonResponse(webcheckoutPaid.getnetResponse),
    });
    const res = await s.run(post(HOOK, webcheckoutPaid.request.body));
    expect(res.status).toBe(200);
    expect(s.api.calls[0]!.url).toBe(`${WEB_CHECKOUT_API}/payment-intent/${webcheckoutPaid.intent.preference_id}`);
    expect(s.tables.mp_payment_intents![0]).toMatchObject({ status: "approved", mp_payment_id: "pay_55e1" });
    // Sin ?intent no hay token: no se anota nada.
    expect(s.log.notes).toEqual([]);
  });

  it("Web Checkout con un payment_intent_id desconocido → 200 sin re-consultar", async () => {
    const s = setup({ rows: [intentRow(webcheckoutPaid)], profile: "global_prod" });
    await s.run(post(HOOK, { payment_intent_id: "pi_desconocido" }));
    expect(s.api.calls).toHaveLength(0);
  });
});

describe("getnet_webhook · errores: 503 en lo transitorio, 200 en lo permanente (PAY-29)", () => {
  const expectRetry = async (res: Response) => {
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.text()).toBe("retry");
  };

  it("Getnet responde 503 al re-consultar: 503 para que reintente, sin escribir, queda como error", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: new Response("down", { status: 503 }) });
    await expectRetry(await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body)));
    expect(s.writes).toHaveLength(0);
    expect(s.log.fails).toEqual(["Getnet respondió 503 al consultar la orden"]);
    expect(JSON.parse(String(s.errors[0]![0]))).toMatchObject({ fn: "getnet_webhook", step: "status", status: 503 });
  });

  it("Getnet 429 (límite) también es transitorio → 503", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: new Response("slow down", { status: 429 }) });
    await expectRetry(await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body)));
  });

  it("red caída al consultar Getnet: 502 interno → 503 sin escribir", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: new Error("ECONNRESET") });
    await expectRetry(await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body)));
    expect(s.writes).toHaveLength(0);
    expect(s.log.fails).toEqual(["Getnet respondió 502 al consultar la orden"]);
  });

  it("Getnet colgado: la re-consulta vence por el tope → 503 sin escribir", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: hangUntilAbort });
    await expectRetry(await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body)));
    expect(s.api.calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(s.writes).toHaveLength(0);
    expect(s.log.fails).toEqual(["Getnet respondió 502 al consultar la orden"]);
  });

  it("Getnet 404 (orden inexistente o aviso forjado) es permanente → 200, sin reintento", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: jsonResponse({ error: "not_found" }, 404) });
    const res = await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(s.writes).toHaveLength(0);
    expect(s.log.fails).toEqual(["Getnet respondió 404 al consultar la orden"]);
  });

  it("reintento después de un 503: acredita una sola vez y la reentrega posterior no re-aplica", async () => {
    const s = setup({
      rows: [intentRow(orderApproved)],
      getnet: sequence(new Response("down", { status: 502 }), jsonResponse(orderApproved.getnetResponse)),
    });
    const url = await tokenUrl(orderApproved);
    expect((await s.run(post(url, orderApproved.request.body))).status).toBe(503);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("pending");
    expect((await s.run(post(url, orderApproved.request.body))).status).toBe(200);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
    const writes = s.writes.length;
    expect((await s.run(post(url, orderApproved.request.body))).status).toBe(200);
    expect(s.api.calls).toHaveLength(2); // el tercero sale por "ya acreditado"
    expect(s.writes).toHaveLength(writes);
    expect(s.tables.audit_logs).toHaveLength(1);
  });

  it("sin credencial Web Checkout o con la autenticación rechazada: 200 sin consultar", async () => {
    const noCreds = setup({ rows: [intentRow(orderApproved)], creds: false });
    expect((await noCreds.run(post(await tokenUrl(orderApproved), orderApproved.request.body))).status).toBe(200);
    expect(noCreds.log.fails).toEqual(["sin credenciales de Getnet"]);
    const badAuth = setup({ rows: [intentRow(orderApproved)], authOk: false, authAttempts: [401, 400] });
    expect((await badAuth.run(post(await tokenUrl(orderApproved), orderApproved.request.body))).status).toBe(200);
    expect(badAuth.log.fails).toEqual(["Getnet rechazó la autenticación"]);
    expect(noCreds.api.calls.length + badAuth.api.calls.length).toBe(0);
  });

  it("autenticación caída (red o 5xx en algún intento de token) → 503 sin consultar", async () => {
    for (const attempts of [[0], [401, 503]]) {
      const s = setup({ rows: [intentRow(orderApproved)], authOk: false, authAttempts: attempts });
      await expectRetry(await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body)));
      expect(s.log.fails).toEqual(["Getnet no respondió al autenticar"]);
      expect(s.api.calls).toHaveLength(0);
    }
  });

  it("error de base al escribir: se registra (unhandled) y responde 503", async () => {
    const s = setup({
      rows: [intentRow(orderApproved)],
      getnet: jsonResponse(orderApproved.getnetResponse),
      faults: [{ table: "mp_payment_intents", op: "update", message: "db caída" }],
    });
    await expectRetry(await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body)));
    expect(s.log.fails).toEqual(["db caída"]);
    expect(JSON.parse(String(s.errors[0]![0]))).toMatchObject({ fn: "getnet_webhook", step: "unhandled" });
    expect(s.tables.audit_logs ?? []).toHaveLength(0);
  });

  it("error de base al leer el intent → 503", async () => {
    const s = setup({
      rows: [intentRow(orderApproved)],
      faults: [{ table: "mp_payment_intents", op: "select", message: "db caída" }],
    });
    await expectRetry(await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body)));
    expect(s.api.calls).toHaveLength(0);
  });

  it("la auditoría falla después de acreditar: 200 (el reintento no la escribiría) y se loguea", async () => {
    const s = setup({
      rows: [intentRow(orderApproved)],
      getnet: jsonResponse(orderApproved.getnetResponse),
      faults: [{ table: "audit_logs", op: "insert", message: "audit caída" }],
    });
    const res = await s.run(post(await tokenUrl(orderApproved), orderApproved.request.body));
    expect(res.status).toBe(200);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
    expect(JSON.parse(String(s.errors[0]![0]))).toMatchObject({ fn: "getnet_webhook", step: "audit" });
  });

  it("cuerpo no-JSON con ?intent: igual re-consulta (el cuerpo es sólo una pista)", async () => {
    const s = setup({ rows: [intentRow(orderApproved)], getnet: jsonResponse(orderApproved.getnetResponse) });
    await s.run(post(await tokenUrl(orderApproved), "no-json"));
    expect(s.api.calls).toHaveLength(1);
    expect(s.tables.mp_payment_intents![0]!.status).toBe("approved");
  });
});
