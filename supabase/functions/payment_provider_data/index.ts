// =============================================================================
// Edge Function: payment_provider_data (ADR-061): "Datos del procesador" de un
// cobro, pedidos a la API del proveedor con la credencial que lo creó.
//
// Body: { payment_id?: uuid, intent_id?: uuid, refresh?: boolean }
//   * payment_id: cobro de una venta (payments.reference = id del intent).
//   * intent_id: intent sin venta (cobro sin venta en la conciliación).
//
// Resolución: intent → provider_key + ids del proveedor (mp_payment_id,
// mp_order_id, preference_id) + credencial exacta (secret_store_id, ADR-057)
// y ambiente del intent (mp_env). Normaliza con _shared/processorData.ts y
// guarda la foto en payment_provider_snapshots (service_role). Sin `refresh`
// devuelve la foto si tiene menos de 10 minutos; con `refresh`, como mucho una
// consulta cada 15 segundos por cobro.
//
// Proveedores con consulta: Mercado Pago (pagos y Orders, QR y Point), Payway,
// Nave (QR y Point), GO Cuotas, Clover (Fiserv), Getnet y, desde PAY-11
// (ADR-285), Mobbex, MODO, Pagos360, Ualá Bis, Viumi, Talo, dLocal Go y
// Directo, con la misma re-consulta que ya usan sus Edge de cobro (id guardado
// en el intent). Lo que el proveedor no informa queda null. Para estos medios
// el crudo se guarda sin datos de tarjeta ni del titular (scrubProcessorRaw).
// Otro proveedor responde `no_api` y el detalle muestra lo guardado en el POS.
//
// Seguridad: usuario autenticado con membresía activa en el negocio actual.
// Comisiones, impuestos, neto y pagador sólo para dueño o encargado (mismo
// criterio que la RLS de la tabla de fotos). Nunca devuelve el crudo.
// =============================================================================
import { authenticateTenantUser, requireTenantMember } from "../_shared/tenantAuth.ts";
import { MP_API, mpHeaders, tenantMpCredential } from "../_shared/mpAuth.ts";
import type { MpEnv } from "../_shared/mpOrders.ts";
import { loadProviderSecret } from "../_shared/paymentSecrets.ts";
import { paywayPaymentId, paywayV2Base } from "../_shared/payway.ts";
import { loadNaveConnection, fetchJson as naveFetch, channelOf } from "../_shared/nave_server.ts";
import { isSafeNaveId, naveApiBase } from "../_shared/nave.ts";
import { resolveOrder as goResolveOrder } from "../_shared/gocuotas.ts";
import { envOfIntent as goEnvOf, loadApiKeyScoped as goKey } from "../_shared/gocuotas_server.ts";
import { loadConnectionForIntent as cloverConn } from "../_shared/clover_server.ts";
import { cloverApiBase, isSafeCloverId } from "../_shared/clover.ts";
import { fetchGetnetOrderFor } from "../_shared/getnet.ts";
import { getnetAuth, loadGetnetSlot } from "../_shared/getnet_server.ts";
import { API_INFO_PATH, apiCredsOf, apiHeaders, isApiPaymentId, requestApiToken } from "../_shared/getnet_api.ts";
import { type ProcessorPaymentData, normalizeProcessorPayment, scrubProcessorRaw } from "../_shared/processorData.ts";
import { operationLookupUrls, pickOperationFromList, unwrapOperation } from "../_shared/mobbex.ts";
import { modoBase, modoCredentials, type ModoSecretsRaw, parseIntentionStatus } from "../_shared/modo.ts";
import { createModoClient } from "../_shared/modo_server.ts";
import { loadPagos360 } from "../_shared/pagos360_server.ts";
import * as uala from "../_shared/ualabis_server.ts";
import * as viumi from "../_shared/viumi_server.ts";
import * as talo from "../_shared/talo_server.ts";
import * as dlocal from "../_shared/dlocalgo_server.ts";
import * as directo from "../_shared/directo_server.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-ninja-scope",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CACHE_MS = 10 * 60 * 1000;
const MIN_REFRESH_MS = 15 * 1000;

