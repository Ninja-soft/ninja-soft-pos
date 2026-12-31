// =============================================================================
// Edge Function: settlements (ADR-061): conciliación de procesadores.
//
// Modos:
//   * Usuario (JWT, dueño o encargado, plan con conciliacion_procesadores):
//       { action: "sync",  provider: "mercadopago", from, to }  trae los pagos
//          de Mercado Pago del período por API (cada credencial del negocio y
//          de las sucursales, ADR-057), los guarda como líneas y cruza.
//       { action: "match", provider, from, to }  vuelve a cruzar (después de
//          importar un archivo o de vender) y devuelve los cobros del POS sin
//          línea ("Venta sin cobro").
//   * Cron diario (X-Cron-Secret == platform_secrets('internal_cron').token):
//       { mode: "cron" }  para cada negocio con Mercado Pago conectado, la
//          feature y la sincronización automática prendida: últimos 7 días
//          por fecha de creación + acreditaciones y pagos actualizados de los
//          últimos 3 días, y cruce de los últimos 40 días. Los negocios con
//          Mercado Pago y sin la conciliación (o con la automática apagada)
//          igual pasan por el barrido de contracargos, reclamos y devoluciones
//          (ADR-064, feature BASE alertas_contracargos): pagos actualizados en
//          los últimos 3 días. Además (PAY-19, ADR-295), cada negocio con
//          Ualá Bis conectado, la feature `ualabis`, la conciliación y la
//          automática de Ualá prendida: órdenes creadas en los últimos 7 días
//          y cruce de los últimos 40.
//
// Ualá Bis (PAY-19, ADR-295): { action: "sync", provider: "ualabis", from, to }
// trae las órdenes del período con GET /orders (paginado por last_search_key)
// con la credencial de cada alcance (payment_secrets 'ualabis', ADR-057; switch
// Sandbox del medio = stage). Sólo APPROVED y REFUNDED pasan a líneas
// (_shared/ualabisSettlements.ts, line_key = uuid de la orden). Un 401/403 deja
// la conexión marcada en settlement_sync_state (last_error
// 'ualabis_unauthorized') y sale, sin reintentar.
//
// Contracargos, reclamos y devoluciones (ADR-064): de cada pago traído se
// arman las disputas (_shared/paymentDisputes.ts), se completan los
// contracargos con GET /v1/chargebacks/{id} y se guardan con
// _payment_disputes_upsert, que vincula con la venta, audita y avisa.
//
// Mercado Pago: GET /v1/payments/search (range=date_created o
// money_release_date, sort asc, limit 100, offset) con la credencial de cada
// alcance (tenantMpCredential: OAuth con refresh o token manual; switch
// Sandbox del medio). Cada pago se normaliza con mpSettlementLine
// (comisiones e impuestos de charges_details / fee_details, neto,
// money_release_date y money_release_status).
//
// El cruce corre el motor puro _shared/settlementMatch.ts y escribe con la RPC
// _settlement_apply_matches (service_role), que valida aislamiento, marca
// conciliados los cobros que cierran (payments.reconciled_at, audit
// payments_reconciled con source 'settlement_auto') y no pisa líneas
// manuales ni revisadas.
//
// Deploy: verify_jwt = true (el cron manda el anon key como Bearer).
// =============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { MP_API, mpHeaders, tenantMpCredential } from "../_shared/mpAuth.ts";
import { mpSettlementLine, type SettlementLineInput } from "../_shared/processorData.ts";
import {
  type MatchLine,
  type PosCandidate,
  fileCandidateAllowed,
  fileCandidateRule,
  matchChanged,
  matchSettlement,
} from "../_shared/settlementMatch.ts";
import { type DisputeSyncResult, disputesEnabled, scanRecentPayments, syncDisputes } from "../_shared/disputesSync.ts";
import { verifyCronSecret } from "../_shared/cronAuth.ts";
import { withJobLog } from "../_shared/jobLog.ts";
import { clientFor, loadCredsScoped, loadEnv } from "../_shared/ualabis_server.ts";
import { collectUalaSettlementLines } from "../_shared/ualabisSettlements.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret, x-ninja-scope",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// deno-lint-ignore no-explicit-any
type Admin = any;

