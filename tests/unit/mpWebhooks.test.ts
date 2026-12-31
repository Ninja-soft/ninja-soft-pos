// OPS-23: webhooks de Mercado Pago (mp_webhook y mp_orders_webhook) con una
// base en memoria y la API de MP falsa. Los handlers viven en
// supabase/functions/_shared/mpWebhookHandlers.ts; las Edges sólo arman las
// dependencias reales.
//
// Las dependencias de la Edge (tenantMpCredential, intentSecretScope,
// fetchOrder, applyOrderToIntent) son las REALES: se cargan
// con import() dinámico porque mpAuth.ts y mpIntents.ts importan el tipo
// SupabaseClient desde esm.sh y tsc no resuelve URLs (en runtime ese import de
// tipo no existe). Sólo se falsean la base y la red (fetch).
//
// Los casos `DIFIERE DE LA TARJETA` de OPS-23 ya se resolvieron: timeout / 5xx
// en PAY-27 (ADR-188, 503 para que MP reintente) y firma en SEC-60 (ADR-189,
// x-signature según system_settings.mp_webhook_signature_mode: off | report |
// enforce, default report).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleMpOrdersWebhook,
  handleMpWebhook,
  type MpOrdersWebhookDeps,
  type MpWebhookDeps,
  type WebhookDb,
} from "@/supabase/functions/_shared/mpWebhookHandlers";
import type { WebhookCtx } from "@/supabase/functions/_shared/webhookLog";
import { signMpWebhook } from "@/supabase/functions/_shared/mpSignature";
import {
  MP_SIGNATURE_CACHE_MS,
  readMpSignatureMode,
  readPlatformWebhookSecret,
  resetMpSignatureCache,
} from "@/supabase/functions/_shared/mpWebhookSignature";
import orderProcessed from "@/tests/fixtures/webhooks/mp/order-processed.json";
import orderRefunded from "@/tests/fixtures/webhooks/mp/order-refunded.json";
import orderExpired from "@/tests/fixtures/webhooks/mp/order-expired.json";
import paymentApproved from "@/tests/fixtures/webhooks/mp/payment-approved.json";
import paymentRejected from "@/tests/fixtures/webhooks/mp/payment-rejected.json";
import invalidSignature from "@/tests/fixtures/webhooks/mp/invalid-signature.json";
import signatureWithoutTs from "@/tests/fixtures/webhooks/mp/signature-without-ts.json";
import duplicateRedelivery from "@/tests/fixtures/webhooks/mp/duplicate-redelivery.json";

// ---------------------------------------------------------------------------
// Dependencias reales de las Edges (import dinámico: ver cabecera).
// ---------------------------------------------------------------------------
const SHARED = "../../supabase/functions/_shared/";
type AnyFn = (...args: never[]) => unknown;
let real: {
  tenantMpCredential: AnyFn;
  intentSecretScope: AnyFn;
  fetchOrder: AnyFn;
  applyOrderToIntent: AnyFn;
  ORDER_INTENT_COLUMNS: string;
};

const TENANT = "11111111-2222-4333-8444-555555555555";
const TOKEN = "APP_USR-1234567890-111111-abcdef0123456789abcdef0123456789-1234567890";

// ---------------------------------------------------------------------------
// Base en memoria con el subconjunto del query builder de supabase-js que
// usan los webhooks y sus helpers.
// ---------------------------------------------------------------------------
type Row = Record<string, unknown>;
type Filter = (r: Row) => boolean;
type Write = { table: string; op: "update" | "insert"; values: Row; affected: number };
/** Falla inyectada: la operación `op` sobre `table` devuelve error (saltea las primeras `skip`, falla `times`). */
type Fault = { table: string; op: "select" | "update" | "insert"; message: string; skip?: number; times?: number };