// deno-lint-ignore no-explicit-any
type Admin = any;

type Intent = {
  id: string;
  tenant_id: string;
  provider_key: string;
  status: string;
  amount: number | string;
  mp_payment_id: string | null;
  mp_order_id: string | null;
  preference_id: string | null;
  point_device_id: string | null;
  mp_env: string | null;
  created_at: string;
  secret_store_id: string | null;
};

type Fetched = { ok: true; externalId: string; raw: unknown } | { ok: false; error: string; detail?: string };

const INTENT_COLS =
  "id, tenant_id, provider_key, status, amount, mp_payment_id, mp_order_id, preference_id, point_device_id, mp_env, created_at, secret_store_id";

// ── Fetch por proveedor ──────────────────────────────────────────────────────

async function fetchMercadoPago(admin: Admin, it: Intent): Promise<Fetched> {
  const cred = await tenantMpCredential(admin, it.tenant_id, (it.mp_env as MpEnv | null) ?? "prod", {
    scopeStoreId: it.secret_store_id,
  });
  if (!cred) return { ok: false, error: "not_connected" };
  const get = async (path: string) => {
    const r = await fetch(`${MP_API}${path}`, { headers: mpHeaders(cred.token) });
    return { ok: r.ok, status: r.status, body: await r.json().catch(() => null) };
  };

  let paymentId = it.mp_payment_id && /^\d+$/.test(it.mp_payment_id) ? it.mp_payment_id : null;
  // Orders API (QR dinámico y Point, ADR-032): el id del pago de la order es
  // PAY...; el de /v1/payments viene en reference_id.
  if (!paymentId && it.mp_order_id) {
    const o = await get(`/v1/orders/${encodeURIComponent(it.mp_order_id)}`);
    if (!o.ok) return { ok: false, error: "provider_error", detail: `order ${o.status}` };
    const pays = ((o.body as { transactions?: { payments?: { reference_id?: unknown; id?: unknown }[] } })
      ?.transactions?.payments ?? []);
    const ref = pays.map((p) => String(p.reference_id ?? "")).find((v) => /^\d+$/.test(v));
    if (!ref) return { ok: true, externalId: it.mp_order_id, raw: { order: o.body } };
    paymentId = ref;
  }
  if (!paymentId) return { ok: false, error: "no_external_id" };
  const p = await get(`/v1/payments/${paymentId}`);
  if (!p.ok) return { ok: false, error: p.status === 404 ? "not_found" : "provider_error", detail: `payment ${p.status}` };
  return { ok: true, externalId: paymentId, raw: p.body };
}

async function fetchPayway(admin: Admin, it: Intent): Promise<Fetched> {
  const sec = (await loadProviderSecret(admin, it.tenant_id, "payway", { scopeStoreId: it.secret_store_id }))
    ?.secrets as { private_apikey?: string } | undefined;
  if (!sec?.private_apikey) return { ok: false, error: "not_connected" };
  const paymentId = paywayPaymentId(it.mp_payment_id);
  if (!paymentId) return { ok: false, error: "no_external_id" };
  const { data: m } = await admin
    .from("tenant_payment_methods")
    .select("sandbox")
    .eq("tenant_id", it.tenant_id)
    .eq("provider_key", "payway")
    .maybeSingle();
  const r = await fetch(`${paywayV2Base(m?.sandbox)}/payments/${paymentId}`, {
    headers: { apikey: sec.private_apikey },
  });
  if (!r.ok) return { ok: false, error: r.status === 404 ? "not_found" : "provider_error", detail: `payway ${r.status}` };
  return { ok: true, externalId: paymentId, raw: await r.json().catch(() => null) };
}