const DAY_MS = 86_400_000;
const MAX_RANGE_DAYS = 93;
const PAGE = 100;
const MAX_PAYMENTS_PER_SCOPE = 3000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** provider_key de los intents que liquida cada proveedor. */
const INTENT_PROVIDERS: Record<string, string[]> = {
  mercadopago: ["mercadopago", "mercadopago_point"],
  payway: ["payway", "payway_point"],
  nave: ["nave", "nave_point"],
  getnet: ["getnet", "getnet_point"],
  fiserv: ["fiserv_point"],
  gocuotas: ["gocuotas"],
  // ADR-162 (T21): cobros por intent de Ualá Bis, MODO y Directo.
  ualabis: ["ualabis"],
  modo: ["modo"],
  directo: ["directo"],
};

function parseRange(from: unknown, to: unknown): { from: Date; to: Date } | null {
  const f = new Date(String(from ?? ""));
  const t = new Date(String(to ?? ""));
  if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime()) || t < f) return null;
  if (t.getTime() - f.getTime() > MAX_RANGE_DAYS * DAY_MS) return null;
  return { from: f, to: t };
}

const chunk = <T>(xs: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

// ── Mercado Pago: traer pagos ────────────────────────────────────────────────

type SyncOutcome = {
  scope: string | null;
  fetched: number;
  saved: number;
  truncated: boolean;
  error?: string;
  disputes?: DisputeSyncResult;
};
type SearchRange = "date_created" | "money_release_date" | "date_last_updated";

async function mpScopes(admin: Admin, tenantId: string): Promise<(string | null)[]> {
  const { data, error } = await admin
    .from("payment_secrets")
    .select("store_id")
    .eq("tenant_id", tenantId)
    .eq("provider_key", "mercadopago");
  if (error) {
    // Base sin credenciales por sucursal: sólo la del negocio.
    return [null];
  }
  const set = new Set<string | null>(((data ?? []) as { store_id: string | null }[]).map((r) => r.store_id ?? null));
  return [...set];
}

async function searchMp(
  token: string,
  range: SearchRange,
  from: Date,
  to: Date,
): Promise<{ results: unknown[]; truncated: boolean; error?: string }> {
  const results: unknown[] = [];
  let offset = 0;
  while (offset < MAX_PAYMENTS_PER_SCOPE) {
    const q = new URLSearchParams({
      sort: range,
      criteria: "asc",
      range,
      begin_date: from.toISOString(),
      end_date: to.toISOString(),
      limit: String(PAGE),
      offset: String(offset),
    });
    const r = await fetch(`${MP_API}/v1/payments/search?${q.toString()}`, { headers: mpHeaders(token) });
    if (!r.ok) {
      return { results, truncated: false, error: `mp_search_${r.status}: ${(await r.text()).slice(0, 200)}` };
    }
    const body = (await r.json().catch(() => null)) as { results?: unknown[]; paging?: { total?: number } } | null;
    const page = body?.results ?? [];
    results.push(...page);
    const total = Number(body?.paging?.total ?? 0);
    offset += PAGE;
    if (page.length < PAGE || offset >= total) return { results, truncated: false };
  }
  return { results, truncated: true };
}

async function saveLines(
  admin: Admin,
  tenantId: string,
  scope: string | null,
  importId: string | null,
  lines: SettlementLineInput[],
): Promise<number> {
  let saved = 0;
  for (const part of chunk(lines, 200)) {
    const rows = part.map((l) => ({ ...l, tenant_id: tenantId, scope_store_id: scope, import_id: importId }));
    const { error } = await admin
      .from("settlement_lines")
      .upsert(rows, { onConflict: "tenant_id,provider_key,line_key" });
    if (error) throw new Error(`save_failed: ${error.message}`);
    saved += part.length;
  }
  return saved;
}

async function syncMercadoPago(
  admin: Admin,
  tenantId: string,
  windows: { range: SearchRange; from: Date; to: Date }[],
  actor: string | null,
  withDisputes = false,
): Promise<SyncOutcome[]> {
  const out: SyncOutcome[] = [];
  for (const scope of await mpScopes(admin, tenantId)) {
    const cred = await tenantMpCredential(admin, tenantId, undefined, { scopeStoreId: scope });
    const main = windows[0]!;
    if (!cred) {
      out.push({ scope, fetched: 0, saved: 0, truncated: false, error: "not_connected" });
      await admin.from("settlement_sync_state").upsert(
        {
          tenant_id: tenantId,
          provider_key: "mercadopago",
          scope_store_id: scope,
          last_sync_at: new Date().toISOString(),
          last_status: "error",
          last_error: "not_connected",
          updated_at: new Date().toISOString(),
        },
        { onConflict: "tenant_id,provider_key,scope_store_id" },
      );
      continue;
    }
    const byId = new Map<string, SettlementLineInput>();
    const rawById = new Map<string, unknown>();
    let fetched = 0;
    let truncated = false;
    let error: string | undefined;
    for (const w of windows) {
      const res = await searchMp(cred.token, w.range, w.from, w.to);
      fetched += res.results.length;
      truncated ||= res.truncated;
      if (res.error) error = res.error;
      for (const raw of res.results) {
        const rid = (raw as { id?: unknown } | null)?.id;
        if (rid != null) rawById.set(String(rid), raw);
        const line = mpSettlementLine(raw);
        if (line) byId.set(line.line_key, line);
      }
    }
    const lines = [...byId.values()];
    let importId: string | null = null;
    if (lines.length > 0) {
      const { data: imp } = await admin
        .from("settlement_imports")
        .insert({
          tenant_id: tenantId,
          provider_key: "mercadopago",
          source: "api",
          scope_store_id: scope,
          period_from: main.from.toISOString().slice(0, 10),
          period_to: main.to.toISOString().slice(0, 10),
          row_count: lines.length,
          meta: { fetched, truncated, env: cred.env, windows: windows.map((w) => w.range) },
          created_by: actor,
        })
        .select("id")
        .single();
      importId = (imp as { id?: string } | null)?.id ?? null;
    }
    const saved = await saveLines(admin, tenantId, scope, importId, lines);
    await admin.from("settlement_sync_state").upsert(
      {
        tenant_id: tenantId,
        provider_key: "mercadopago",
        scope_store_id: scope,
        last_sync_at: new Date().toISOString(),
        last_from: main.from.toISOString(),
        last_to: main.to.toISOString(),
        last_status: error ? "partial" : truncated ? "truncated" : "ok",
        last_error: error ?? null,
        last_count: saved,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "tenant_id,provider_key,scope_store_id" },
    );
    // Contracargos, reclamos y devoluciones de estos pagos (ADR-064).
    let disputes: DisputeSyncResult | undefined;
    if (withDisputes) {
      disputes = await syncDisputes(admin, tenantId, scope, cred.token, [...rawById.values()], actor).catch(
        (e): DisputeSyncResult => ({ items: 0, inserted: 0, updated: 0, notified: 0, error: String(e).slice(0, 200) }),
      );
    }
    out.push({ scope, fetched, saved, truncated, ...(error ? { error } : {}), ...(disputes ? { disputes } : {}) });
  }
  return out;
}

// ── Ualá Bis: traer órdenes (PAY-19) ────────────────────────────────────────

async function providerScopes(admin: Admin, tenantId: string, provider: string): Promise<(string | null)[]> {
  const { data, error } = await admin
    .from("payment_secrets")
    .select("store_id")
    .eq("tenant_id", tenantId)
    .eq("provider_key", provider);
  if (error) return [null];
  const set = new Set<string | null>(((data ?? []) as { store_id: string | null }[]).map((r) => r.store_id ?? null));
  return set.size > 0 ? [...set] : [null];
}

async function setSyncState(
  admin: Admin,
  tenantId: string,
  provider: string,
  scope: string | null,
  fields: Record<string, unknown>,
) {
  const now = new Date().toISOString();
  await admin.from("settlement_sync_state").upsert(
    { tenant_id: tenantId, provider_key: provider, scope_store_id: scope, last_sync_at: now, updated_at: now, ...fields },
    { onConflict: "tenant_id,provider_key,scope_store_id" },
  );
}

async function syncUalaBis(admin: Admin, tenantId: string, from: Date, to: Date, actor: string | null): Promise<SyncOutcome[]> {
  const out: SyncOutcome[] = [];
  const env = await loadEnv(admin, tenantId);
  for (const scope of await providerScopes(admin, tenantId, "ualabis")) {
    const loaded = await loadCredsScoped(admin, tenantId, { scopeStoreId: scope });
    if (!loaded) {
      out.push({ scope, fetched: 0, saved: 0, truncated: false, error: "not_connected" });
      await setSyncState(admin, tenantId, "ualabis", scope, { last_status: "error", last_error: "not_connected" });
      continue;
    }
    const res = await collectUalaSettlementLines(clientFor(loaded.creds, env), from, to);
    if (res.unauthorized) {
      // Credencial rechazada: se marca la conexión y se sale (sin reintento).
      out.push({ scope, fetched: 0, saved: 0, truncated: false, error: "ualabis_unauthorized" });
      await setSyncState(admin, tenantId, "ualabis", scope, {
        last_from: from.toISOString(),
        last_to: to.toISOString(),
        last_status: "error",
        last_error: "ualabis_unauthorized",
        last_count: 0,
      });
      continue;
    }
    let importId: string | null = null;
    if (res.lines.length > 0) {
      const { data: imp } = await admin
        .from("settlement_imports")
        .insert({
          tenant_id: tenantId,
          provider_key: "ualabis",
          source: "api",
          scope_store_id: scope,
          period_from: from.toISOString().slice(0, 10),
          period_to: to.toISOString().slice(0, 10),
          row_count: res.lines.length,
          meta: { fetched: res.fetched, pages: res.pages, truncated: res.truncated, env },
          created_by: actor,
        })
        .select("id")
        .single();
      importId = (imp as { id?: string } | null)?.id ?? null;
    }
    const saved = await saveLines(admin, tenantId, scope, importId, res.lines);
    await setSyncState(admin, tenantId, "ualabis", scope, {
      last_from: from.toISOString(),
      last_to: to.toISOString(),
      last_status: res.error ? "partial" : res.truncated ? "truncated" : "ok",
      last_error: res.error ?? null,
      last_count: saved,
    });
    out.push({ scope, fetched: res.fetched, saved, truncated: res.truncated, ...(res.error ? { error: res.error } : {}) });
  }
  return out;
}

/**
 * Sólo contracargos, reclamos y devoluciones (negocios sin la conciliación):
 * pagos actualizados en la ventana, con cada credencial del negocio.
 */
async function scanDisputesOnly(admin: Admin, tenantId: string, from: Date, to: Date): Promise<DisputeSyncResult[]> {
  const out: DisputeSyncResult[] = [];
  for (const scope of await mpScopes(admin, tenantId)) {
    const cred = await tenantMpCredential(admin, tenantId, undefined, { scopeStoreId: scope });
    if (!cred) continue;
    const res = await scanRecentPayments(cred.token, from, to);
    const r = await syncDisputes(admin, tenantId, scope, cred.token, res.results, null);
    out.push(res.error ? { ...r, error: r.error ?? res.error } : r);
  }
  return out;
}

// ── Cruce ────────────────────────────────────────────────────────────────────

type PayRow = {
  id: string;
  sale_id: string;
  amount: number | string;
  method: string;
  reference: string | null;
  created_at: string;
  card_voucher: Record<string, unknown> | null;
  sales: { status: string; created_at: string } | null;
};

const PAY_COLS = "id, sale_id, amount, method, reference, created_at, card_voucher, sales(status, created_at)";

const vstr = (v: Record<string, unknown> | null, k: string) => {
  const x = v?.[k];
  return typeof x === "string" || typeof x === "number" ? String(x) : null;
};

/** Cobros del POS candidatos para un proveedor y período (con margen). */
async function loadCandidates(admin: Admin, tenantId: string, provider: string, from: Date, to: Date): Promise<PosCandidate[]> {
  const lo = new Date(from.getTime() - 3 * DAY_MS).toISOString();
  const hi = new Date(to.getTime() + 3 * DAY_MS).toISOString();
  const out: PosCandidate[] = [];
  const seenPayments = new Set<string>();

  // 1) Intents aprobados del proveedor y sus cobros.
  const keys = INTENT_PROVIDERS[provider] ?? [];
  if (keys.length > 0) {
    const { data: intents } = await admin
      .from("mp_payment_intents")
      .select("id, provider_key, amount, mp_payment_id, mp_order_id, preference_id, sale_id, created_at")
      .eq("tenant_id", tenantId)
      .in("provider_key", keys)
      .eq("status", "approved")
      .gte("created_at", lo)
      .lte("created_at", hi)
      .limit(10000);
    const list = (intents ?? []) as {
      id: string;
      provider_key: string;
      amount: number | string;
      mp_payment_id: string | null;
      mp_order_id: string | null;
      preference_id: string | null;
      sale_id: string | null;
      created_at: string;
    }[];
    const payByRef = new Map<string, PayRow>();
    for (const part of chunk(list.map((i) => i.id), 150)) {
      const { data: pays } = await admin
        .from("payments")
        .select(PAY_COLS)
        .eq("tenant_id", tenantId)
        .in("reference", part);
      for (const p of (pays ?? []) as PayRow[]) if (p.reference) payByRef.set(p.reference, p);
    }
    for (const i of list) {
      const p = payByRef.get(i.id);
      const order = i.mp_order_id ?? (provider === "getnet" || provider === "gocuotas" ? i.preference_id : null);
      if (p) {
        seenPayments.add(p.id);
        out.push({
          payment_id: p.id,
          sale_id: p.sale_id,
          intent_id: i.id,
          provider_key: i.provider_key,
          amount: Number(p.amount),
          created_at: p.created_at,
          provider_payment_id: i.mp_payment_id,
          provider_order_id: order,
          lote: vstr(p.card_voucher, "lote"),
          cupon: vstr(p.card_voucher, "cupon"),
          autorizacion: vstr(p.card_voucher, "autorizacion"),
          comercio: vstr(p.card_voucher, "comercio"),
          last4: vstr(p.card_voucher, "ultimos4"),
          sale_voided: p.sales?.status === "voided",
        });
      } else if (!i.sale_id) {
        out.push({
          payment_id: null,
          sale_id: null,
          intent_id: i.id,
          provider_key: i.provider_key,
          amount: Number(i.amount),
          created_at: i.created_at,
          provider_payment_id: i.mp_payment_id,
          provider_order_id: order,
        });
      }
    }
  }

  // 2) Mercado Pago: ventas registradas con el id del pago como referencia
  //    ("Crear venta" desde la conciliación o carga manual).
  if (provider === "mercadopago") {
    const { data: pays } = await admin
      .from("payments")
      .select(PAY_COLS)
      .eq("tenant_id", tenantId)
      .eq("method", "qr")
      .gte("created_at", lo)
      .lte("created_at", hi)
      .limit(10000);
    for (const p of (pays ?? []) as PayRow[]) {
      if (seenPayments.has(p.id) || !p.reference || !/^\d{6,}$/.test(p.reference)) continue;
      seenPayments.add(p.id);
      out.push({
        payment_id: p.id,
        sale_id: p.sale_id,
        intent_id: null,
        provider_key: "mercadopago",
        amount: Number(p.amount),
        created_at: p.created_at,
        provider_payment_id: p.reference,
        sale_voided: p.sales?.status === "voided",
      });
    }
  }

  // 3) Por archivo: tarjetas con débito y crédito cuyo cupón no diga otro
  //    adquirente; Ualá Bis, MODO, Transferencias y Directo sólo con su propio
  //    medio (T21, ADR-162: nunca contra un cobro con tarjeta por monto y día).
  const rule = fileCandidateRule(provider);
  if (rule) {
    const { data: pays } = await admin
      .from("payments")
      .select(PAY_COLS)
      .eq("tenant_id", tenantId)
      .in("method", rule.methods)
      .gte("created_at", lo)
      .lte("created_at", hi)
      .limit(20000);
    for (const p of (pays ?? []) as PayRow[]) {
      if (seenPayments.has(p.id)) continue;
      const acq = vstr(p.card_voucher, "adquirente");
      if (!fileCandidateAllowed(rule, p.method, acq)) continue;
      if (p.reference && UUID_RE.test(p.reference)) continue; // de un intent de otro proveedor
      seenPayments.add(p.id);
      out.push({
        payment_id: p.id,
        sale_id: p.sale_id,
        intent_id: null,
        provider_key: acq,
        amount: Number(p.amount),
        created_at: p.created_at,
        lote: vstr(p.card_voucher, "lote"),
        cupon: vstr(p.card_voucher, "cupon"),
        autorizacion: vstr(p.card_voucher, "autorizacion"),
        comercio: vstr(p.card_voucher, "comercio"),
        last4: vstr(p.card_voucher, "ultimos4"),
        sale_voided: p.sales?.status === "voided",
      });
    }
  }
  return out;
}

const LINE_COLS =
  "id, provider_key, external_id, order_id, external_reference, operation_at, gross, refunded, status, lote, cupon, autorizacion, comercio, last4, match_status, match_method, payment_id, intent_id, diff_amount";

async function runMatch(
  admin: Admin,
  tenantId: string,
  provider: string,
  from: Date,
  to: Date,
  actor: string | null,
) {
  const { data: lineRows, error } = await admin
    .from("settlement_lines")
    .select(LINE_COLS)
    .eq("tenant_id", tenantId)
    .eq("provider_key", provider)
    .gte("operation_at", from.toISOString())
    .lte("operation_at", to.toISOString())
    .limit(20000);
  if (error) throw new Error(`lines_failed: ${error.message}`);
  const lines = ((lineRows ?? []) as MatchLine[]).map((l) => ({ ...l, gross: Number(l.gross), refunded: Number(l.refunded ?? 0), diff_amount: Number(l.diff_amount ?? 0) }));
  const candidates = await loadCandidates(admin, tenantId, provider, from, to);

  // Los cobros ya fijados a mano en líneas FUERA del período no son candidatos.
  const { data: pinned } = await admin
    .from("settlement_lines")
    .select("payment_id")
    .eq("tenant_id", tenantId)
    .not("payment_id", "is", null)
    .or(`operation_at.lt.${from.toISOString()},operation_at.gt.${to.toISOString()}`)
    .limit(20000);
  const taken = new Set(((pinned ?? []) as { payment_id: string }[]).map((r) => r.payment_id));
  const pool = candidates.filter((c) => !c.payment_id || !taken.has(c.payment_id));

  const res = matchSettlement(lines, pool);
  const prev = new Map(lines.map((l) => [l.id, l]));
  const changed = res.lines.filter((m) => {
    const p = prev.get(m.line_id);
    return p && p.match_method !== "manual" && p.match_status !== "ignored" && matchChanged(p, m);
  });
  let applied = { updated: 0, reconciled: 0, unreconciled: 0 };
  for (const part of chunk(changed, 300)) {
    const { data, error: rpcErr } = await admin.rpc("_settlement_apply_matches", {
      p_tenant: tenantId,
      p_matches: part,
      p_actor: actor,
    });
    if (rpcErr) throw new Error(`apply_failed: ${rpcErr.message}`);
    const d = data as typeof applied;
    applied = {
      updated: applied.updated + (d?.updated ?? 0),
      reconciled: applied.reconciled + (d?.reconciled ?? 0),
      unreconciled: applied.unreconciled + (d?.unreconciled ?? 0),
    };
  }
  // Venta sin cobro: sólo los cobros del período pedido (no los del margen).
  const unmatched = res.unmatchedPayments.filter((c) => {
    const t = Date.parse(c.created_at);
    return t >= from.getTime() && t <= to.getTime();
  });
  return { lines: lines.length, candidates: pool.length, ...applied, unmatched_payments: unmatched };
}

// ── Cron ─────────────────────────────────────────────────────────────────────

async function runCron(admin: Admin) {
  const t0 = performance.now();
  const { data: rows } = await admin.from("payment_secrets").select("tenant_id").eq("provider_key", "mercadopago");
  const tenants = [...new Set(((rows ?? []) as { tenant_id: string }[]).map((r) => r.tenant_id))];
  const { data: states } = await admin
    .from("settlement_sync_state")
    .select("tenant_id, auto_sync")
    .eq("provider_key", "mercadopago")
    .is("scope_store_id", null);
  const off = new Set(((states ?? []) as { tenant_id: string; auto_sync: boolean }[]).filter((s) => !s.auto_sync).map((s) => s.tenant_id));

  let synced = 0;
  let skipped = 0;
  let failed = 0;
  let disputesOnly = 0;
  const now = new Date();
  const recent = new Date(now.getTime() - 3 * DAY_MS);
  for (const tenantId of tenants) {
    if (performance.now() - t0 > 100_000) break; // presupuesto de la corrida
    const alerts = await disputesEnabled(admin, tenantId);
    let conc = false;
    if (!off.has(tenantId)) {
      const { data: allowed } = await admin.rpc("tenant_has_feature_for", {
        p_tenant: tenantId,
        p_key: "conciliacion_procesadores",
      });
      conc = allowed === true;
    }
    if (!conc && !alerts) {
      skipped++;
      continue;
    }
    try {
      if (conc) {
        await syncMercadoPago(
          admin,
          tenantId,
          [
            { range: "date_created", from: new Date(now.getTime() - 7 * DAY_MS), to: now },
            { range: "money_release_date", from: recent, to: now },
            // Contracargos, reclamos y devoluciones de ventas viejas (ADR-064).
            { range: "date_last_updated", from: recent, to: now },
          ],
          null,
          alerts,
        );
        await runMatch(admin, tenantId, "mercadopago", new Date(now.getTime() - 40 * DAY_MS), now, null);
        synced++;
      } else {
        await scanDisputesOnly(admin, tenantId, recent, now);
        disputesOnly++;
      }
    } catch (e) {
      failed++;
      console.error(JSON.stringify({ fn: "settlements", tenant: tenantId, error: String(e).slice(0, 200) }));
    }
  }
  const uala = await runUalaCron(admin, t0, now);
  const out = {
    tenants: tenants.length,
    synced,
    ualabis: uala,
    disputes_only: disputesOnly,
    skipped,
    failed,
    ms: Math.round(performance.now() - t0),
  };
  console.log(JSON.stringify({ fn: "settlements", mode: "cron", ...out }));
  return out;
}

/**
 * PAY-19: negocios con Ualá Bis conectado, la feature `ualabis`, la
 * conciliación y la automática de Ualá prendida. Comparte el presupuesto de la
 * corrida con Mercado Pago.
 */
async function runUalaCron(admin: Admin, t0: number, now: Date) {
  const { data: rows } = await admin.from("payment_secrets").select("tenant_id").eq("provider_key", "ualabis");
  const tenants = [...new Set(((rows ?? []) as { tenant_id: string }[]).map((r) => r.tenant_id))];
  const { data: states } = await admin
    .from("settlement_sync_state")
    .select("tenant_id, auto_sync")
    .eq("provider_key", "ualabis")
    .is("scope_store_id", null);
  const off = new Set(((states ?? []) as { tenant_id: string; auto_sync: boolean }[]).filter((s) => !s.auto_sync).map((s) => s.tenant_id));
  let synced = 0;
  let skipped = 0;
  let failed = 0;
  for (const tenantId of tenants) {
    if (performance.now() - t0 > 130_000) break; // presupuesto de la corrida
    if (off.has(tenantId)) {
      skipped++;
      continue;
    }
    const [{ data: conc }, { data: uala }] = await Promise.all([
      admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "conciliacion_procesadores" }),
      admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "ualabis" }),
    ]);
    if (conc !== true || uala !== true) {
      skipped++;
      continue;
    }
    try {
      const scopes = await syncUalaBis(admin, tenantId, new Date(now.getTime() - 7 * DAY_MS), now, null);
      if (scopes.some((s) => s.error !== "not_connected" && s.error !== "ualabis_unauthorized")) {
        await runMatch(admin, tenantId, "ualabis", new Date(now.getTime() - 40 * DAY_MS), now, null);
      }
      synced++;
    } catch (e) {
      failed++;
      console.error(JSON.stringify({ fn: "settlements", provider: "ualabis", tenant: tenantId, error: String(e).slice(0, 200) }));
    }
  }
  return { tenants: tenants.length, synced, skipped, failed };
}