function createFakeDb(
  seed: Record<string, Row[]>,
  opts: { failUpdate?: string; failSelect?: string; faults?: Fault[]; rpcMissing?: boolean } = {},
) {
  const faults = (opts.faults ?? []).map((f) => ({ ...f, seen: 0, failed: 0 }));
  const fault = (table: string, op: Fault["op"]): string | null => {
    for (const f of faults) {
      if (f.table !== table || f.op !== op) continue;
      f.seen++;
      if (f.seen <= (f.skip ?? 0)) continue;
      if (f.times != null && f.failed >= f.times) continue;
      f.failed++;
      return f.message;
    }
    return null;
  };
  const tables: { mp_payment_intents: Row[]; payment_secrets: Row[]; audit_logs: Row[]; [table: string]: Row[] } = {
    mp_payment_intents: [],
    payment_secrets: [],
    audit_logs: [],
  };
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const writes: Write[] = [];
  const rpcCalls: Row[] = [];

  /**
   * PAY-25: _payment_link_record / _mp_intent_extra_payment como en la
   * migración: un intent hijo por mp_payment_id del negocio (idempotente).
   */
  const simulateRecord = (fn: string, args: Row): { data: unknown; error: unknown } => {
    const intents = tables.mp_payment_intents;
    const pid = String(args.p_mp_payment_id);
    let tenant: unknown;
    let child: Row;
    if (fn === "_payment_link_record") {
      const link = (tables.payment_links ?? []).find((l) => l.id === args.p_link);
      if (!link) return { data: { ok: false, error: "payment_link_not_found" }, error: null };
      tenant = link.tenant_id;
      child = { purpose: "payment_link", link_id: link.id };
    } else {
      const parent = intents.find((r) => r.id === args.p_intent);
      if (!parent) return { data: { ok: false, error: "intent_not_found" }, error: null };
      if (parent.mp_payment_id === pid) return { data: { ok: true, duplicate: true }, error: null };
      tenant = parent.tenant_id;
      child = { purpose: "extra_payment", parent_intent_id: parent.id, review_reason: "duplicate_payment" };
    }
    const existing = intents.find((r) => r.tenant_id === tenant && r.mp_payment_id === pid);
    if (existing) return { data: { ok: true, duplicate: true, intent_id: existing.id }, error: null };
    const row: Row = { id: `child-${intents.length + 1}`, tenant_id: tenant, status: "approved", amount: args.p_amount, mp_payment_id: pid, ...child };
    intents.push(row);
    writes.push({ table: "mp_payment_intents", op: "insert", values: row, affected: 1 });
    return { data: { ok: true, duplicate: false, intent_id: row.id }, error: null };
  };

  const db = {
    /**
     * PAY-28: _mp_intent_transition como en la migración: update del intent
     * (sólo desde pending, o salvo approved) + audit en UNA transacción. Una
     * falla inyectada en el update del intent o en el insert del audit hace
     * fallar la RPC entera sin dejar nada escrito. `rpcMissing`: base sin la
     * migración (PGRST202).
     */
    rpc(fn: string, args: Row) {
      const run = (): { data: unknown; error: unknown } => {
        if (opts.rpcMissing) {
          return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${fn}` } };
        }
        if (fn === "_payment_link_record" || fn === "_mp_intent_extra_payment") {
          rpcCalls.push({ fn, ...args });
          const injectedRec = fault("rpc", "insert");
          if (injectedRec) return { data: null, error: { message: injectedRec } };
          return simulateRecord(fn, args);
        }
        if (fn !== "_mp_intent_transition") return { data: null, error: { message: `rpc ${fn} no simulada` } };
        rpcCalls.push(args);
        const injected = fault("mp_payment_intents", "update") ?? (opts.failUpdate || null);
        if (injected) return { data: null, error: { message: injected } };
        const intents = tables.mp_payment_intents;
        const hit = intents.filter(
          (r) => r.id === args.p_intent && (args.p_only_pending ? r.status === "pending" : r.status !== "approved"),
        );
        const values: Row = { status: args.p_status };
        if (args.p_mp_payment_id != null) values.mp_payment_id = args.p_mp_payment_id;
        const target = hit[0];
        if (target && args.p_audit_action) {
          const auditFault = fault("audit_logs", "insert");
          if (auditFault) return { data: null, error: { message: auditFault } }; // rollback: nada escrito
        }
        for (const r of hit) Object.assign(r, values);
        writes.push({ table: "mp_payment_intents", op: "update", values, affected: hit.length });
        if (target && args.p_audit_action) {
          const audit: Row = {
            tenant_id: target.tenant_id,
            actor_user_id: args.p_actor ?? null,
            entity_type: "mp_payment_intents",
            entity_id: args.p_intent,
            action: args.p_audit_action,
            after_data: JSON.parse(JSON.stringify(args.p_audit_after ?? null)),
          };
          tables.audit_logs.push(audit);
          writes.push({ table: "audit_logs", op: "insert", values: audit, affected: 1 });
        }
        return { data: hit.length > 0, error: null };
      };
      return { then: (ok?: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, ko) };
    },
    from(table: string) {
      const rows = (tables[table] ??= []);
      const filters: Filter[] = [];
      let op: "select" | "update" | "insert" = "select";
      let values: Row = {};
      let limitN: number | null = null;

      const run = (): { data: unknown; error: unknown } => {
        const injected = fault(table, op);
        if (injected) return { data: null, error: { message: injected } };
        if (op === "insert") {
          const list = Array.isArray(values) ? (values as Row[]) : [values];
          for (const v of list) rows.push({ ...v });
          writes.push({ table, op, values, affected: list.length });
          return { data: null, error: null };
        }
        if (op === "update" && opts.failUpdate) return { data: null, error: { message: opts.failUpdate } };
        if (op === "select" && opts.failSelect) return { data: null, error: { message: opts.failSelect } };
        let hit = rows.filter((r) => filters.every((f) => f(r)));
        if (op === "update") {
          for (const r of hit) Object.assign(r, values);
          writes.push({ table, op, values, affected: hit.length });
          return { data: hit.map((r) => ({ ...r })), error: null };
        }
        if (limitN != null) hit = hit.slice(0, limitN);
        return { data: hit.map((r) => ({ ...r })), error: null };
      };

      const q = {
        select() {
          return q;
        },
        update(v: Row) {
          op = "update";
          values = v;
          return q;
        },
        insert(v: Row) {
          op = "insert";
          values = v;
          return q;
        },
        eq(col: string, val: unknown) {
          filters.push((r) => r[col] === val);
          return q;
        },
        neq(col: string, val: unknown) {
          filters.push((r) => r[col] !== val);
          return q;
        },
        is(col: string, val: unknown) {
          filters.push((r) => (r[col] ?? null) === val);
          return q;
        },
        limit(n: number) {
          limitN = n;
          return q;
        },
        maybeSingle() {
          const res = run();
          if (res.error) return Promise.resolve({ data: null, error: res.error });
          const list = res.data as Row[];
          return Promise.resolve({ data: list[0] ?? null, error: null });
        },
        then<T1 = unknown, T2 = never>(
          ok?: ((v: { data: unknown; error: unknown }) => T1 | PromiseLike<T1>) | null,
          ko?: ((e: unknown) => T2 | PromiseLike<T2>) | null,
        ) {
          return Promise.resolve().then(run).then(ok, ko);
        },
      };
      return q;
    },
  };
  return { db: db as unknown as WebhookDb, tables, writes, rpcCalls };
}

// ---------------------------------------------------------------------------
// API de Mercado Pago falsa (fetch).
// ---------------------------------------------------------------------------
type MpRoute = { body?: unknown; status?: number; reject?: Error };

function createFakeMp(routes: Record<string, MpRoute>) {
  const calls: { url: string; auth: string | null }[] = [];
  const fetchMp = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, auth: init?.headers?.Authorization ?? null });
    const path = new URL(url).pathname;
    const route = routes[path];
    if (!route) return new Response(JSON.stringify({ message: "not_found" }), { status: 404 });
    if (route.reject) throw route.reject;
    return new Response(JSON.stringify(route.body ?? {}), {
      status: route.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  return { fetchMp, calls };
}

/** fetch colgado: sólo termina cuando el AbortController del handler lo corta. */
function createHangingFetch() {
  const signals: AbortSignal[] = [];
  const fetchMp = vi.fn(
    (_url: string, init?: { signal?: AbortSignal }) =>
      new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) return; // sin signal quedaría colgado para siempre
        signals.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
  return { fetchMp, signals };
}

// ---------------------------------------------------------------------------
// WebhookCtx que registra lo que el handler le avisa a withWebhookLog.
// ---------------------------------------------------------------------------
function createWh() {
  const state = {
    tenant: null as string | null,
    ref: null as string | number | null,
    done: false,
    failures: [] as unknown[],
    notes: [] as string[],
    deferred: [] as Promise<unknown>[],
  };
  const wh: WebhookCtx = {
    tenant(id) {
      if (id) state.tenant = id;
    },
    ref(id) {
      if (id != null && id !== "") state.ref = id;
    },
    done() {
      state.done = true;
    },
    fail(err) {
      state.failures.push(err ?? "error");
    },
    note(text) {
      state.notes.push(text);
    },
    defer(work) {
      state.deferred.push(work);
    },
  };
  return { wh, state };
}

type Delivery = { method: string; query: string; headers: Record<string, string>; body: unknown };

function toRequest(fn: "mp_webhook" | "mp_orders_webhook", d: Delivery): Request {
  const qs = d.query ? `?${d.query}` : "";
  return new Request(`https://example.supabase.co/functions/v1/${fn}${qs}`, {
    method: d.method,
    headers: d.headers,
    body: d.method === "POST" ? JSON.stringify(d.body) : undefined,
  });
}

function paymentIntentRow(intent: { id: string; amount: number }, extra: Row = {}): Row {
  return { id: intent.id, tenant_id: TENANT, status: "pending", amount: intent.amount, mp_env: "prod", ...extra };
}

function orderIntentRow(intent: { id: string; amount: number; mp_order_id: string }, extra: Row = {}): Row {
  return {
    id: intent.id,
    tenant_id: TENANT,
    status: "pending",
    amount: intent.amount,
    mp_order_id: intent.mp_order_id,
    mp_payment_id: null,
    mp_env: "prod",
    provider_key: "mercadopago_qr",
    point_device_id: null,
    preference_id: null,
    secret_store_id: null,
    ...extra,
  };
}

const SECRETS: Row = {
  id: "99999999-0000-4000-8000-000000000001",
  tenant_id: TENANT,
  provider_key: "mercadopago",
  store_id: null,
  secrets: { access_token: TOKEN, via: "manual" },
};

const PLATFORM: Row = { key: "mercadopago", secrets: { client_id: "cid", client_secret: "csecret" } };

// SEC-60: clave de firma de la app de plataforma (valor de prueba) y modo.
const WEBHOOK_SECRET = "clave-de-webhook-de-prueba";
const PLATFORM_SIGNED: Row = {
  key: "mercadopago",
  secrets: { client_id: "cid", client_secret: "csecret", webhook_secret: WEBHOOK_SECRET },
};
const modeRow = (value: unknown): Row => ({ key: "mp_webhook_signature_mode", value });

/** Credencial OAuth; `expiresInMs` negativo = token ya vencido. */
function oauthSecrets(expiresInMs: number): Row {
  return {
    ...SECRETS,
    secrets: {
      access_token: TOKEN,
      via: "oauth",
      refresh_token: "TG-refresh",
      expires_at: new Date(Date.now() + expiresInMs).toISOString(),
    },
  };
}

function paymentDeps(db: WebhookDb, fetchMp: MpWebhookDeps["fetchMp"], log = { error: vi.fn() }, timeoutMs?: number) {
  const deps: MpWebhookDeps = {
    db: vi.fn(() => db),
    credential: real.tenantMpCredential as unknown as MpWebhookDeps["credential"],
    secretScope: real.intentSecretScope as unknown as MpWebhookDeps["secretScope"],
    fetchMp,
    disputes: {
      enabled: vi.fn(async () => false),
      fetchChargeback: vi.fn(async () => null),
      fetchClaim: vi.fn(async () => null),
      fetchPayment: vi.fn(async () => null),
      save: vi.fn(async () => ({})),
    },
    log,
    timeoutMs,
  };
  return deps;
}

function ordersDeps(db: WebhookDb, log = { error: vi.fn() }, timeoutMs?: number) {
  const deps: MpOrdersWebhookDeps = {
    db: vi.fn(() => db),
    intentColumns: real.ORDER_INTENT_COLUMNS,
    credential: real.tenantMpCredential as unknown as MpOrdersWebhookDeps["credential"],
    secretScope: real.intentSecretScope as unknown as MpOrdersWebhookDeps["secretScope"],
    fetchOrder: real.fetchOrder as unknown as MpOrdersWebhookDeps["fetchOrder"],
    applyOrder: real.applyOrderToIntent as unknown as MpOrdersWebhookDeps["applyOrder"],
    log,
    timeoutMs,
  };
  return deps;
}

beforeEach(async () => {
  const mpAuth = await import(/* @vite-ignore */ `${SHARED}mpAuth.ts`);
  const paymentSecrets = await import(/* @vite-ignore */ `${SHARED}paymentSecrets.ts`);
  const mpIntents = await import(/* @vite-ignore */ `${SHARED}mpIntents.ts`);
  real = {
    tenantMpCredential: mpAuth.tenantMpCredential,
    intentSecretScope: paymentSecrets.intentSecretScope,
    fetchOrder: mpIntents.fetchOrder,
    applyOrderToIntent: mpIntents.applyOrderToIntent,
    ORDER_INTENT_COLUMNS: mpIntents.ORDER_INTENT_COLUMNS,
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  resetMpSignatureCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function bodyOf(res: Response) {
  return { status: res.status, type: res.headers.get("Content-Type"), body: await res.json() };
}

const OK_200 = { status: 200, type: "application/json", body: { ok: true } };
const RETRY_503 = { status: 503, type: "application/json", body: { ok: false, retry: true } };

// ===========================================================================
// mp_webhook: pagos de Checkout Pro (?intent)
// ===========================================================================
describe("mp_webhook (handleMpWebhook)", () => {
  const intent = paymentApproved.intent;
  const payPath = `/v1/payments/${paymentApproved.mpResponse.id}`;

  it("payment approved con monto exacto: re-lee el pago con el token del negocio y acredita", async () => {
    const { db, tables, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(mp.calls).toEqual([
      { url: `https://api.mercadopago.com${payPath}`, auth: `Bearer ${TOKEN}` },
    ]);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved", mp_payment_id: "91234567890" });
    expect(writes).toEqual([
      { table: "mp_payment_intents", op: "update", values: { status: "approved", mp_payment_id: "91234567890" }, affected: 1 },
    ]);
    expect(state).toMatchObject({ tenant: TENANT, ref: "91234567890", done: true, failures: [] });
  });

  it("payment rejected: deja el intent en rejected", async () => {
    const it2 = paymentRejected.intent;
    const { db, tables } = createFakeDb({ mp_payment_intents: [paymentIntentRow(it2)], payment_secrets: [SECRETS] });
    const mp = createFakeMp({ [`/v1/payments/${paymentRejected.mpResponse.id}`]: { body: paymentRejected.mpResponse } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentRejected.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "rejected", mp_payment_id: "91234567999" });
    expect(state.done).toBe(true);
  });

  it("reentrega duplicada de approved: acredita una sola vez (el segundo update no toca filas)", async () => {
    const { db, tables, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
    const mp = createFakeMp({ [payPath]: { body: duplicateRedelivery.mpResponse } });

    const results = [];
    for (const d of duplicateRedelivery.deliveries) {
      const { wh } = createWh();
      results.push(await bodyOf(await handleMpWebhook(toRequest("mp_webhook", d), wh, paymentDeps(db, mp.fetchMp))));
    }

    expect(results).toEqual([OK_200, OK_200]);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved", mp_payment_id: "91234567890" });
    // Comportamiento real: la segunda entrega vuelve a leer el pago y emite el
    // update, pero el filtro .neq("status","approved") lo deja sin efecto.
    expect(writes.map((w) => w.affected)).toEqual([1, 0]);
    expect(mp.calls).toHaveLength(2);
  });

  it("monto que no coincide: error en el log, wh.fail y NO acredita", async () => {
    const { db, tables, writes } = createFakeDb({
      mp_payment_intents: [paymentIntentRow(intent, { amount: 15000 })],
      payment_secrets: [SECRETS],
    });
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const log = { error: vi.fn() };
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp, log));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(log.error).toHaveBeenCalledWith("[mp_webhook] amount_mismatch, leaving pending (NOT crediting)", {
      intentId: intent.id,
      paid: 12000,
      expected: 15000,
    });
    expect(state.failures).toEqual(["amount_mismatch"]);
    expect(state.done).toBe(false);
    expect(writes).toEqual([]);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "pending" });
  });

  it("intent / tenant desconocido: 200 sin escribir ni llamar a MP (MP no reintenta)", async () => {
    const { db, writes } = createFakeDb({ mp_payment_intents: [], payment_secrets: [SECRETS] });
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(writes).toEqual([]);
    expect(mp.calls).toEqual([]);
    expect(state).toMatchObject({ tenant: null, done: false, failures: [] });
  });

  it("timeout / error de red con MP (fetchMp rechaza): 503 para que MP reintente, registrado como error", async () => {
    const { db, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const mp = createFakeMp({ [payPath]: { reject: timeout } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    // PAY-27: antes respondía 200 y MP no reintentaba (pago aprobado sin acreditar).
    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures).toEqual([timeout]);
    expect(state.done).toBe(false);
    expect(writes).toEqual([]);
  });

  it("MP colgado: el AbortController corta la lectura al timeout y responde 503", async () => {
    const { db, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
    const mp = createHangingFetch();
    const { wh, state } = createWh();

    const res = await handleMpWebhook(
      toRequest("mp_webhook", paymentApproved.request),
      wh,
      paymentDeps(db, mp.fetchMp as unknown as MpWebhookDeps["fetchMp"], undefined, 20),
    );

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(mp.signals).toHaveLength(1);
    expect(mp.signals[0]?.aborted).toBe(true);
    expect(state.failures).toHaveLength(1);
    expect(state.failures[0]).toMatchObject({ name: "TimeoutError" });
    expect(writes).toEqual([]);
  });

  it.each([500, 502, 503, 429])("MP responde %i en /v1/payments: 503, wh.fail con el status y sin escribir", async (status) => {
    const { db, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
    const mp = createFakeMp({ [payPath]: { status, body: { message: "unavailable" } } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures).toEqual([`MP /v1/payments respondió ${status}`]);
    expect(writes).toEqual([]);
  });

  it.each([404, 401, 403, 400])("MP responde %i en /v1/payments: 200 (reintentar no sirve), wh.fail y sin escribir", async (status) => {
    const { db, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
    const mp = createFakeMp({ [payPath]: { status, body: { message: "nope" } } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(state.failures).toEqual([`MP /v1/payments respondió ${status}`]);
    expect(writes).toEqual([]);
  });

  it("error de la base al acreditar (update falla): 503 y no marca done", async () => {
    const { db, tables } = createFakeDb(
      { mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] },
      { failUpdate: "connection reset" },
    );
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures).toEqual([{ message: "connection reset" }]);
    expect(state.done).toBe(false);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "pending" });
  });

  it("error de la base al leer el intent: 503 (no es un intent desconocido) sin llamar a MP", async () => {
    const { db, writes } = createFakeDb(
      { mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] },
      { failSelect: "connection reset" },
    );
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures).toEqual([{ message: "connection reset" }]);
    expect(mp.calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("reintento después de un 503 que luego tiene éxito: acredita una sola vez", async () => {
    const { db, tables, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
    const routes: Record<string, MpRoute> = { [payPath]: { status: 502, body: { message: "bad gateway" } } };
    const mp = createFakeMp(routes);

    const statuses: number[] = [];
    const deliver = async () => {
      const { wh } = createWh();
      statuses.push((await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp))).status);
    };
    await deliver(); // MP caído: 503
    routes[payPath] = { body: paymentApproved.mpResponse };
    await deliver(); // reintento de MP: acredita
    await deliver(); // reentrega tardía: no vuelve a acreditar

    expect(statuses).toEqual([503, 200, 200]);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved", mp_payment_id: "91234567890" });
    expect(writes.map((w) => w.affected)).toEqual([1, 0]);
  });

  // -------------------------------------------------------------------------
  // SEC-60 (ADR-189): x-signature según system_settings.mp_webhook_signature_mode.
  // -------------------------------------------------------------------------
  const SIG_NOW = 1763391600000 + 1000; // 1 s después del ts de los fixtures
  const REQ_ID = paymentApproved.request.headers["x-request-id"];
  const PAY_ID = "91234567890";
  const validSig = (ts = String(SIG_NOW)) => signMpWebhook(WEBHOOK_SECRET, PAY_ID, REQ_ID, ts);

  async function runSigned(o: {
    mode?: unknown;
    signature: string | null;
    secrets?: Row;
    platform?: Row;
    faults?: Fault[];
  }) {
    const seed: Record<string, Row[]> = {
      mp_payment_intents: [paymentIntentRow(intent)],
      payment_secrets: [o.secrets ?? oauthSecrets(24 * 3600_000)],
      platform_secrets: [o.platform ?? PLATFORM_SIGNED],
    };
    if (o.mode !== undefined) seed.system_settings = [modeRow(o.mode)];
    const fake = createFakeDb(seed, { faults: o.faults });
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const headers: Record<string, string> = { ...paymentApproved.request.headers };
    if (o.signature === null) delete headers["x-signature"];
    else headers["x-signature"] = o.signature;
    const deps = paymentDeps(fake.db, mp.fetchMp);
    deps.nowMs = () => SIG_NOW;
    const { wh, state } = createWh();
    const res = await handleMpWebhook(toRequest("mp_webhook", { ...paymentApproved.request, headers }), wh, deps);
    return { res, state, mp, deps, ...fake };
  }

  const INVALID_SIG = invalidSignature.request.headers["x-signature"].replace("1763391600000", String(SIG_NOW));
  const NO_TS_SIG = signatureWithoutTs.request.headers["x-signature"];

  it("report (sin fila, el default): firma inválida o sin ts se registran y el aviso se procesa igual", async () => {
    for (const [signature, reason] of [
      [INVALID_SIG, "signature_invalid"],
      [NO_TS_SIG, "signature_no_ts"],
    ] as const) {
      resetMpSignatureCache();
      const { res, state, tables, writes } = await runSigned({ signature });
      expect(await bodyOf(res)).toEqual(OK_200);
      expect(writes).toHaveLength(1);
      expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
      expect(state).toMatchObject({ done: true, failures: [], notes: [reason] });
    }
  });

  it("report: firma válida no deja nota; la fila 'report' explícita se comporta igual", async () => {
    const { res, state } = await runSigned({ mode: "report", signature: await validSig() });
    expect(await bodyOf(res)).toEqual(OK_200);
    expect(state).toMatchObject({ done: true, failures: [], notes: [] });
  });

  it("enforce: firma inválida, sin ts, ausente o vencida → 401 sin leer MP ni escribir", async () => {
    const old = String(SIG_NOW - 11 * 60_000);
    for (const [signature, reason] of [
      [INVALID_SIG, "signature_invalid"],
      [NO_TS_SIG, "signature_no_ts"],
      [null, "signature_missing"],
      [await validSig(old), "signature_expired"],
    ] as const) {
      resetMpSignatureCache();
      const { res, state, tables, writes, mp } = await runSigned({ mode: "enforce", signature });
      expect(await bodyOf(res)).toEqual({ status: 401, type: "application/json", body: { error: "invalid_signature" } });
      expect(writes).toEqual([]);
      expect(mp.calls).toEqual([]);
      expect(tables.mp_payment_intents[0]).toMatchObject({ status: "pending" });
      expect(state).toMatchObject({ done: false, notes: [reason] });
    }
  });

  it("enforce: firma válida (ts en ms o en segundos) acredita sin nota", async () => {
    for (const ts of [String(SIG_NOW), String(Math.floor(SIG_NOW / 1000))]) {
      resetMpSignatureCache();
      const { res, state, tables } = await runSigned({ mode: "enforce", signature: await validSig(ts) });
      expect(await bodyOf(res)).toEqual(OK_200);
      expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
      expect(state).toMatchObject({ done: true, notes: [] });
    }
  });

  it("enforce sin secreto (token manual del negocio o app sin webhook_secret): procesa y registra", async () => {
    for (const o of [{ secrets: SECRETS }, { platform: PLATFORM }]) {
      resetMpSignatureCache();
      const { res, state, tables } = await runSigned({ mode: "enforce", signature: INVALID_SIG, ...o });
      expect(await bodyOf(res)).toEqual(OK_200);
      expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
      expect(state).toMatchObject({ done: true, failures: [], notes: ["signature_missing_secret"] });
    }
  });

  it("off: no mira la firma (como antes de SEC-60)", async () => {
    const { res, state, tables } = await runSigned({ mode: "off", signature: INVALID_SIG });
    expect(await bodyOf(res)).toEqual(OK_200);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(state.notes).toEqual([]);
  });

  it("lectura del modo que falla o valor desconocido → report (nunca enforce por error)", async () => {
    const cases = [
      { mode: "enforce", faults: [{ table: "system_settings", op: "select", message: "db down" }] as Fault[] },
      { mode: "strict" },
      { mode: { mode: "enforce" } },
    ];
    for (const c of cases) {
      resetMpSignatureCache();
      const { res, state, tables } = await runSigned({ ...c, signature: INVALID_SIG });
      expect(await bodyOf(res)).toEqual(OK_200);
      expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
      expect(state.notes).toEqual(["signature_invalid"]);
    }
  });

  it("el modo se cachea 60 s en el isolate; una lectura fallida no se cachea", async () => {
    const { db, tables } = createFakeDb(
      { system_settings: [modeRow("enforce")] },
      { faults: [{ table: "system_settings", op: "select", message: "db down", times: 1 }] },
    );
    expect(await readMpSignatureMode(db, 0)).toBe("report"); // falla → report, sin cachear
    expect(await readMpSignatureMode(db, 1)).toBe("enforce");
    tables.system_settings![0]!.value = "off";
    expect(await readMpSignatureMode(db, MP_SIGNATURE_CACHE_MS)).toBe("enforce");
    expect(await readMpSignatureMode(db, MP_SIGNATURE_CACHE_MS + 2)).toBe("off");
  });

  it("lecturas del modo y del secreto colgadas: cortan al tope, modo report / secreto error, sin cachear", async () => {
    let hang = true;
    const { db } = createFakeDb({ system_settings: [modeRow("enforce")], platform_secrets: [PLATFORM_SIGNED] });
    const slow = {
      from(table: string) {
        const q = db.from(table);
        return {
          select: (c: string) => ({
            eq: (k: string, v: unknown) => ({
              maybeSingle: () => (hang ? new Promise<never>(() => {}) : q.select(c).eq(k, v).maybeSingle()),
            }),
          }),
        };
      },
    } as unknown as WebhookDb;

    const t0 = Date.now();
    expect(await readMpSignatureMode(slow, 0, 20)).toBe("report");
    expect(await readPlatformWebhookSecret(slow, 0, 20)).toEqual({ kind: "error" });
    expect(Date.now() - t0).toBeLessThan(1000);
    hang = false;
    expect(await readMpSignatureMode(slow, 1, 20)).toBe("enforce"); // el timeout no quedó cacheado
    expect(await readPlatformWebhookSecret(slow, 1, 20)).toEqual({ kind: "ok", secret: WEBHOOK_SECRET });
  });

  it("error al leer el secreto (≠ sin secreto): enforce → 503 sin escribir; report → nota y acredita", async () => {
    const faults: Fault[] = [{ table: "platform_secrets", op: "select", message: "db down" }];
    const enf = await runSigned({ mode: "enforce", signature: INVALID_SIG, faults });
    expect(await bodyOf(enf.res)).toEqual(RETRY_503);
    expect(enf.writes).toEqual([]);
    expect(enf.mp.calls).toEqual([]);
    expect(enf.state.notes).toEqual(["signature_secret_error"]);

    resetMpSignatureCache();
    const rep = await runSigned({ mode: "report", signature: INVALID_SIG, faults });
    expect(await bodyOf(rep.res)).toEqual(OK_200);
    expect(rep.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(rep.state.notes).toEqual(["signature_secret_error"]);
  });

  it("enforce verifica la firma ANTES de la credencial: token OAuth vencido + firma inválida → 401 sin refresh", async () => {
    const refresh = vi.fn(
      async () => new Response(JSON.stringify({ access_token: "APP_USR-nuevo", refresh_token: "TG-2", expires_in: 3600 })),
    );
    vi.stubGlobal("fetch", refresh);
    const bad = await runSigned({ mode: "enforce", signature: INVALID_SIG, secrets: oauthSecrets(-60_000) });
    expect(await bodyOf(bad.res)).toEqual({ status: 401, type: "application/json", body: { error: "invalid_signature" } });
    expect(refresh).not.toHaveBeenCalled();
    expect(bad.writes).toEqual([]); // ni el refresh de payment_secrets
    expect(bad.tables.payment_secrets[0]).toMatchObject({ secrets: expect.objectContaining({ refresh_token: "TG-refresh" }) });

    // Con firma válida recién ahí se pide la credencial (y refresca).
    resetMpSignatureCache();
    const good = await runSigned({ mode: "enforce", signature: await validSig(), secrets: oauthSecrets(-60_000) });
    expect(await bodyOf(good.res)).toEqual(OK_200);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(good.mp.calls[0]?.auth).toBe("Bearer APP_USR-nuevo");
    expect(good.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
  });

  it("enforce: error de base al leer la credencial para decidir la firma → 503 sin escribir", async () => {
    const { res, writes, mp, state } = await runSigned({
      mode: "enforce",
      signature: INVALID_SIG,
      faults: [{ table: "payment_secrets", op: "select", message: "db down" }],
    });
    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(writes).toEqual([]);
    expect(mp.calls).toEqual([]);
    expect(state.failures).toHaveLength(1);
  });

  it("aviso de contracargo (app de plataforma): enforce con firma inválida → 401 sin procesar; report sigue", async () => {
    const delivery = {
      method: "POST",
      query: "type=topic_chargebacks_wh&data.id=777&user_id=456",
      headers: { "content-type": "application/json", "x-request-id": REQ_ID, "x-signature": INVALID_SIG },
      body: {},
    };
    for (const [mode, status] of [
      ["enforce", 401],
      ["report", 200],
    ] as const) {
      resetMpSignatureCache();
      const { db } = createFakeDb({
        system_settings: [modeRow(mode)],
        platform_secrets: [PLATFORM_SIGNED],
        payment_secrets: [{ tenant_id: TENANT, store_id: null, provider_key: "mercadopago", "secrets->>mp_user_id": "456" }],
      });
      const mp = createFakeMp({});
      const deps = paymentDeps(db, mp.fetchMp);
      deps.nowMs = () => SIG_NOW;
      const { wh, state } = createWh();
      const res = await handleMpWebhook(toRequest("mp_webhook", delivery), wh, deps);
      expect(res.status).toBe(status);
      expect(state.notes).toEqual(["signature_invalid"]);
      expect(deps.disputes.enabled).toHaveBeenCalledTimes(mode === "enforce" ? 0 : 1);
    }
  });

  it("pago con external_reference de otro intent: 200 sin escribir (antifraude #1)", async () => {
    const { db, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
    const mp = createFakeMp({
      [payPath]: { body: { ...paymentApproved.mpResponse, external_reference: "otro-intent" } },
    });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(writes).toEqual([]);
    expect(state).toMatchObject({ done: false, failures: [] });
  });

  it("negocio sin credencial de MP: 200 con wh.fail, sin llamar a MP", async () => {
    const { db, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [] });
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(state.failures).toEqual(["sin credencial de Mercado Pago"]);
    expect(mp.calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("error de la base al leer la credencial: 503 (no es 'sin credencial') sin llamar a MP", async () => {
    const { db, writes } = createFakeDb(
      { mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] },
      { faults: [{ table: "payment_secrets", op: "select", message: "connection reset" }] },
    );
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(String(state.failures[0])).toContain("connection reset");
    expect(mp.calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("error de la base al leer el alcance (intentSecretScope): 503, no cae a la credencial del negocio", async () => {
    const { db, writes } = createFakeDb(
      { mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] },
      // 1er select de mp_payment_intents = el intent; el 2º = secret_store_id.
      { faults: [{ table: "mp_payment_intents", op: "select", message: "statement timeout", skip: 1, times: 1 }] },
    );
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(String(state.failures[0])).toContain("statement timeout");
    expect(mp.calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("refresh OAuth que rechaza con el token vencido: 503 sin llamar a /v1/payments", async () => {
    const { db, writes } = createFakeDb({
      mp_payment_intents: [paymentIntentRow(intent)],
      payment_secrets: [oauthSecrets(-60_000)],
      platform_secrets: [PLATFORM],
    });
    const oauthFetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", oauthFetch);
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(oauthFetch).toHaveBeenCalledTimes(1);
    expect(state.failures).toHaveLength(1);
    expect(mp.calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("refresh OAuth no-OK con el token vencido: 503; con el token todavía vigente usa el token y acredita", async () => {
    const statuses: number[] = [];
    for (const expiresIn of [-60_000, 120_000]) {
      const { db, tables } = createFakeDb({
        mp_payment_intents: [paymentIntentRow(intent)],
        payment_secrets: [oauthSecrets(expiresIn)],
        platform_secrets: [PLATFORM],
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })));
      const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
      const { wh } = createWh();
      const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));
      statuses.push(res.status);
      expect(tables.mp_payment_intents[0]?.status).toBe(expiresIn < 0 ? "pending" : "approved");
    }
    expect(statuses).toEqual([503, 200]);
  });

  it("refresh OAuth OK pero falla guardar el token: lo loguea y acredita igual con el token nuevo", async () => {
    const { db, tables } = createFakeDb(
      {
        mp_payment_intents: [paymentIntentRow(intent)],
        payment_secrets: [oauthSecrets(-60_000)],
        platform_secrets: [PLATFORM],
      },
      { faults: [{ table: "payment_secrets", op: "update", message: "connection reset" }] },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ access_token: "APP_USR-nuevo", refresh_token: "TG-2", expires_in: 3600 }))),
    );
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(mp.calls[0]?.auth).toBe("Bearer APP_USR-nuevo");
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("mp_oauth_refresh_save_failed"));
  });

  it("MP responde 401 con credencial OAuth: 503 (puede ser token vencido); con token manual: 200", async () => {
    const statuses: number[] = [];
    for (const secrets of [oauthSecrets(24 * 3600_000), SECRETS]) {
      const { db, writes } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [secrets] });
      const mp = createFakeMp({ [payPath]: { status: 401, body: { message: "invalid_token" } } });
      const { wh, state } = createWh();
      statuses.push((await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(db, mp.fetchMp))).status);
      expect(state.failures).toEqual(["MP /v1/payments respondió 401"]);
      expect(writes).toEqual([]);
    }
    expect(statuses).toEqual([503, 200]);
  });

  it("cadena de credencial colgada: 503 al tope y la cadena sigue viva en wh.defer", async () => {
    const { db } = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const deps = paymentDeps(db, mp.fetchMp);
    deps.credential = vi.fn(() => new Promise<never>(() => {}));
    deps.credentialTimeoutMs = 20;
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, deps);

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures[0]).toMatchObject({ name: "TimeoutError" });
    expect(state.deferred).toHaveLength(1);
    expect(mp.calls).toEqual([]);
  });

  it("error no previsto (catch general): 503 con wh.fail", async () => {
    const { db } = createFakeDb({});
    const mp = createFakeMp({});
    const deps = paymentDeps(db, mp.fetchMp);
    const boom = new Error("boom");
    deps.db = vi.fn(() => {
      throw boom;
    });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, deps);

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures).toEqual([boom]);
  });

  it("aviso sin ?intent o de otro topic: 200 sin abrir la base", async () => {
    const { db } = createFakeDb({});
    const mp = createFakeMp({});
    const deps = paymentDeps(db, mp.fetchMp);
    const noIntent = { ...paymentApproved.request, query: "data.id=91234567890&type=payment" };
    const otherTopic = { ...paymentApproved.request, body: { ...paymentApproved.request.body, type: "merchant_order" } };

    for (const d of [noIntent, otherTopic]) {
      const { wh } = createWh();
      expect(await bodyOf(await handleMpWebhook(toRequest("mp_webhook", d), wh, deps))).toEqual(OK_200);
    }
    expect(deps.db).not.toHaveBeenCalled();
    expect(mp.calls).toEqual([]);
  });
});

// ===========================================================================
// mp_orders_webhook: topic order de la Orders API
// ===========================================================================
describe("mp_orders_webhook (handleMpOrdersWebhook)", () => {
  function setup(fixture: typeof orderProcessed, route: MpRoute, rowExtra: Row = {}) {
    const fake = createFakeDb({
      mp_payment_intents: [orderIntentRow(fixture.intent, rowExtra)],
      payment_secrets: [SECRETS],
      audit_logs: [],
    });
    const mp = createFakeMp({ [`/v1/orders/${fixture.intent.mp_order_id}`]: route });
    vi.stubGlobal("fetch", mp.fetchMp);
    return { ...fake, mp };
  }

  it("order processed: acredita el intent y audita mp_order_approved", async () => {
    const { db, tables, mp } = setup(orderProcessed, { body: orderProcessed.mpResponse });
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(mp.calls).toEqual([
      { url: `https://api.mercadopago.com/v1/orders/${orderProcessed.intent.mp_order_id}`, auth: `Bearer ${TOKEN}` },
    ]);
    expect(tables.mp_payment_intents[0]).toMatchObject({
      status: "approved",
      mp_payment_id: "PAY01JQ4S4KY8HWQ6NA5PXB65B3D4",
    });
    expect(tables.audit_logs).toHaveLength(1);
    expect(tables.audit_logs[0]).toMatchObject({
      tenant_id: TENANT,
      action: "mp_order_approved",
      entity_id: orderProcessed.intent.id,
      after_data: expect.objectContaining({ source: "webhook", previous_status: "pending", amount: 1500 }),
    });
    expect(state).toMatchObject({ tenant: TENANT, ref: orderProcessed.intent.mp_order_id, done: true, failures: [] });
    // PAY-27: todo sincrónico, nada queda en segundo plano.
    expect(state.deferred).toEqual([]);
  });

  it("reentrega de order processed ya acreditada: no vuelve a leer MP ni a auditar", async () => {
    const { db, tables, writes, mp } = setup(orderProcessed, { body: orderProcessed.mpResponse });

    for (let i = 0; i < 2; i++) {
      const { wh } = createWh();
      const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db));
      expect(await bodyOf(res)).toEqual(OK_200);
    }

    expect(mp.calls).toHaveLength(1);
    expect(tables.audit_logs).toHaveLength(1);
    expect(writes.filter((w) => w.table === "mp_payment_intents").map((w) => w.affected)).toEqual([1]);
  });

  it("order refunded: el intent pending pasa a rejected (sin auditoría)", async () => {
    const { db, tables } = setup(orderRefunded, { body: orderRefunded.mpResponse });
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderRefunded.request), wh, ordersDeps(db));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "rejected", mp_payment_id: null });
    expect(tables.audit_logs).toEqual([]);
    expect(state.done).toBe(true);
  });

  it("order refunded sobre un intent ya approved: no lo toca (sale por idempotencia)", async () => {
    const { db, tables, mp } = setup(orderRefunded, { body: orderRefunded.mpResponse }, { status: "approved" });
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderRefunded.request), wh, ordersDeps(db));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(mp.calls).toEqual([]);
    expect(state).toMatchObject({ tenant: TENANT, done: false });
  });

  it("order expired: el intent pending pasa a expired", async () => {
    const { db, tables } = setup(orderExpired, { body: orderExpired.mpResponse });
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderExpired.request), wh, ordersDeps(db));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "expired" });
    expect(state.done).toBe(true);
  });

  it("order processed con monto distinto: rejected + audit mp_order_amount_mismatch, no acredita", async () => {
    const { db, tables } = setup(orderProcessed, { body: orderProcessed.mpResponse }, { amount: 1499.99 });
    const { wh } = createWh();

    await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db));

    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "rejected" });
    expect(tables.audit_logs).toHaveLength(1);
    expect(tables.audit_logs[0]).toMatchObject({ action: "mp_order_amount_mismatch" });
    expect(console.error).toHaveBeenCalledWith("[mp_orders] amount_mismatch, NO se acredita", expect.anything());
  });

  it("order desconocida (otro negocio / otra integración): 200 sin escribir ni llamar a MP", async () => {
    const { db, writes, mp } = setup(orderProcessed, { body: orderProcessed.mpResponse }, { mp_order_id: "ORD-OTRA" });
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(writes).toEqual([]);
    expect(mp.calls).toEqual([]);
    expect(state).toMatchObject({ tenant: null, done: false, failures: [] });
  });

  it("timeout / error de red con MP al leer la order: 503 sincrónico, sin trabajo diferido", async () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const { db, writes } = setup(orderProcessed, { reject: timeout });
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db));

    // PAY-27: la lectura de la order ya no va en segundo plano; si falla, MP reintenta.
    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures).toEqual([timeout]);
    expect(state.deferred).toEqual([]);
    expect(state.done).toBe(false);
    expect(writes).toEqual([]);
  });

  it("MP colgado al leer la order: el AbortController corta al timeout y responde 503", async () => {
    const { db, writes } = setup(orderProcessed, { body: orderProcessed.mpResponse });
    const hanging = createHangingFetch();
    vi.stubGlobal("fetch", hanging.fetchMp);
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(
      toRequest("mp_orders_webhook", orderProcessed.request),
      wh,
      ordersDeps(db, undefined, 20),
    );

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(hanging.signals).toHaveLength(1);
    expect(hanging.signals[0]?.aborted).toBe(true);
    expect(state.failures[0]).toMatchObject({ name: "TimeoutError" });
    expect(state.deferred).toEqual([]);
    expect(writes).toEqual([]);
  });

  it.each([500, 503, 429])("MP responde %i al leer la order: 503, log + wh.fail, sin escribir", async (status) => {
    const { db, writes } = setup(orderProcessed, { status, body: { message: "unavailable" } });
    const log = { error: vi.fn() };
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db, log));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(log.error).toHaveBeenCalledWith("[mp_orders_webhook] no se pudo leer la order", {
      orderId: orderProcessed.intent.mp_order_id,
      status,
    });
    expect(state.failures).toEqual([`no se pudo leer la order (${status})`]);
    expect(writes).toEqual([]);
  });

  it("error de la base al buscar el intent de la order: 503 sin llamar a MP", async () => {
    const fake = createFakeDb(
      { mp_payment_intents: [orderIntentRow(orderProcessed.intent)], payment_secrets: [SECRETS] },
      { failSelect: "connection reset" },
    );
    const mp = createFakeMp({});
    vi.stubGlobal("fetch", mp.fetchMp);
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(fake.db));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures).toEqual([{ message: "connection reset" }]);
    expect(mp.calls).toEqual([]);
  });

  it("reintento de la order después de un 503 que luego tiene éxito: acredita y audita una sola vez", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [orderIntentRow(orderProcessed.intent)],
      payment_secrets: [SECRETS],
      audit_logs: [],
    });
    const path = `/v1/orders/${orderProcessed.intent.mp_order_id}`;
    const routes: Record<string, MpRoute> = { [path]: { status: 500, body: { message: "internal" } } };
    const mp = createFakeMp(routes);
    vi.stubGlobal("fetch", mp.fetchMp);

    const statuses: number[] = [];
    const deliver = async () => {
      const { wh } = createWh();
      statuses.push((await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(fake.db))).status);
    };
    await deliver();
    routes[path] = { body: orderProcessed.mpResponse };
    await deliver();
    await deliver();

    expect(statuses).toEqual([503, 200, 200]);
    expect(fake.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(fake.tables.audit_logs).toHaveLength(1);
    expect(fake.writes.filter((w) => w.table === "mp_payment_intents").map((w) => w.affected)).toEqual([1]);
    expect(mp.calls).toHaveLength(2);
  });

  it("MP responde 404 al leer la order: log + wh.fail, sin escribir", async () => {
    const { db, writes } = setup(orderProcessed, { status: 404, body: { message: "order not found" } });
    const log = { error: vi.fn() };
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db, log));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(log.error).toHaveBeenCalledWith("[mp_orders_webhook] no se pudo leer la order", {
      orderId: orderProcessed.intent.mp_order_id,
      status: 404,
    });
    expect(state.failures).toEqual(["no se pudo leer la order (404)"]);
    expect(writes).toEqual([]);
  });

  it("falla la escritura del estado en applyOrder: 503 sin auditar; el reintento acredita y audita una sola vez", async () => {
    const fake = createFakeDb(
      { mp_payment_intents: [orderIntentRow(orderProcessed.intent)], payment_secrets: [SECRETS], audit_logs: [] },
      { faults: [{ table: "mp_payment_intents", op: "update", message: "deadlock detected", times: 1 }] },
    );
    const mp = createFakeMp({ [`/v1/orders/${orderProcessed.intent.mp_order_id}`]: { body: orderProcessed.mpResponse } });
    vi.stubGlobal("fetch", mp.fetchMp);

    const results: { status: number; failures: unknown[] }[] = [];
    for (let i = 0; i < 3; i++) {
      const { wh, state } = createWh();
      const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(fake.db));
      results.push({ status: res.status, failures: state.failures });
      if (i === 0) expect(fake.tables.audit_logs).toEqual([]);
    }

    expect(results.map((r) => r.status)).toEqual([503, 200, 200]);
    expect(String(results[0]?.failures[0])).toContain("deadlock detected");
    expect(fake.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(fake.tables.audit_logs).toHaveLength(1);
    expect(mp.calls).toHaveLength(2);
  });

  it("error de la base al leer la credencial o el alcance de una order: 503 sin llamar a MP", async () => {
    const cases: Fault[] = [
      { table: "payment_secrets", op: "select", message: "connection reset" },
      { table: "mp_payment_intents", op: "select", message: "statement timeout", skip: 1, times: 1 },
    ];
    for (const f of cases) {
      const fake = createFakeDb(
        { mp_payment_intents: [orderIntentRow(orderProcessed.intent)], payment_secrets: [SECRETS] },
        { faults: [f] },
      );
      const mp = createFakeMp({});
      vi.stubGlobal("fetch", mp.fetchMp);
      const { wh, state } = createWh();

      const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(fake.db));

      expect(await bodyOf(res)).toEqual(RETRY_503);
      expect(String(state.failures[0])).toContain(f.message);
      expect(mp.calls).toEqual([]);
      expect(fake.writes).toEqual([]);
    }
  });

  it("MP responde 401 al leer la order con credencial OAuth: 503", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [orderIntentRow(orderProcessed.intent)],
      payment_secrets: [oauthSecrets(24 * 3600_000)],
    });
    const mp = createFakeMp({ [`/v1/orders/${orderProcessed.intent.mp_order_id}`]: { status: 401, body: {} } });
    vi.stubGlobal("fetch", mp.fetchMp);
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(fake.db));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures).toEqual(["no se pudo leer la order (401)"]);
  });

  it("error no previsto en una order (catch general): 503 con wh.fail", async () => {
    const deps = ordersDeps(createFakeDb({}).db);
    const boom = new Error("boom");
    deps.db = vi.fn(() => {
      throw boom;
    });
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, deps);

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.failures).toEqual([boom]);
  });

  // SEC-60 (ADR-189): firma de la order según el modo global.
  const ORDER_NOW = 1763380800000 + 1000;
  async function runOrderSigned(o: { mode?: unknown; signature: string; secrets?: Row }) {
    const seed: Record<string, Row[]> = {
      mp_payment_intents: [orderIntentRow(orderProcessed.intent)],
      payment_secrets: [o.secrets ?? oauthSecrets(24 * 3600_000)],
      platform_secrets: [PLATFORM_SIGNED],
      audit_logs: [],
    };
    if (o.mode !== undefined) seed.system_settings = [modeRow(o.mode)];
    const fake = createFakeDb(seed);
    const mp = createFakeMp({ [`/v1/orders/${orderProcessed.intent.mp_order_id}`]: { body: orderProcessed.mpResponse } });
    vi.stubGlobal("fetch", mp.fetchMp);
    const req = { ...orderProcessed.request, headers: { ...orderProcessed.request.headers, "x-signature": o.signature } };
    const deps = ordersDeps(fake.db);
    deps.nowMs = () => ORDER_NOW;
    const { wh, state } = createWh();
    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", req), wh, deps);
    return { res, state, mp, ...fake };
  }
  const ORDER_INVALID_SIG = `ts=${ORDER_NOW},v1=${"0".repeat(64)}`;

  it("order en report: firma sin ts se registra y la order se acredita igual", async () => {
    const { res, state, tables } = await runOrderSigned({ signature: signatureWithoutTs.request.headers["x-signature"] });
    expect(await bodyOf(res)).toEqual(OK_200);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(state).toMatchObject({ done: true, failures: [], notes: ["signature_no_ts"] });
  });

  it("order en enforce: firma inválida → 401 sin leer MP, sin escribir ni auditar; firma válida acredita", async () => {
    const bad = await runOrderSigned({ mode: "enforce", signature: ORDER_INVALID_SIG });
    expect(await bodyOf(bad.res)).toEqual({ status: 401, type: "application/json", body: { error: "invalid_signature" } });
    expect(bad.mp.calls).toEqual([]);
    expect(bad.writes).toEqual([]);
    expect(bad.tables.audit_logs).toEqual([]);
    expect(bad.state.notes).toEqual(["signature_invalid"]);

    resetMpSignatureCache();
    const orderId = orderProcessed.intent.mp_order_id;
    const good = await runOrderSigned({
      mode: "enforce",
      signature: await signMpWebhook(WEBHOOK_SECRET, orderId, orderProcessed.request.headers["x-request-id"], String(ORDER_NOW)),
    });
    expect(await bodyOf(good.res)).toEqual(OK_200);
    expect(good.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(good.state.notes).toEqual([]);
  });

  it("order en enforce: firma inválida con token OAuth vencido → 401 sin refresh ni lectura de MP", async () => {
    const { res, mp, writes } = await runOrderSigned({
      mode: "enforce",
      signature: ORDER_INVALID_SIG,
      secrets: oauthSecrets(-60_000),
    });
    expect(await bodyOf(res)).toEqual({ status: 401, type: "application/json", body: { error: "invalid_signature" } });
    expect(mp.calls).toEqual([]); // ni /oauth/token ni /v1/orders
    expect(writes).toEqual([]);
  });

  it("order en enforce sin secreto (token manual): procesa y registra; en off no mira la firma", async () => {
    const manual = await runOrderSigned({ mode: "enforce", signature: ORDER_INVALID_SIG, secrets: SECRETS });
    expect(await bodyOf(manual.res)).toEqual(OK_200);
    expect(manual.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(manual.state.notes).toEqual(["signature_missing_secret"]);

    resetMpSignatureCache();
    const off = await runOrderSigned({ mode: "off", signature: ORDER_INVALID_SIG });
    expect(await bodyOf(off.res)).toEqual(OK_200);
    expect(off.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(off.state.notes).toEqual([]);
  });

  it("aviso que no es topic order o sin data.id válido: 200 sin abrir la base", async () => {
    const { db } = createFakeDb({});
    const deps = ordersDeps(db);
    const notOrder = { ...orderProcessed.request, body: { ...orderProcessed.request.body, type: "payment" } };
    const badId = {
      ...orderProcessed.request,
      body: { ...orderProcessed.request.body, data: { ...orderProcessed.request.body.data, id: "../../x" } },
    };

    for (const d of [notOrder, badId]) {
      const { wh, state } = createWh();
      expect(await bodyOf(await handleMpOrdersWebhook(toRequest("mp_orders_webhook", d), wh, deps))).toEqual(OK_200);
      expect(state.ref).toBeNull();
    }
    expect(deps.db).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// PAY-28 (ADR-191): token rotado sin guardar, estado + audit atómicos, order
// antes de guardar mp_order_id y 401 con OAuth → refresh forzado.
// ===========================================================================
describe("PAY-28", () => {
  const intent = paymentApproved.intent;
  const payPath = `/v1/payments/${paymentApproved.mpResponse.id}`;
  const orderPath = `/v1/orders/${orderProcessed.intent.mp_order_id}`;
  const NEW_TOKEN = "APP_USR-nuevo-por-refresh";

  /** /oauth/token de MP que entrega un token nuevo (y cuenta las llamadas). */
  function oauthOk() {
    return vi.fn(async () => new Response(JSON.stringify({ access_token: NEW_TOKEN, refresh_token: "TG-2", expires_in: 3600 })));
  }

  // -------------------------------------------------------------------------
  // 1) Token rotado que no se pudo guardar.
  // -------------------------------------------------------------------------
  it("guardado del token rotado que falla: 2 reintentos (3 intentos) + audit mp_oauth_refresh_save_failed sin tokens; acredita igual", async () => {
    const fake = createFakeDb(
      { mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [oauthSecrets(-60_000)], platform_secrets: [PLATFORM] },
      // Falla exactamente 3 veces: un 4.º intento saldría bien (prueba que son 3).
      { faults: [{ table: "payment_secrets", op: "update", message: "connection reset", times: 3 }] },
    );
    vi.stubGlobal("fetch", oauthOk());
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });
    const { wh } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(fake.db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(mp.calls[0]?.auth).toBe(`Bearer ${NEW_TOKEN}`);
    expect(fake.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    const alerts = fake.tables.audit_logs.filter((a) => a.action === "mp_oauth_refresh_save_failed");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      tenant_id: TENANT,
      entity_type: "payment_secrets",
      entity_id: SECRETS.id,
      after_data: { provider_key: "mercadopago", store_id: null, attempts: 3, error: "connection reset" },
    });
    const serialized = JSON.stringify(alerts[0]);
    expect(serialized).not.toContain(NEW_TOKEN);
    expect(serialized).not.toContain("TG-2");
    expect(serialized).not.toContain(TOKEN);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("mp_oauth_refresh_save_failed"));
    expect(fake.tables.payment_secrets[0]?.secrets).toMatchObject({ access_token: TOKEN }); // no hubo 4.º intento
  });

  it("guardado que sale en el 2.º reintento (3.er intento): guarda el token nuevo y no deja audit", async () => {
    const fake = createFakeDb(
      { mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [oauthSecrets(-60_000)], platform_secrets: [PLATFORM] },
      { faults: [{ table: "payment_secrets", op: "update", message: "connection reset", times: 2 }] },
    );
    vi.stubGlobal("fetch", oauthOk());
    const mp = createFakeMp({ [payPath]: { body: paymentApproved.mpResponse } });

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), createWh().wh, paymentDeps(fake.db, mp.fetchMp));

    expect(res.status).toBe(200);
    expect(fake.tables.payment_secrets[0]?.secrets).toMatchObject({ access_token: NEW_TOKEN, refresh_token: "TG-2" });
    expect(fake.tables.audit_logs.filter((a) => a.action === "mp_oauth_refresh_save_failed")).toEqual([]);
  });

  it("guardado que sale al primer reintento: sin audit; llamador NO estricto recibe el mismo valor de siempre", async () => {
    const fake = createFakeDb(
      { payment_secrets: [oauthSecrets(-60_000)], platform_secrets: [PLATFORM] },
      { faults: [{ table: "payment_secrets", op: "update", message: "deadlock detected", times: 1 }] },
    );
    vi.stubGlobal("fetch", oauthOk());

    const cred = await (real.tenantMpCredential as unknown as (
      db: WebhookDb,
      t: string,
      env: string,
      o: Record<string, unknown>,
    ) => Promise<unknown>)(fake.db, TENANT, "prod", { scopeStoreId: null });

    expect(cred).toEqual({ token: NEW_TOKEN, env: "prod", scopeStoreId: null, oauth: true });
    expect(fake.tables.audit_logs).toEqual([]);
    expect(fake.tables.payment_secrets[0]?.secrets).toMatchObject({ access_token: NEW_TOKEN, refresh_token: "TG-2" });
  });

  it("llamador no estricto con el guardado siempre fallando: devuelve el token nuevo (sin lanzar) y deja el audit", async () => {
    const fake = createFakeDb(
      { payment_secrets: [oauthSecrets(-60_000)], platform_secrets: [PLATFORM] },
      { faults: [{ table: "payment_secrets", op: "update", message: "connection reset" }] },
    );
    vi.stubGlobal("fetch", oauthOk());

    const cred = await (real.tenantMpCredential as unknown as (
      db: WebhookDb,
      t: string,
      env: string,
      o: Record<string, unknown>,
    ) => Promise<unknown>)(fake.db, TENANT, "prod", { scopeStoreId: null });

    expect(cred).toEqual({ token: NEW_TOKEN, env: "prod", scopeStoreId: null, oauth: true });
    expect(fake.writes.filter((w) => w.table === "payment_secrets")).toHaveLength(0); // ninguno salió
    expect(fake.tables.audit_logs.map((a) => a.action)).toEqual(["mp_oauth_refresh_save_failed"]);
  });

  // -------------------------------------------------------------------------
  // 2) Estado + auditoría atómicos (_mp_intent_transition).
  // -------------------------------------------------------------------------
  function orderSetup(faults: Fault[] = [], opts: { rpcMissing?: boolean } = {}) {
    const fake = createFakeDb(
      { mp_payment_intents: [orderIntentRow(orderProcessed.intent)], payment_secrets: [SECRETS], audit_logs: [] },
      { faults, ...opts },
    );
    const mp = createFakeMp({ [orderPath]: { body: orderProcessed.mpResponse } });
    vi.stubGlobal("fetch", mp.fetchMp);
    return { ...fake, mp };
  }

  it("acreditar usa la RPC atómica con la condición de siempre (salvo approved) y el payload del audit", async () => {
    const { db, rpcCalls, tables } = orderSetup();
    const { wh } = createWh();

    await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db));

    expect(rpcCalls).toEqual([
      {
        p_intent: orderProcessed.intent.id,
        p_status: "approved",
        p_mp_payment_id: "PAY01JQ4S4KY8HWQ6NA5PXB65B3D4",
        p_only_pending: false,
        p_audit_action: "mp_order_approved",
        p_actor: null,
        p_audit_after: {
          provider_key: "mercadopago_qr",
          mp_order_id: orderProcessed.intent.mp_order_id,
          mp_payment_id: "PAY01JQ4S4KY8HWQ6NA5PXB65B3D4",
          amount: 1500,
          env: "prod",
          source: "webhook",
          previous_status: "pending",
        },
      },
    ]);
    expect(tables.audit_logs).toHaveLength(1);
  });

  it("falla el audit dentro de la RPC: 503, el intent NO queda acreditado y no hay audit suelto; el reintento escribe los dos", async () => {
    const { db, tables } = orderSetup([{ table: "audit_logs", op: "insert", message: "audit chain locked", times: 1 }]);

    const first = createWh();
    const r1 = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), first.wh, ordersDeps(db));
    expect(await bodyOf(r1)).toEqual(RETRY_503);
    expect(String(first.state.failures[0])).toContain("audit chain locked");
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "pending" });
    expect(tables.audit_logs).toEqual([]);

    const second = createWh();
    const r2 = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), second.wh, ordersDeps(db));
    expect(await bodyOf(r2)).toEqual(OK_200);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(tables.audit_logs.map((a) => a.action)).toEqual(["mp_order_approved"]);
  });

  it("monto distinto: rechazo sólo desde pending + audit mp_order_amount_mismatch en la misma RPC", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [orderIntentRow(orderProcessed.intent, { amount: 1499.99 })],
      payment_secrets: [SECRETS],
      audit_logs: [],
    });
    vi.stubGlobal("fetch", createFakeMp({ [orderPath]: { body: orderProcessed.mpResponse } }).fetchMp);
    const { wh } = createWh();

    await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(fake.db));

    expect(fake.rpcCalls).toHaveLength(1);
    expect(fake.rpcCalls[0]).toMatchObject({ p_status: "rejected", p_only_pending: true, p_audit_action: "mp_order_amount_mismatch" });
    expect(fake.tables.audit_logs.map((a) => a.action)).toEqual(["mp_order_amount_mismatch"]);
  });

  it("base sin la migración (PGRST202): cae al update + audit de antes, lo loguea y acredita", async () => {
    const { db, tables, writes } = orderSetup([], { rpcMissing: true });
    const { wh } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(tables.audit_logs.map((a) => a.action)).toEqual(["mp_order_approved"]);
    expect(writes.map((w) => `${w.table}:${w.op}`)).toEqual(["mp_payment_intents:update", "audit_logs:insert"]);
    expect(console.error).toHaveBeenCalledWith(
      "[mp_orders] _mp_intent_transition no disponible, camino de dos pasos",
      expect.objectContaining({ intent: orderProcessed.intent.id, reason: "missing_rpc" }),
    );
  });

  type ApplyFn = (
    admin: WebhookDb,
    row: Row,
    order: unknown,
    actor: { userId: string | null; source: "poll" | "webhook" },
  ) => Promise<{ status: string }>;

  it("llamador no estricto (polling): la RPC falla → camino de dos pasos; lo devuelto coincide con lo guardado", async () => {
    // Falla sólo la primera escritura del intent (la RPC); el update viejo sale.
    const { db, tables } = orderSetup([{ table: "mp_payment_intents", op: "update", message: "statement timeout", times: 1 }]);
    const apply = real.applyOrderToIntent as unknown as ApplyFn;

    const res = await apply(db, orderIntentRow(orderProcessed.intent), orderProcessed.mpResponse, { userId: null, source: "poll" });

    expect(res.status).toBe("approved");
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(tables.audit_logs.map((a) => a.action)).toEqual(["mp_order_approved"]);
    expect(console.error).toHaveBeenCalledWith(
      "[mp_orders] _mp_intent_transition no disponible, camino de dos pasos",
      expect.objectContaining({ reason: "rpc_error" }),
    );
  });

  it("llamador no estricto: falla la RPC Y el update viejo → no lanza, devuelve el estado guardado (pending), sin audit", async () => {
    const { db, tables } = orderSetup([{ table: "mp_payment_intents", op: "update", message: "connection reset" }]);
    const apply = real.applyOrderToIntent as unknown as ApplyFn;

    const res = await apply(db, orderIntentRow(orderProcessed.intent), orderProcessed.mpResponse, { userId: null, source: "poll" });

    expect(res.status).toBe("pending");
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "pending" });
    expect(tables.audit_logs).toEqual([]);
  });

  it("estricto (webhook): un error de la RPC NO cae al camino viejo; 503 sin escribir", async () => {
    const { db, tables, writes } = orderSetup([{ table: "mp_payment_intents", op: "update", message: "statement timeout", times: 1 }]);
    const { wh } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(db));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(tables.mp_payment_intents[0]).toMatchObject({ status: "pending" });
    expect(writes).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 3) Aviso de una order antes de que se guarde mp_order_id.
  // -------------------------------------------------------------------------
  const T0 = 1763391600000;
  function unknownOrderRequest(o: { dateCreated?: string | null; ts?: string | null }) {
    const body: Record<string, unknown> = { ...orderProcessed.request.body };
    if (o.dateCreated === null) delete body.date_created;
    else if (o.dateCreated) body.date_created = o.dateCreated;
    const headers: Record<string, string> = { ...orderProcessed.request.headers };
    if (o.ts === null) delete headers["x-signature"];
    else if (o.ts) headers["x-signature"] = `ts=${o.ts},v1=${"0".repeat(64)}`;
    return toRequest("mp_orders_webhook", { ...orderProcessed.request, headers, body });
  }
  async function runUnknownOrder(req: Request, nowMs: number, mode: unknown = "off") {
    const fake = createFakeDb({
      mp_payment_intents: [orderIntentRow(orderProcessed.intent, { mp_order_id: null })],
      payment_secrets: [SECRETS],
      system_settings: [modeRow(mode)],
    });
    const mp = createFakeMp({ [orderPath]: { body: orderProcessed.mpResponse } });
    vi.stubGlobal("fetch", mp.fetchMp);
    const deps = ordersDeps(fake.db);
    deps.nowMs = () => nowMs;
    const { wh, state } = createWh();
    const res = await handleMpOrdersWebhook(req, wh, deps);
    return { res, state, mp, ...fake };
  }

  it("order desconocida con aviso reciente (< 10 min): 503 para que MP reintente, sin leer MP ni escribir", async () => {
    const req = unknownOrderRequest({ dateCreated: new Date(T0).toISOString(), ts: String(T0) });
    const { res, state, mp, writes } = await runUnknownOrder(req, T0 + 2 * 60_000);

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(state.notes).toEqual(["order_not_found_yet"]);
    expect(mp.calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("order desconocida fuera de la ventana (> 10 min): 200 como siempre", async () => {
    const req = unknownOrderRequest({ dateCreated: new Date(T0).toISOString(), ts: String(T0) });
    const { res, state, writes } = await runUnknownOrder(req, T0 + 11 * 60_000);

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(state.notes).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("la hora del aviso es la MÁS VIEJA entre date_created y ts (un ts nuevo de un reintento no estira la ventana)", async () => {
    const req = unknownOrderRequest({ dateCreated: new Date(T0).toISOString(), ts: String(T0 + 30 * 60_000) });
    const { res } = await runUnknownOrder(req, T0 + 31 * 60_000);
    expect(await bodyOf(res)).toEqual(OK_200);

    // ts en segundos, sin date_created: dentro de la ventana.
    const secs = unknownOrderRequest({ dateCreated: null, ts: String(Math.floor(T0 / 1000)) });
    const inWindow = await runUnknownOrder(secs, T0 + 60_000);
    expect(await bodyOf(inWindow.res)).toEqual(RETRY_503);
  });

  it("order desconocida sin hora del aviso (sin date_created ni x-signature): 200", async () => {
    const req = unknownOrderRequest({ dateCreated: null, ts: null });
    const { res } = await runUnknownOrder(req, T0);
    expect(await bodyOf(res)).toEqual(OK_200);
  });

  it("503 dentro de la ventana y, cuando mp_qr guardó mp_order_id, el reintento acredita", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [orderIntentRow(orderProcessed.intent, { mp_order_id: null })],
      payment_secrets: [SECRETS],
      audit_logs: [],
      system_settings: [modeRow("off")],
    });
    vi.stubGlobal("fetch", createFakeMp({ [orderPath]: { body: orderProcessed.mpResponse } }).fetchMp);
    const req = () => unknownOrderRequest({ dateCreated: new Date(T0).toISOString(), ts: String(T0) });
    const deps = ordersDeps(fake.db);
    deps.nowMs = () => T0 + 30_000;

    const r1 = await handleMpOrdersWebhook(req(), createWh().wh, deps);
    const row = fake.tables.mp_payment_intents[0];
    if (row) row.mp_order_id = orderProcessed.intent.mp_order_id; // mp_qr termina de guardar
    const r2 = await handleMpOrdersWebhook(req(), createWh().wh, deps);

    expect([r1.status, r2.status]).toEqual([503, 200]);
    expect(fake.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(fake.tables.audit_logs).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // 4) 401 con OAuth → refresh forzado (aunque expires_at diga vigente).
  // -------------------------------------------------------------------------
  it("mp_webhook: 401 con OAuth vigente → refresh forzado → relectura con el token nuevo y acredita", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [paymentIntentRow(intent)],
      payment_secrets: [oauthSecrets(24 * 3600_000)],
      platform_secrets: [PLATFORM],
    });
    const refresh = oauthOk();
    vi.stubGlobal("fetch", refresh);
    const auths: (string | undefined)[] = [];
    const fetchMp = vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      auths.push(init.headers.Authorization);
      return init.headers.Authorization === `Bearer ${NEW_TOKEN}`
        ? new Response(JSON.stringify(paymentApproved.mpResponse), { status: 200 })
        : new Response(JSON.stringify({ message: "invalid_token" }), { status: 401 });
    });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(fake.db, fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(auths).toEqual([`Bearer ${TOKEN}`, `Bearer ${NEW_TOKEN}`]);
    expect(fake.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(fake.tables.payment_secrets[0]?.secrets).toMatchObject({ access_token: NEW_TOKEN });
    expect(state).toMatchObject({ done: true, failures: [] });
  });

  it("mp_webhook: 401 → refresh forzado → 401 otra vez: 503 sin escribir (un solo refresh)", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [paymentIntentRow(intent)],
      payment_secrets: [oauthSecrets(24 * 3600_000)],
      platform_secrets: [PLATFORM],
    });
    const refresh = oauthOk();
    vi.stubGlobal("fetch", refresh);
    const mp = createFakeMp({ [payPath]: { status: 401, body: { message: "invalid_token" } } });
    const { wh, state } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(fake.db, mp.fetchMp));

    expect(await bodyOf(res)).toEqual(RETRY_503);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mp.calls.map((c) => c.auth)).toEqual([`Bearer ${TOKEN}`, `Bearer ${NEW_TOKEN}`]);
    expect(state.failures).toEqual(["MP /v1/payments respondió 401"]);
    expect(fake.writes.filter((w) => w.table === "mp_payment_intents")).toEqual([]);
  });

  it("mp_webhook: 401 con token manual no fuerza refresh (200 como antes)", async () => {
    const fake = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS], platform_secrets: [PLATFORM] });
    const refresh = oauthOk();
    vi.stubGlobal("fetch", refresh);
    const mp = createFakeMp({ [payPath]: { status: 401, body: {} } });

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), createWh().wh, paymentDeps(fake.db, mp.fetchMp));

    expect(res.status).toBe(200);
    expect(refresh).not.toHaveBeenCalled();
    expect(mp.calls).toHaveLength(1);
  });

  it("401 con OAuth y otra Edge ya rotó el token: usa el guardado SIN llamar a /oauth/token", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [paymentIntentRow(intent)],
      payment_secrets: [oauthSecrets(24 * 3600_000)],
      platform_secrets: [PLATFORM],
    });
    const refresh = oauthOk();
    vi.stubGlobal("fetch", refresh);
    const ROTATED = "APP_USR-rotado-por-otra-edge";
    const auths: (string | undefined)[] = [];
    const fetchMp = vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      auths.push(init.headers.Authorization);
      if (init.headers.Authorization === `Bearer ${ROTATED}`) {
        return new Response(JSON.stringify(paymentApproved.mpResponse), { status: 200 });
      }
      // Mientras tanto otra Edge rotó y guardó el token.
      const row = fake.tables.payment_secrets[0];
      if (row) {
        row.secrets = {
          ...(row.secrets as Row),
          access_token: ROTATED,
          refresh_token: "TG-otra",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        };
      }
      return new Response("{}", { status: 401 });
    });
    const { wh } = createWh();

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), wh, paymentDeps(fake.db, fetchMp));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(refresh).not.toHaveBeenCalled();
    expect(auths).toEqual([`Bearer ${TOKEN}`, `Bearer ${ROTATED}`]);
    expect(fake.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
  });

  it("401 persistente: el refresh forzado no se repite dentro de 60 s (cooldown) en los reintentos de MP", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [paymentIntentRow(intent)],
      payment_secrets: [oauthSecrets(24 * 3600_000)],
      platform_secrets: [PLATFORM],
    });
    const refresh = oauthOk();
    vi.stubGlobal("fetch", refresh);
    const mp = createFakeMp({ [payPath]: { status: 401, body: { message: "unauthorized" } } });

    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), createWh().wh, paymentDeps(fake.db, mp.fetchMp));
      statuses.push(res.status);
    }

    expect(statuses).toEqual([503, 503, 503]);
    expect(refresh).toHaveBeenCalledTimes(1); // sólo el primero rota el refresh_token
    expect(fake.tables.payment_secrets[0]?.secrets).toMatchObject({ access_token: NEW_TOKEN, refresh_token: "TG-2" });
  });

  it("cooldown también por updated_at de la fila (conexión / guardado reciente): no fuerza", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [paymentIntentRow(intent)],
      payment_secrets: [{ ...oauthSecrets(24 * 3600_000), updated_at: new Date(Date.now() - 10_000).toISOString() }],
      platform_secrets: [PLATFORM],
    });
    const refresh = oauthOk();
    vi.stubGlobal("fetch", refresh);
    const mp = createFakeMp({ [payPath]: { status: 401, body: {} } });

    const res = await handleMpWebhook(toRequest("mp_webhook", paymentApproved.request), createWh().wh, paymentDeps(fake.db, mp.fetchMp));

    expect(res.status).toBe(503);
    expect(refresh).not.toHaveBeenCalled();
    expect(mp.calls).toHaveLength(1);
  });

  it("mp_orders_webhook: 401 con OAuth vigente → refresh forzado → relectura y acredita", async () => {
    const fake = createFakeDb({
      mp_payment_intents: [orderIntentRow(orderProcessed.intent)],
      payment_secrets: [oauthSecrets(24 * 3600_000)],
      platform_secrets: [PLATFORM],
      audit_logs: [],
    });
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        const path = new URL(url).pathname;
        calls.push(`${path} ${init?.headers?.Authorization ?? ""}`.trim());
        if (path === "/oauth/token") {
          return new Response(JSON.stringify({ access_token: NEW_TOKEN, refresh_token: "TG-2", expires_in: 3600 }));
        }
        return init?.headers?.Authorization === `Bearer ${NEW_TOKEN}`
          ? new Response(JSON.stringify(orderProcessed.mpResponse), { status: 200 })
          : new Response("{}", { status: 401 });
      }),
    );
    const { wh, state } = createWh();

    const res = await handleMpOrdersWebhook(toRequest("mp_orders_webhook", orderProcessed.request), wh, ordersDeps(fake.db));

    expect(await bodyOf(res)).toEqual(OK_200);
    expect(calls).toEqual([`${orderPath} Bearer ${TOKEN}`, "/oauth/token", `${orderPath} Bearer ${NEW_TOKEN}`]);
    expect(fake.tables.mp_payment_intents[0]).toMatchObject({ status: "approved" });
    expect(fake.tables.audit_logs).toHaveLength(1);
    expect(state.failures).toEqual([]);
  });
});