async function fetchNave(admin: Admin, it: Intent): Promise<Fetched> {
  const conn = await loadNaveConnection(admin, it.tenant_id, { scopeStoreId: it.secret_store_id });
  if (!conn) return { ok: false, error: "not_connected" };
  if (!isSafeNaveId(it.mp_payment_id)) return { ok: false, error: "no_external_id" };
  const base = naveApiBase(conn.env, channelOf(it.provider_key));
  const r = await naveFetch(conn.client, "GET", `${base}/integrations/payments/${it.mp_payment_id}`);
  if (!r.ok) return { ok: false, error: "provider_error", detail: `nave ${r.status}` };
  return { ok: true, externalId: it.mp_payment_id, raw: r.body };
}

async function fetchGoCuotas(admin: Admin, it: Intent): Promise<Fetched> {
  const key = await goKey(admin, it.tenant_id, { scopeStoreId: it.secret_store_id });
  if (!key) return { ok: false, error: "not_connected" };
  const look = await goResolveOrder({
    env: goEnvOf(it),
    apiKey: key.key,
    intentId: it.id,
    createdAt: it.created_at,
    hintedOrderId: it.mp_payment_id ?? it.preference_id,
  });
  if (!look.ok) return { ok: false, error: "provider_error", detail: look.detail };
  if (!look.order) return { ok: false, error: "not_found" };
  const id = String((look.order as { id?: unknown }).id ?? it.mp_payment_id ?? it.id);
  return { ok: true, externalId: id, raw: look.order };
}

async function fetchClover(admin: Admin, it: Intent): Promise<Fetched> {
  const conn = await cloverConn(admin, it);
  if (!conn) return { ok: false, error: "not_connected" };
  if (!isSafeCloverId(it.mp_payment_id)) return { ok: false, error: "no_external_id" };
  const r = await conn.request(
    `${cloverApiBase(conn.env)}/v3/merchants/${conn.merchantId}/payments/${it.mp_payment_id}?expand=tender,cardTransaction`,
  );
  if (!r.ok) return { ok: false, error: "provider_error", detail: `clover ${r.status}` };
  return { ok: true, externalId: it.mp_payment_id, raw: await r.json().catch(() => null) };
}

async function fetchGetnet(admin: Admin, it: Intent): Promise<Fetched> {
  // Checkout propio (Checkout API, ADR-069): sin orden hosted, con el
  // payment_id que guardó getnet_checkout.
  if (!it.preference_id && isApiPaymentId(it.mp_payment_id)) {
    const apiRow = await loadGetnetSlot(admin, it.tenant_id, "checkout_api", { scopeStoreId: it.secret_store_id });
    const creds = apiCredsOf(apiRow?.secrets);
    if (!creds) return { ok: false, error: "not_connected" };
    const auth = await requestApiToken(creds);
    if (!auth.ok) return { ok: false, error: "provider_auth_failed" };
    const r = await fetch(`${auth.host}${API_INFO_PATH}/${it.mp_payment_id}`, {
      headers: apiHeaders(auth.token, { sellerId: creds.sellerId ?? auth.claims.sellerId }),
    }).catch(() => null);
    if (!r || !r.ok) return { ok: false, error: "provider_error", detail: `getnet ${r?.status ?? 0}` };
    return { ok: true, externalId: it.mp_payment_id, raw: await r.json().catch(() => null) };
  }
  const row = await loadGetnetSlot(admin, it.tenant_id, "web_checkout", { scopeStoreId: it.secret_store_id });
  if (!row) return { ok: false, error: "not_connected" };
  if (!it.preference_id) return { ok: false, error: "no_external_id" };
  const auth = await getnetAuth(admin, it.tenant_id, row, "payment_provider_data");
  if (!auth.ok) return { ok: false, error: "provider_auth_failed", detail: auth.detail };
  const r = await fetchGetnetOrderFor(auth.profile, auth.token, it.preference_id);
  if (!r.ok) return { ok: false, error: "provider_error", detail: r.detail };
  return { ok: true, externalId: it.preference_id, raw: r.order };
}