// ── Handler ──────────────────────────────────────────────────────────────────

Deno.serve(withJobLog("settlements-sync", async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  // Cron: autenticación por secreto interno.
  const cronSecret = req.headers.get("X-Cron-Secret") ?? "";
  if (b.mode === "cron" || cronSecret) {
    if (!cronSecret) return json({ error: "forbidden" }, 403);
    const auth = await verifyCronSecret(admin, cronSecret, "settlements");
    if (!auth.ok) return json({ error: auth.error }, auth.status);
    return json(await runCron(admin));
  }

  // Usuario.
  const userClient = createClient(url, anonKey, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    auth: { persistSession: false },
  });
  const {
    data: { user },
    error: authErr,
  } = await userClient.auth.getUser();
  if (authErr || !user) return json({ error: "unauthorized" }, 401);
  const tenantId = (user.app_metadata as { current_tenant_id?: string } | null)?.current_tenant_id;
  if (!tenantId) return json({ error: "no_tenant" }, 400);

  // Dueño o encargado operativo (misma regla que las RPC) y plan.
  const { data: isManager } = await userClient.rpc("is_tenant_manager");
  if (isManager !== true) return json({ error: "forbidden" }, 403);
  const { data: allowed } = await admin.rpc("tenant_has_feature_for", {
    p_tenant: tenantId,
    p_key: "conciliacion_procesadores",
  });
  if (allowed !== true) return json({ error: "feature_not_in_plan" }, 403);

  const action = String(b.action ?? "");
  const provider = String(b.provider ?? "");
  if (!/^[a-z0-9_]{2,40}$/.test(provider)) return json({ error: "invalid_provider" }, 400);
  const range = parseRange(b.from, b.to);
  if (!range) return json({ error: "invalid_range" }, 400);

  try {
    if (action === "sync") {
      if (provider !== "mercadopago" && provider !== "ualabis") return json({ error: "provider_without_api" }, 400);
      if (provider === "ualabis") {
        const { data: hasUala } = await admin.rpc("tenant_has_feature_for", { p_tenant: tenantId, p_key: "ualabis" });
        if (hasUala !== true) return json({ error: "feature_not_in_plan" }, 403);
      }
      const scopes =
        provider === "ualabis"
          ? await syncUalaBis(admin, tenantId, range.from, range.to, user.id)
          : await syncMercadoPago(
              admin,
              tenantId,
              [{ range: "date_created", from: range.from, to: range.to }],
              user.id,
              await disputesEnabled(admin, tenantId),
            );
      if (scopes.every((s) => s.error === "not_connected")) {
        return json({ error: "not_connected", scopes }, 400);
      }
      if (scopes.every((s) => s.error === "ualabis_unauthorized")) {
        return json({ error: "ualabis_unauthorized", scopes }, 400);
      }
      const match = await runMatch(admin, tenantId, provider, range.from, range.to, user.id);
      await admin.from("audit_logs").insert({
        tenant_id: tenantId,
        actor_user_id: user.id,
        entity_type: "settlement_sync_state",
        action: "settlement_synced",
        after_data: {
          provider,
          from: range.from.toISOString(),
          to: range.to.toISOString(),
          scopes: scopes.map(({ scope, fetched, saved, truncated, error }) => ({ scope, fetched, saved, truncated, error })),
          updated: match.updated,
          reconciled: match.reconciled,
        },
      });
      return json({ scopes, ...match });
    }
    if (action === "match") {
      return json(await runMatch(admin, tenantId, provider, range.from, range.to, user.id));
    }
    return json({ error: "invalid_action" }, 400);
  } catch (e) {
    return json({ error: "failed", detail: String(e).slice(0, 300) }, 500);
  }
}));