describe("PAY-28 · mpNoticeTimeMs", () => {
  it("toma la más vieja entre date_created y ts (ms o s) y descarta lo ilegible o muy futuro", async () => {
    const { mpNoticeTimeMs } = await import("@/supabase/functions/_shared/mpWebhookHandlers");
    const now = 1763391600000;
    expect(mpNoticeTimeMs({ date_created: new Date(now - 5000).toISOString() }, `ts=${now},v1=x`, now)).toBe(now - 5000);
    expect(mpNoticeTimeMs({}, `ts=${Math.floor(now / 1000)},v1=x`, now)).toBe(now);
    expect(mpNoticeTimeMs({ date_created: "no es fecha" }, null, now)).toBeNull();
    expect(mpNoticeTimeMs(null, `ts=${now + 3_600_000},v1=x`, now)).toBeNull();
    expect(mpNoticeTimeMs(null, "v1=abc", now)).toBeNull();
  });
});

// ===========================================================================
// PAY-25 (ADR-300): links reutilizables (?link) y segundo pago de un link de un
// solo uso (deuda de ADR-297). Pagos de MP sintéticos.
// ===========================================================================
describe("PAY-25 · mp_webhook con ?link y pagos extra", () => {
  const LINK = "5a5a5a5a-1111-4222-8333-444444444444";
  const linkRow = (extra: Row = {}): Row => ({ id: LINK, tenant_id: TENANT, amount: 2500, mp_env: "prod", secret_store_id: null, ...extra });
  const linkDelivery = (pid: string, query = `link=${LINK}&env=prod&data.id=${pid}&type=payment`): Delivery => ({
    method: "POST",
    query,
    headers: { "content-type": "application/json" },
    body: { type: "payment", data: { id: pid } },
  });
  const mpPay = (pid: string, extra: Row = {}) => ({
    [`/v1/payments/${pid}`]: {
      body: { id: Number(pid), status: "approved", external_reference: LINK, transaction_amount: 2500, date_approved: "2026-12-31T10:00:00.000-03:00", ...extra },
    },
  });

  it("pago aprobado de un link fijo: re-lee el pago y lo registra una sola vez aunque MP avise 5 veces", async () => {
    const fake = createFakeDb({ payment_links: [linkRow()], payment_secrets: [SECRETS] });
    const mp = createFakeMp(mpPay("70000000001"));
    for (let i = 0; i < 5; i++) {
      const { wh, state } = createWh();
      const res = await handleMpWebhook(toRequest("mp_webhook", linkDelivery("70000000001")), wh, paymentDeps(fake.db, mp.fetchMp));
      expect(await bodyOf(res)).toEqual(OK_200);
      expect(state).toMatchObject({ tenant: TENANT, done: true, failures: [] });
    }
    expect(mp.calls[0]).toEqual({ url: "https://api.mercadopago.com/v1/payments/70000000001", auth: `Bearer ${TOKEN}` });
    expect(fake.rpcCalls).toHaveLength(5);
    expect(fake.rpcCalls[0]).toMatchObject({
      fn: "_payment_link_record",
      p_link: LINK,
      p_mp_payment_id: "70000000001",
      p_amount: 2500,
      p_paid_at: "2026-12-31T10:00:00.000-03:00",
      p_env: "prod",
    });
    const children = fake.tables.mp_payment_intents.filter((r) => r.link_id === LINK);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ purpose: "payment_link", status: "approved", mp_payment_id: "70000000001" });
  });

  it("dos pagos distintos del mismo link: dos registros", async () => {
    const fake = createFakeDb({ payment_links: [linkRow()], payment_secrets: [SECRETS] });
    const mp = createFakeMp({ ...mpPay("70000000011"), ...mpPay("70000000012") });
    for (const pid of ["70000000011", "70000000012"]) {
      const { wh } = createWh();
      await handleMpWebhook(toRequest("mp_webhook", linkDelivery(pid)), wh, paymentDeps(fake.db, mp.fetchMp));
    }
    expect(fake.tables.mp_payment_intents.filter((r) => r.link_id === LINK).map((r) => r.mp_payment_id)).toEqual([
      "70000000011",
      "70000000012",
    ]);
  });

  it("antifraude: otro external_reference o monto distinto en un link fijo → 200 sin registrar", async () => {
    const fake = createFakeDb({ payment_links: [linkRow()], payment_secrets: [SECRETS] });
    const other = createFakeMp(mpPay("70000000021", { external_reference: "otro" }));
    const r1 = createWh();
    expect(await bodyOf(await handleMpWebhook(toRequest("mp_webhook", linkDelivery("70000000021")), r1.wh, paymentDeps(fake.db, other.fetchMp)))).toEqual(OK_200);

    const log = { error: vi.fn() };
    const cheap = createFakeMp(mpPay("70000000022", { transaction_amount: 10 }));
    const r2 = createWh();
    expect(await bodyOf(await handleMpWebhook(toRequest("mp_webhook", linkDelivery("70000000022")), r2.wh, paymentDeps(fake.db, cheap.fetchMp, log)))).toEqual(OK_200);
    expect(r2.state.failures).toEqual(["amount_mismatch"]);
    expect(log.error).toHaveBeenCalledWith("[mp_webhook] link amount_mismatch (NOT recording)", expect.objectContaining({ paid: 10 }));
    expect(fake.rpcCalls).toHaveLength(0);
  });

  it("link de monto abierto: registra lo que pagó el cliente", async () => {
    const fake = createFakeDb({ payment_links: [linkRow({ amount: null })], payment_secrets: [SECRETS] });
    const mp = createFakeMp(mpPay("70000000031", { transaction_amount: 777.5 }));
    const { wh, state } = createWh();
    await handleMpWebhook(toRequest("mp_webhook", linkDelivery("70000000031")), wh, paymentDeps(fake.db, mp.fetchMp));
    expect(state.done).toBe(true);
    expect(fake.rpcCalls[0]).toMatchObject({ fn: "_payment_link_record", p_amount: 777.5 });
  });

  it("pago rechazado de un link: no registra nada", async () => {
    const fake = createFakeDb({ payment_links: [linkRow()], payment_secrets: [SECRETS] });
    const mp = createFakeMp(mpPay("70000000041", { status: "rejected" }));
    const { wh, state } = createWh();
    expect(await bodyOf(await handleMpWebhook(toRequest("mp_webhook", linkDelivery("70000000041")), wh, paymentDeps(fake.db, mp.fetchMp)))).toEqual(OK_200);
    expect(state.done).toBe(true);
    expect(fake.rpcCalls).toHaveLength(0);
  });

  it("link desconocido, id de link o de pago con formato inválido: 200 sin llamar a MP", async () => {
    const fake = createFakeDb({ payment_links: [], payment_secrets: [SECRETS] });
    const mp = createFakeMp(mpPay("70000000051"));
    for (const d of [
      linkDelivery("70000000051"),
      linkDelivery("70000000051", `link=no-es-uuid&data.id=70000000051&type=payment`),
      linkDelivery("abc", `link=${LINK}&data.id=abc&type=payment`),
    ]) {
      const { wh } = createWh();
      expect(await bodyOf(await handleMpWebhook(toRequest("mp_webhook", d), wh, paymentDeps(fake.db, mp.fetchMp)))).toEqual(OK_200);
    }
    expect(mp.calls).toHaveLength(0);
  });

  it("error de la base al registrar el pago del link: 503 para que MP reintente", async () => {
    const fake = createFakeDb(
      { payment_links: [linkRow()], payment_secrets: [SECRETS] },
      { faults: [{ table: "rpc", op: "insert", message: "db down", times: 1 }] },
    );
    const mp = createFakeMp(mpPay("70000000061"));
    const first = createWh();
    expect(await bodyOf(await handleMpWebhook(toRequest("mp_webhook", linkDelivery("70000000061")), first.wh, paymentDeps(fake.db, mp.fetchMp)))).toEqual(RETRY_503);
    const again = createWh();
    expect(await bodyOf(await handleMpWebhook(toRequest("mp_webhook", linkDelivery("70000000061")), again.wh, paymentDeps(fake.db, mp.fetchMp)))).toEqual(OK_200);
    expect(fake.tables.mp_payment_intents.filter((r) => r.link_id === LINK)).toHaveLength(1);
  });

  describe("link de un solo uso pagado dos veces (ADR-297)", () => {
    const intent = paymentApproved.intent;
    const secondPid = "91234567891";
    const second: Delivery = {
      ...paymentApproved.request,
      query: `intent=${intent.id}&data.id=${secondPid}&type=payment`,
      body: { ...paymentApproved.request.body, data: { id: secondPid } },
    };
    const routes = (extra: Row = {}) => ({
      [`/v1/payments/${paymentApproved.mpResponse.id}`]: { body: paymentApproved.mpResponse },
      [`/v1/payments/${secondPid}`]: { body: { ...paymentApproved.mpResponse, id: Number(secondPid), ...extra } },
    });

    it("el segundo pago aprobado queda registrado una vez como pago extra para revisar", async () => {
      const fake = createFakeDb({ mp_payment_intents: [paymentIntentRow(intent)], payment_secrets: [SECRETS] });
      const mp = createFakeMp(routes());
      const run = async (d: Delivery) => {
        const { wh, state } = createWh();
        const res = await bodyOf(await handleMpWebhook(toRequest("mp_webhook", d), wh, paymentDeps(fake.db, mp.fetchMp)));
        return { res, state };
      };
      expect((await run(paymentApproved.request)).res).toEqual(OK_200);
      // El primer pago, reentregado: no es un pago extra (no llama a la RPC).
      await run(paymentApproved.request);
      expect(fake.rpcCalls).toHaveLength(0);

      for (let i = 0; i < 3; i++) {
        const r = await run(second);
        expect(r.res).toEqual(OK_200);
        expect(r.state.done).toBe(true);
      }
      expect(fake.rpcCalls[0]).toMatchObject({ fn: "_mp_intent_extra_payment", p_intent: intent.id, p_mp_payment_id: secondPid, p_amount: 12000 });
      expect(fake.tables.mp_payment_intents[0]).toMatchObject({ status: "approved", mp_payment_id: "91234567890" });
      const extras = fake.tables.mp_payment_intents.filter((r) => r.purpose === "extra_payment");
      expect(extras).toHaveLength(1);
      expect(extras[0]).toMatchObject({ parent_intent_id: intent.id, mp_payment_id: secondPid, review_reason: "duplicate_payment" });
    });

    it("un segundo pago rechazado no se registra", async () => {
      const fake = createFakeDb({
        mp_payment_intents: [paymentIntentRow(intent, { status: "approved", mp_payment_id: "91234567890" })],
        payment_secrets: [SECRETS],
      });
      const mp = createFakeMp(routes({ status: "rejected" }));
      const { wh } = createWh();
      await handleMpWebhook(toRequest("mp_webhook", second), wh, paymentDeps(fake.db, mp.fetchMp));
      expect(fake.rpcCalls).toHaveLength(0);
      expect(fake.tables.mp_payment_intents).toHaveLength(1);
    });

    it("base sin la migración (PGRST202): 200 con el error registrado, como antes de PAY-25", async () => {
      const fake = createFakeDb(
        { mp_payment_intents: [paymentIntentRow(intent, { status: "approved", mp_payment_id: "91234567890" })], payment_secrets: [SECRETS] },
        { rpcMissing: true },
      );
      const mp = createFakeMp(routes());
      const log = { error: vi.fn() };
      const { wh, state } = createWh();
      expect(await bodyOf(await handleMpWebhook(toRequest("mp_webhook", second), wh, paymentDeps(fake.db, mp.fetchMp, log)))).toEqual(OK_200);
      expect(state.failures).toEqual(["extra_payment_rpc_missing"]);
      expect(log.error).toHaveBeenCalledWith("[mp_webhook] extra_payment_rpc_missing", expect.anything());
    });
  });
});