// ── PAY-11 (ADR-285): misma re-consulta que las Edge de cobro ────────────────

const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const scope = (it: Intent) => ({ scopeStoreId: it.secret_store_id });

async function fetchMobbex(admin: Admin, it: Intent): Promise<Fetched> {
  const sec = (await loadProviderSecret(admin, it.tenant_id, "mobbex", scope(it)))?.secrets as
    | { api_key?: string; access_token?: string }
    | undefined;
  if (!sec?.api_key || !sec.access_token) return { ok: false, error: "not_connected" };
  const headers = { "x-api-key": sec.api_key, "x-access-token": sec.access_token, Accept: "application/json" };
  // mp_payment_id = id real de la operación (el webhook nunca guarda el CHK).
  const opId = it.mp_payment_id && SAFE_ID_RE.test(it.mp_payment_id) && !/^CHK:/i.test(it.mp_payment_id)
    ? it.mp_payment_id
    : null;
  const [first, second] = operationLookupUrls(opId, it.id);
  const get = async (u: string) => {
    const r = await fetch(u, { headers });
    return r.ok ? await r.json().catch(() => null) : null;
  };
  if (opId && first) {
    const body = await get(first);
    if (unwrapOperation(body)?.reference === it.id) return { ok: true, externalId: opId, raw: body };
  }
  const listUrl = opId ? second : first;
  const list = listUrl ? await get(listUrl) : null;
  const op = pickOperationFromList(list, opId);
  if (!op || op.reference !== it.id || !op.id) return { ok: false, error: "not_found" };
  // Del listado sólo se guarda la operación elegida (no las otras del intent).
  const docs = ((list as { data?: { docs?: Record<string, unknown>[] } } | null)?.data?.docs ?? []);
  const doc = docs.find((d) => String(d?.uid ?? d?.id ?? "") === op.id) ?? null;
  return { ok: true, externalId: op.id, raw: doc ? { result: true, data: { docs: [doc] } } : null };
}

const MODO_BASES = {
  prod: Deno.env.get("MODO_API_BASE") ?? null,
  preprod: Deno.env.get("MODO_API_BASE_PREPROD") ?? null,
};

async function fetchModo(admin: Admin, it: Intent): Promise<Fetched> {
  const [sec, { data: m }] = await Promise.all([
    loadProviderSecret(admin, it.tenant_id, "modo", scope(it)),
    admin.from("tenant_payment_methods").select("sandbox").eq("tenant_id", it.tenant_id).eq("provider_key", "modo").maybeSingle(),
  ]);
  const creds = modoCredentials((sec?.secrets ?? null) as ModoSecretsRaw | null);
  if (!creds) return { ok: false, error: "not_connected" };
  if (!it.preference_id || !SAFE_ID_RE.test(it.preference_id)) return { ok: false, error: "no_external_id" };
  const client = createModoClient(modoBase(m?.sandbox, MODO_BASES), creds, { fetch: (u, i) => fetch(u, i) });
  const r = await client.getIntention(it.preference_id);
  if (!r.ok) return { ok: false, error: r.status === 404 ? "not_found" : "provider_error", detail: `modo ${r.status}` };
  const body = await r.json().catch(() => null);
  const view = parseIntentionStatus(body);
  if (view.extRef && view.extRef !== it.id) return { ok: false, error: "not_found" };
  return { ok: true, externalId: it.preference_id, raw: body };
}

async function fetchPagos360(admin: Admin, it: Intent): Promise<Fetched> {
  const conn = await loadPagos360(admin, it.tenant_id, scope(it));
  if (!conn) return { ok: false, error: "not_connected" };
  if (!it.preference_id || !/^[A-Za-z0-9_-]{1,80}$/.test(it.preference_id)) return { ok: false, error: "no_external_id" };
  const r = await fetch(`${conn.base}/payment-request/${it.preference_id}`, { headers: conn.headers });
  if (!r.ok) return { ok: false, error: r.status === 404 ? "not_found" : "provider_error", detail: `pagos360 ${r.status}` };
  return { ok: true, externalId: it.preference_id, raw: await r.json().catch(() => null) };
}

type ApiRes = { ok: true; value: unknown } | { ok: false; httpStatus: number; detail: string };

/** Ualá Bis, Viumi, Talo, dLocal Go y Directo: credencial del intent + GET por preference_id. */
function viaClient(
  load: (admin: Admin, tenantId: string, opts: { scopeStoreId: string | null }) => Promise<{ creds: unknown } | null>,
  get: (creds: unknown, it: Intent, id: string) => Promise<ApiRes>,
  name: string,
) {
  return async (admin: Admin, it: Intent): Promise<Fetched> => {
    const loaded = await load(admin, it.tenant_id, scope(it));
    if (!loaded) return { ok: false, error: "not_connected" };
    if (!it.preference_id) return { ok: false, error: "no_external_id" };
    const r = await get(loaded.creds, it, it.preference_id);
    if (!r.ok) {
      return { ok: false, error: r.httpStatus === 404 ? "not_found" : "provider_error", detail: `${name} ${r.httpStatus}` };
    }
    return { ok: true, externalId: it.preference_id, raw: r.value };
  };
}

// deno-lint-ignore no-explicit-any
type AnyCreds = any;

const fetchUala = viaClient(uala.loadCredsScoped, (c: AnyCreds, it, id) => uala.clientFor(c, uala.envOfIntent(it)).getOrder(id), "ualabis");
const fetchViumi = viaClient(viumi.loadCredsScoped, (c: AnyCreds, it, id) => viumi.clientFor(c, viumi.envOfIntent(it)).getOrder(id), "viumi");
const fetchTalo = viaClient(talo.loadCredsScoped, (c: AnyCreds, it, id) => talo.clientFor(c, talo.envOfIntent(it)).getPayment(id), "talo");
const fetchDlocal = viaClient(dlocal.loadCredsScoped, (c: AnyCreds, it, id) => dlocal.clientFor(c, dlocal.envOfIntent(it)).getPayment(id), "dlocalgo");
const fetchDirecto = viaClient(
  directo.loadCredsScoped,
  (c: AnyCreds, it, id) => directo.clientFor(c, directo.envOfIntent(it)).getOrderStatus(id),
  "directo",
);

/** Medios de PAY-11: el crudo se guarda sin datos de tarjeta ni del titular. */
const SCRUB_RAW = new Set(["mobbex", "modo", "pagos360", "ualabis", "viumi", "talo", "dlocalgo", "directo"]);

function fetcherFor(providerKey: string): ((admin: Admin, it: Intent) => Promise<Fetched>) | null {
  switch (providerKey) {
    case "mercadopago":
    case "mercadopago_point":
      return fetchMercadoPago;
    case "payway":
    case "payway_point":
      return fetchPayway;
    case "nave":
    case "nave_point":
      return fetchNave;
    case "gocuotas":
      return fetchGoCuotas;
    case "fiserv_point":
      return fetchClover;
    case "getnet":
      return fetchGetnet;
    case "mobbex":
      return fetchMobbex;
    case "modo":
      return fetchModo;
    case "pagos360":
      return fetchPagos360;
    case "ualabis":
      return fetchUala;
    case "viumi":
      return fetchViumi;
    case "talo":
      return fetchTalo;
    case "dlocalgo":
      return fetchDlocal;
    case "directo":
      return fetchDirecto;
    default:
      return null;
  }
}

/** Sin comisiones, neto ni pagador para quien no es dueño o encargado. */
function forRole(d: ProcessorPaymentData, manager: boolean): ProcessorPaymentData {
  if (manager) return d;
  return { ...d, fees: [], fee_total: 0, taxes_total: 0, net: null, payer: null };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  // SEC-27b: getUser + claim con el helper (401 / 400 no_tenant).
  const session = await authenticateTenantUser(req, { respond: json });
  if (session instanceof Response) return session;

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  // Miembro activo (no suspendido) del tenant de la sesión: 403 si no.
  const mem = await requireTenantMember(session, { respond: json });
  if (mem instanceof Response) return mem;
  const { user, tenantId, admin } = mem;
  const manager = mem.role === "owner" || mem.role === "manager";

  const paymentId = typeof b.payment_id === "string" && UUID_RE.test(b.payment_id) ? b.payment_id : null;
  let intentId = typeof b.intent_id === "string" && UUID_RE.test(b.intent_id) ? b.intent_id : null;
  if (!paymentId && !intentId) return json({ error: "invalid_args" }, 400);

  if (paymentId) {
    const { data: pay } = await admin
      .from("payments")
      .select("id, reference")
      .eq("id", paymentId)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (!pay) return json({ error: "payment_not_found" }, 404);
    const ref = String(pay.reference ?? "");
    if (UUID_RE.test(ref)) intentId = ref;
  }
  if (!intentId) return json({ status: "no_provider" });

  const { data: intent } = await admin
    .from("mp_payment_intents")
    .select(INTENT_COLS)
    .eq("id", intentId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (!intent) return json({ status: "no_provider" });
  const it = intent as Intent;

  const fetcher = fetcherFor(it.provider_key);
  if (!fetcher) return json({ status: "no_api", provider: it.provider_key });

  // Foto vigente.
  const { data: snaps } = await admin
    .from("payment_provider_snapshots")
    .select("id, external_id, normalized, fetched_at, error")
    .eq("tenant_id", tenantId)
    .eq("intent_id", it.id)
    .order("fetched_at", { ascending: false })
    .limit(1);
  const snap = (snaps ?? [])[0] as
    | { id: string; external_id: string; normalized: ProcessorPaymentData; fetched_at: string; error: string | null }
    | undefined;
  const age = snap ? Date.now() - Date.parse(snap.fetched_at) : Infinity;
  if (snap && !snap.error && (age < (b.refresh === true ? MIN_REFRESH_MS : CACHE_MS))) {
    return json({ status: "ok", cached: true, fetched_at: snap.fetched_at, data: forRole(snap.normalized, manager) });
  }

  let res: Fetched;
  try {
    res = await fetcher(admin, it);
  } catch (e) {
    res = { ok: false, error: "provider_error", detail: String(e).slice(0, 200) };
  }
  if (!res.ok) {
    // Si hay una foto anterior, se devuelve con el aviso.
    if (snap) {
      return json({
        status: "stale",
        error: res.error,
        fetched_at: snap.fetched_at,
        data: forRole(snap.normalized, manager),
      });
    }
    return json({ status: "error", error: res.error, detail: res.detail ?? null, provider: it.provider_key });
  }

  const normalized = normalizeProcessorPayment(it.provider_key, res.raw);
  if (!normalized.external_id) normalized.external_id = res.externalId;
  const now = new Date().toISOString();
  await admin.from("payment_provider_snapshots").upsert(
    {
      tenant_id: tenantId,
      ...(paymentId ? { payment_id: paymentId } : {}),
      intent_id: it.id,
      provider_key: it.provider_key,
      external_id: res.externalId,
      normalized,
      raw: SCRUB_RAW.has(it.provider_key) ? scrubProcessorRaw(res.raw) : res.raw,
      error: null,
      fetched_at: now,
      fetched_by: user.id,
    },
    { onConflict: "tenant_id,provider_key,external_id" },
  );
  return json({ status: "ok", cached: false, fetched_at: now, data: forRole(normalized, manager) });
});
