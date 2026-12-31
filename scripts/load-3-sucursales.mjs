#!/usr/bin/env node
// =============================================================================
// scripts/load-3-sucursales.mjs (OPS-43, criterio de cierre de F4)
//
// Prueba de carga "3 sucursales operando a la vez" contra el Supabase LOCAL
// (máquina o CI). Criterio de docs/02-roadmap.md (F4): "Un cliente con 3
// sucursales puede operar simultáneamente sin latencia perceptible";
// presupuesto: create_sale p95 < 2 s (docs/14-observability.md §6.1).
//
//   1. Lee las claves del stack local (SUPABASE_URL / API_URL, ANON_KEY,
//      SERVICE_ROLE_KEY, DB_URL del ambiente o `supabase status -o env`).
//      GUARDARRAÍL: aborta si la API o la base no son 127.0.0.1 / localhost.
//   2. Aplica supabase/seed-load.sql (1 negocio, 3 sucursales × 2 cajas, 6
//      cajeros, 30 productos con stock por sucursal).
//   3. Inicia sesión con los 6 cajeros (password local fija) y abre su turno.
//   4. 6 workers concurrentes durante --duration segundos (default 300):
//      product_search (la búsqueda del POS), create_sale de 3 ítems con el
//      payload del POS, la consulta de ventas del turno y un void_sale cada
//      --void-every ventas (default 20).
//   5. Cierra los 6 turnos a la vez y verifica la integridad: stock final =
//      inicial − vendido + anulado por producto y sucursal, products.stock =
//      Σ sucursales, numeración de ventas y de cierres Z sin huecos ni
//      duplicados, ventas del cliente = ventas en la base, efectivo esperado.
//   6. Escribe JSON + markdown (--out, default tmp/perf) y, en Actions, el
//      markdown en $GITHUB_STEP_SUMMARY.
//
// Sale con código 1 si hay errores de integridad (o ninguna venta); la
// latencia sólo se informa. Código 2: no se pudo preparar la corrida.
//
// Uso: pnpm db:start && node scripts/load-3-sucursales.mjs [--duration=60]
//        [--void-every=20] [--think-ms=0] [--out=tmp/perf] [--skip-seed]
// =============================================================================
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { isLocalUrl, runSeed } from "./seed-demo.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SEED_LOAD_FILE = path.join(ROOT, "supabase", "seed-load.sql");

export const LOAD_TENANT_ID = "10ad0000-0000-4000-8000-000000000001";
const LOAD_PASSWORD = "Load-ninja-1234!";
export const BUDGET_CREATE_SALE_P95_MS = 2000;
const REQUEST_TIMEOUT_MS = 30_000;

/** Cajero N → caja N; cajeros 1-2 en la sucursal 1, 3-4 en la 2, 5-6 en la 3. */
export const CASHIERS = [1, 2, 3, 4, 5, 6].map((n) => ({
  n,
  email: `cajero${n}@load.ninjasoft.local`,
  userId: `10ad0000-0000-4000-8000-0000000000a${n}`,
  registerId: `10ad0000-0000-4000-8000-0000000000c${n}`,
  storeId: `10ad0000-0000-4000-8000-0000000000b${Math.ceil(n / 2)}`,
}));

/** Lo que tipea un cajero: palabras enteras, prefijos y SKU. */
export const SEARCH_TERMS = ["agua", "alfa", "yerba", "galle", "gaseosa", "fideos", "arroz", "aceite", "cafe", "azu", "carga 1", "LOAD-0"];

// -----------------------------------------------------------------------------
// Helpers puros (tests/unit/load3Sucursales.test.ts)
// -----------------------------------------------------------------------------

/**
 * Argumentos `--clave=valor`.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = { duration: 300, voidEvery: 20, thinkMs: 0, out: "tmp/perf", skipSeed: false };
  for (const a of argv) {
    const m = a.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!m) throw new Error(`load: argumento inválido ${a}`);
    const [, key, val] = m;
    const num = () => {
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0) throw new Error(`load: --${key} tiene que ser un número >= 0`);
      return n;
    };
    if (key === "duration") opts.duration = num();
    else if (key === "void-every") opts.voidEvery = Math.max(1, Math.floor(num()));
    else if (key === "think-ms") opts.thinkMs = num();
    else if (key === "out") opts.out = val ?? opts.out;
    else if (key === "skip-seed") opts.skipSeed = true;
    else throw new Error(`load: argumento desconocido --${key}`);
  }
  if (opts.duration <= 0) throw new Error("load: --duration tiene que ser > 0");
  return opts;
}

/**
 * Percentil por rango más cercano sobre valores YA ordenados (ascendente).
 * @param {number[]} sorted
 * @param {number} p 0..100
 */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  if (p <= 0) return sorted[0] ?? null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, rank) - 1] ?? null;
}

/**
 * Resumen de latencias en ms (redondeado a 0,1 ms).
 * @param {number[]} samples
 */
export function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const r = (/** @type {number | null} */ v) => (v == null ? null : Math.round(v * 10) / 10);
  const sum = sorted.reduce((s, v) => s + v, 0);
  return {
    count: sorted.length,
    p50: r(percentile(sorted, 50)),
    p95: r(percentile(sorted, 95)),
    p99: r(percentile(sorted, 99)),
    max: r(sorted.length ? (sorted[sorted.length - 1] ?? null) : null),
    mean: r(sorted.length ? sum / sorted.length : null),
  };
}

/**
 * Clase de un error de PostgREST / red: lo que importa para la carga.
 * @param {{ code?: string, message?: string, name?: string } | null | undefined} err
 */
export function classifyError(err) {
  const code = String(err?.code ?? "");
  const msg = String(err?.message ?? "");
  if (code === "40P01" || /deadlock detected/i.test(msg)) return "deadlock";
  if (code === "40001" || /could not serialize/i.test(msg)) return "serialization_failure";
  if (code === "23505" || /duplicate key/i.test(msg)) return "unique_violation";
  if (code === "57014" || /statement timeout|canceling statement/i.test(msg)) return "statement_timeout";
  if (err?.name === "AbortError" || err?.name === "TimeoutError" || /aborted|timed? ?out/i.test(msg)) return "client_timeout";
  if (/fetch failed|ECONNRESET|ECONNREFUSED|socket hang up|network/i.test(msg)) return "network";
  if (code === "P0001") return `raise:${msg.split(/[:\s]/)[0] || "?"}`;
  return code ? `sqlstate:${code}` : "other";
}

const stockKey = (/** @type {string} */ storeId, /** @type {string} */ productId) => `${storeId}:${productId}`;

/**
 * Stock esperado por sucursal y producto: inicial − vendido + anulado.
 * @param {Record<string, number>} initial clave `store:product` → cantidad
 * @param {{ storeId: string, voided?: boolean, items: { product_id: string, quantity: number }[] }[]} sales ventas OK del cliente
 */
export function expectedStock(initial, sales) {
  /** @type {Record<string, number>} */
  const out = { ...initial };
  for (const s of sales) {
    for (const it of s.items) {
      const k = stockKey(s.storeId, it.product_id);
      const delta = s.voided ? 0 : -it.quantity;
      out[k] = (out[k] ?? 0) + delta;
    }
  }
  return out;
}

/**
 * Compara stock esperado y final. Devuelve las diferencias (vacío = íntegro).
 * @param {Record<string, number>} expected
 * @param {Record<string, number>} actual
 */
export function diffStock(expected, actual) {
  /** @type {{ key: string, expected: number, actual: number, diff: number }[]} */
  const out = [];
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of [...keys].sort()) {
    const e = expected[key] ?? 0;
    const a = actual[key] ?? 0;
    if (Math.abs(e - a) > 1e-6) out.push({ key, expected: e, actual: a, diff: Math.round((a - e) * 1000) / 1000 });
  }
  return out;
}

/**
 * Serie de numeración: duplicados y huecos entre `start` (o el mínimo) y el máximo.
 * @param {number[]} numbers
 * @param {{ start?: number }} [opts]
 */
export function checkNumbering(numbers, opts = {}) {
  const seen = new Map();
  for (const n of numbers) seen.set(n, (seen.get(n) ?? 0) + 1);
  const duplicates = [...seen.entries()].filter(([, c]) => c > 1).map(([n]) => n).sort((a, b) => a - b);
  const sorted = [...seen.keys()].sort((a, b) => a - b);
  /** @type {number[]} */
  const gaps = [];
  if (sorted.length) {
    const from = opts.start ?? sorted[0] ?? 0;
    const to = sorted[sorted.length - 1] ?? 0;
    for (let n = from; n <= to && gaps.length < 50; n++) if (!seen.has(n)) gaps.push(n);
  }
  return {
    count: numbers.length,
    min: sorted.length ? (sorted[0] ?? null) : null,
    max: sorted.length ? (sorted[sorted.length - 1] ?? null) : null,
    duplicates,
    gaps,
    ok: duplicates.length === 0 && gaps.length === 0,
  };
}

/**
 * Ventas que el cliente cree hechas vs. las de la base (por client_request_id).
 * @param {{ requestId: string, saleId: string, number: number }[]} clientOk
 * @param {string[]} clientFailedRequestIds pedidos que el cliente vio fallar
 * @param {{ id: string, number: number, client_request_id: string | null }[]} dbSales ventas de los turnos de la corrida
 */
export function reconcileSales(clientOk, clientFailedRequestIds, dbSales) {
  const byReq = new Map(dbSales.map((s) => [s.client_request_id, s]));
  const okReq = new Set(clientOk.map((s) => s.requestId));
  const failed = new Set(clientFailedRequestIds);
  const missing = clientOk.filter((s) => !byReq.has(s.requestId)).map((s) => s.saleId);
  const numberMismatch = clientOk
    .filter((s) => byReq.has(s.requestId) && byReq.get(s.requestId)?.number !== s.number)
    .map((s) => ({ saleId: s.saleId, client: s.number, db: byReq.get(s.requestId)?.number ?? null }));
  // La venta entró aunque el cliente vio un error (timeout, red): fantasma.
  const phantom = dbSales.filter((s) => s.client_request_id && failed.has(s.client_request_id)).map((s) => s.id);
  const unknown = dbSales.filter((s) => !s.client_request_id || (!okReq.has(s.client_request_id) && !failed.has(s.client_request_id))).map((s) => s.id);
  return { missing, numberMismatch, phantom, unknown, ok: !missing.length && !numberMismatch.length && !unknown.length };
}

const fmt = (/** @type {number | null | undefined} */ v) => (v == null ? "-" : String(v));

/**
 * Resumen markdown del reporte (lo que va a $GITHUB_STEP_SUMMARY).
 * @param {any} report
 */
export function renderMarkdown(report) {
  const L = [];
  L.push("## Carga 3 sucursales (OPS-43)");
  L.push("");
  L.push(`- Duración: ${report.config.duration} s · ${report.config.workers} cajeros en 3 sucursales · anulación cada ${report.config.voidEvery} ventas · think ${report.config.thinkMs} ms`);
  L.push(`- Ventas OK: ${report.totals.salesOk} · anuladas: ${report.totals.voidsOk} · ritmo: ${report.totals.salesPerMinute} ventas/min`);
  const cs = report.latency.create_sale ?? {};
  const okBudget = cs.p95 != null && cs.p95 < BUDGET_CREATE_SALE_P95_MS;
  L.push(`- Presupuesto create_sale p95 < ${BUDGET_CREATE_SALE_P95_MS} ms: **${okBudget ? "cumple" : "no cumple"}** (p95 ${fmt(cs.p95)} ms)`);
  L.push(`- Integridad: **${report.integrity.ok ? "OK" : "CON ERRORES"}**`);
  L.push("");
  L.push("| Operación | n | p50 ms | p95 ms | p99 ms | máx ms | errores |");
  L.push("|---|---:|---:|---:|---:|---:|---:|");
  for (const [op, s] of Object.entries(report.latency)) {
    const st = /** @type {any} */ (s);
    const errs = report.errors[op] ? Object.values(report.errors[op].byClass).reduce((a, b) => Number(a) + Number(b), 0) : 0;
    L.push(`| ${op} | ${st.count} | ${fmt(st.p50)} | ${fmt(st.p95)} | ${fmt(st.p99)} | ${fmt(st.max)} | ${errs} |`);
  }
  L.push("");
  const classes = Object.entries(report.errors).filter(([, e]) => Object.keys(/** @type {any} */ (e).byClass).length);
  if (classes.length) {
    L.push("### Errores por clase");
    L.push("");
    for (const [op, e] of classes) {
      L.push(`- **${op}**: ${Object.entries(/** @type {any} */ (e).byClass).map(([k, v]) => `${k} × ${v}`).join(", ")}`);
    }
    L.push("");
  }
  L.push(`- Deadlocks (40P01): ${report.totals.deadlocks} · serialization_failure (40001): ${report.totals.serializationFailures} · unique_violation (23505): ${report.totals.uniqueViolations}`);
  L.push("");
  L.push("### Integridad");
  L.push("");
  for (const c of report.integrity.checks) L.push(`- ${c.ok ? "OK" : "ERROR"} · ${c.name}: ${c.detail}`);
  L.push("");
  L.push("> Hardware de CI (runner compartido de GitHub, Supabase local en Docker): no es representativo de producción.");
  return L.join("\n") + "\n";
}

// -----------------------------------------------------------------------------
// Stack local
// -----------------------------------------------------------------------------

function parseStatusEnv(/** @type {string} */ text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().match(/^([A-Z][A-Z0-9_]*)=(?:"(.*)"|'(.*)'|(.*))$/);
    if (m && m[1]) out[m[1]] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return out;
}

/**
 * Claves del stack y guardarraíl: la API (y la base, si viene) tienen que ser locales.
 * @param {Record<string, string | undefined>} env
 */
export function resolveStack(env) {
  let vars = {
    apiUrl: env.SUPABASE_URL || env.API_URL || "",
    anonKey: env.SUPABASE_ANON_KEY || env.ANON_KEY || "",
    serviceKey: env.SUPABASE_SERVICE_ROLE_KEY || env.SERVICE_ROLE_KEY || "",
    dbUrl: env.DB_URL || "",
  };
  if (!vars.apiUrl || !vars.anonKey || !vars.serviceKey) {
    const st = readStatus();
    vars = {
      apiUrl: vars.apiUrl || st.API_URL || "",
      anonKey: vars.anonKey || st.ANON_KEY || "",
      serviceKey: vars.serviceKey || st.SERVICE_ROLE_KEY || "",
      dbUrl: vars.dbUrl || st.DB_URL || "",
    };
  }
  return assertLocalStack(vars);
}

/**
 * @param {{ apiUrl: string, anonKey: string, serviceKey: string, dbUrl: string }} vars
 */
export function assertLocalStack(vars) {
  const apiUrl = vars.apiUrl.replace(/\/$/, "");
  if (!apiUrl) throw new Error("load: falta SUPABASE_URL / API_URL (¿corriste `pnpm db:start`?)");
  if (!isLocalUrl(apiUrl)) throw new Error("load: SUPABASE_URL no es local; sólo 127.0.0.1 / localhost. Abortado.");
  if (vars.dbUrl && !isLocalUrl(vars.dbUrl)) throw new Error("load: DB_URL no es local; sólo 127.0.0.1 / localhost. Abortado.");
  if (!vars.anonKey || !vars.serviceKey) throw new Error("load: faltan ANON_KEY / SERVICE_ROLE_KEY del stack local");
  return { ...vars, apiUrl };
}

function readStatus() {
  const shell = process.platform === "win32";
  for (const [cmd, args] of /** @type {[string, string[]][]} */ ([
    ["supabase", ["status", "-o", "env"]],
    ["npx", ["supabase", "status", "-o", "env"]],
  ])) {
    const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", shell });
    if (!r.error && r.status === 0 && r.stdout) return parseStatusEnv(r.stdout);
  }
  throw new Error("load: `supabase status -o env` falló (¿está levantado el stack local?)");
}

// -----------------------------------------------------------------------------
// Corrida
// -----------------------------------------------------------------------------

const clientOpts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

class Recorder {
  constructor() {
    /** @type {Record<string, number[]>} */
    this.samples = {};
    /** @type {Record<string, { byClass: Record<string, number>, samples: string[] }>} */
    this.errors = {};
  }
  /** @param {string} op @param {() => PromiseLike<any>} fn */
  async time(op, fn) {
    const t0 = performance.now();
    /** @type {any} */
    let res;
    try {
      res = await fn();
    } catch (e) {
      res = { data: null, error: { message: e instanceof Error ? e.message : String(e), name: e instanceof Error ? e.name : "" } };
    }
    const ms = performance.now() - t0;
    (this.samples[op] ??= []).push(ms);
    if (res?.error) this.fail(op, res.error);
    return res;
  }
  /** @param {string} op @param {any} err */
  fail(op, err) {
    const e = (this.errors[op] ??= { byClass: {}, samples: [] });
    const cls = classifyError(err);
    e.byClass[cls] = (e.byClass[cls] ?? 0) + 1;
    if (e.samples.length < 5) e.samples.push(`${err?.code ?? ""} ${String(err?.message ?? "").slice(0, 200)}`.trim());
  }
}

/** Todas las filas de una consulta (PostgREST corta en 1000). */
async function fetchAll(/** @type {(from: number, to: number) => PromiseLike<any>} */ page) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw new Error(`load: consulta de verificación falló: ${error.message}`);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}

function jwtTenant(/** @type {string} */ token) {
  const part = token.split(".")[1] ?? "";
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"))?.app_metadata?.current_tenant_id;
}

async function stockSnapshot(/** @type {any} */ admin) {
  const rows = await fetchAll((a, b) =>
    admin.from("product_stock").select("store_id, product_id, qty").eq("tenant_id", LOAD_TENANT_ID).is("variant_id", null).range(a, b),
  );
  /** @type {Record<string, number>} */
  const byStore = {};
  for (const r of rows) byStore[stockKey(r.store_id, r.product_id)] = Number(r.qty);
  const products = await fetchAll((a, b) => admin.from("products").select("id, price, stock").eq("tenant_id", LOAD_TENANT_ID).range(a, b));
  /** @type {Record<string, number>} */
  const totals = {};
  for (const p of products) totals[p.id] = Number(p.stock);
  return { byStore, totals, products };
}

async function expectedCash(/** @type {any} */ admin, /** @type {string} */ shiftId) {
  const { data: sh } = await admin.from("cash_shifts").select("opening_amount").eq("id", shiftId).single();
  const movs = await fetchAll((a, b) => admin.from("cash_movements").select("type, amount, payment_method").eq("cash_shift_id", shiftId).range(a, b));
  let v = Number(sh?.opening_amount ?? 0);
  for (const m of movs) {
    const amt = Number(m.amount);
    if (m.type === "income") v += amt;
    else if (m.type === "expense") v -= amt;
    else if (m.type === "sale" && m.payment_method === "cash") v += amt;
    else if (m.type === "sale_void" && m.payment_method === "cash") v -= amt;
  }
  return Math.round(v * 100) / 100;
}

/** Cierra los turnos abiertos que haya dejado una corrida anterior cortada. */
async function closeLeftovers(/** @type {any} */ admin, /** @type {any[]} */ workers) {
  for (const w of workers) {
    const { data } = await admin
      .from("cash_shifts")
      .select("id")
      .eq("tenant_id", LOAD_TENANT_ID)
      .eq("status", "open")
      .or(`cash_register_id.eq.${w.registerId},opened_by.eq.${w.userId}`);
    for (const s of data ?? []) {
      const counted = await expectedCash(admin, s.id);
      const { error } = await w.client.rpc("close_cash_shift", { p_shift_id: s.id, p_closing_amount: counted, p_notes: "Cierre de turno colgado (carga OPS-43)" });
      if (error) throw new Error(`load: no se pudo cerrar el turno colgado de cajero${w.n}: ${error.message}`);
    }
  }
}

function pickItems(/** @type {{ id: string, price: number }[]} */ products) {
  const pool = [...products];
  const items = [];
  for (let i = 0; i < 3 && pool.length; i++) {
    const p = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
    if (!p) break;
    items.push({ product_id: p.id, quantity: 1 + Math.floor(Math.random() * 3), unit_price: Number(p.price), discount: 0 });
  }
  return items;
}

/**
 * Un cajero: buscar, cobrar, mirar las ventas del turno y anular cada N ventas.
 * @param {any} w @param {Recorder} rec @param {{ products: { id: string, price: number }[], deadline: number, voidEvery: number, thinkMs: number }} ctx
 */
async function workerLoop(w, rec, ctx) {
  let iter = 0;
  while (performance.now() < ctx.deadline) {
    iter++;
    const term = SEARCH_TERMS[(iter + w.n) % SEARCH_TERMS.length] ?? "carga";
    await rec.time("product_search", () =>
      w.client
        .rpc("product_search", { p_q: term, p_limit: 50 })
        .select("id, name, price, stock")
        .is("deleted_at", null)
        .abortSignal(AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
    );

    const items = pickItems(ctx.products);
    const total = items.reduce((s, it) => s + it.quantity * it.unit_price, 0);
    const method = iter % 2 === 0 ? "cash" : "debit";
    const requestId = randomUUID();
    const res = await rec.time("create_sale", () =>
      w.client
        .rpc("create_sale", {
          p_items: items,
          p_payments: [{ method, amount: total }],
          p_discount_total: 0,
          p_extras: [],
          p_cash_shift_id: w.shiftId,
          p_client_request_id: requestId,
        })
        .abortSignal(AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
    );
    if (res.error || !res.data?.sale_id) {
      w.failedRequestIds.push(requestId);
    } else {
      w.sales.push({
        requestId,
        saleId: res.data.sale_id,
        number: Number(res.data.number),
        storeId: w.storeId,
        items: items.map((i) => ({ product_id: i.product_id, quantity: i.quantity })),
        method,
        amount: total,
        voided: false,
      });
    }

    if (iter % 2 === 0) {
      await rec.time("shift_sales", () =>
        w.client
          .from("sales")
          .select("id, number, total, status, created_at")
          .eq("cash_shift_id", w.shiftId)
          .order("created_at", { ascending: false })
          .limit(50)
          .abortSignal(AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
      );
    }

    if (!res.error && w.sales.length % ctx.voidEvery === 0) {
      const open = w.sales.filter((/** @type {any} */ s) => !s.voided);
      const target = open[Math.floor(Math.random() * open.length)];
      if (target) {
        const v = await rec.time("void_sale", () =>
          w.client
            .rpc("void_sale", { p_sale_id: target.saleId, p_reason: "Prueba de carga OPS-43" })
            .abortSignal(AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
        );
        if (!v.error) target.voided = true;
        else w.failedVoids.push(target.saleId);
      }
    }
    if (ctx.thinkMs > 0) await sleep(ctx.thinkMs);
  }
}

/** @param {string[]} argv @param {Record<string, string | undefined>} env */
export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  const stack = resolveStack(env);
  console.log(`[load] stack local ${new URL(stack.apiUrl).host} · duración ${opts.duration} s`);

  if (!opts.skipSeed) {
    const seed = runSeed(
      { ...env, DATABASE_URL: "", DB_URL: stack.dbUrl, SUPABASE_TEST_URL: stack.apiUrl },
      { file: SEED_LOAD_FILE, marker: "seed_load ", label: "seed-load" },
    );
    console.log("[load] seed:", JSON.stringify(seed));
  }

  const admin = createClient(stack.apiUrl, stack.serviceKey, clientOpts);
  const rec = new Recorder();

  // Sesiones de los 6 cajeros.
  const workers = [];
  for (const c of CASHIERS) {
    const client = createClient(stack.apiUrl, stack.anonKey, clientOpts);
    const { data, error } = await client.auth.signInWithPassword({ email: c.email, password: LOAD_PASSWORD });
    if (error || !data.session) throw new Error(`load: no se pudo iniciar sesión con ${c.email}: ${error?.message ?? "sin sesión"}`);
    if (jwtTenant(data.session.access_token) !== LOAD_TENANT_ID) throw new Error(`load: ${c.email} no pertenece al negocio de carga: abortado`);
    workers.push({ ...c, client, shiftId: "", sales: /** @type {any[]} */ ([]), failedRequestIds: /** @type {string[]} */ ([]), failedVoids: /** @type {string[]} */ ([]) });
  }

  await closeLeftovers(admin, workers);
  for (const w of workers) {
    const r = await rec.time("open_cash_shift", () => w.client.rpc("open_cash_shift", { p_register_id: w.registerId, p_opening_amount: 10000 }));
    if (r.error || !r.data) throw new Error(`load: cajero${w.n} no pudo abrir su turno: ${r.error?.message ?? "sin id"}`);
    w.shiftId = String(r.data);
  }

  const before = await stockSnapshot(admin);
  const products = before.products.map((/** @type {any} */ p) => ({ id: String(p.id), price: Number(p.price) }));
  if (products.length < 3) throw new Error("load: el negocio de carga no tiene productos (¿falló el seed?)");
  const { count: salesBefore } = await admin.from("sales").select("id", { count: "exact", head: true }).eq("tenant_id", LOAD_TENANT_ID);

  // A correr: los 6 a la vez.
  const startedAt = new Date();
  const t0 = performance.now();
  const deadline = t0 + opts.duration * 1000;
  await Promise.all(workers.map((w) => workerLoop(w, rec, { products, deadline, voidEvery: opts.voidEvery, thinkMs: opts.thinkMs })));
  const elapsedS = (performance.now() - t0) / 1000;

  // Cierre de los 6 turnos a la vez (como un cierre de día).
  /** @type {{ worker: number, expected: number, clientExpected: number, diff: number | null, error: string | null }[]} */
  const closes = await Promise.all(
    workers.map(async (w) => {
      const expected = await expectedCash(admin, w.shiftId);
      const clientExpected =
        10000 + w.sales.filter((/** @type {any} */ s) => s.method === "cash" && !s.voided).reduce((a, /** @type {any} */ s) => a + s.amount, 0);
      const r = await rec.time("close_cash_shift", () =>
        w.client.rpc("close_cash_shift", { p_shift_id: w.shiftId, p_closing_amount: expected, p_notes: "Cierre carga OPS-43" }),
      );
      return { worker: w.n, expected, clientExpected, diff: r.error ? null : Number(r.data), error: r.error ? String(r.error.message) : null };
    }),
  );

  // ---------------------------------------------------------------- integridad
  const after = await stockSnapshot(admin);
  const allSales = workers.flatMap((w) => w.sales);
  const checks = [];

  const stockDiff = diffStock(expectedStock(before.byStore, allSales), after.byStore);
  checks.push({ name: "stock por sucursal = inicial − vendido + anulado", ok: stockDiff.length === 0, detail: stockDiff.length ? `${stockDiff.length} diferencias (primeras: ${JSON.stringify(stockDiff.slice(0, 5))})` : `${Object.keys(after.byStore).length} saldos producto×sucursal` });

  /** @type {Record<string, number>} */
  const totalsExpected = { ...before.totals };
  for (const s of allSales) if (!s.voided) for (const it of s.items) totalsExpected[it.product_id] = (totalsExpected[it.product_id] ?? 0) - it.quantity;
  const totalDiff = diffStock(totalsExpected, after.totals);
  checks.push({ name: "products.stock = inicial − vendido + anulado", ok: totalDiff.length === 0, detail: totalDiff.length ? JSON.stringify(totalDiff.slice(0, 5)) : `${Object.keys(after.totals).length} productos` });

  const { data: mism, error: mismErr } = await admin.rpc("product_stock_mismatches", { p_tenant: LOAD_TENANT_ID });
  checks.push({ name: "products.stock = Σ product_stock (product_stock_mismatches)", ok: !mismErr && (mism ?? []).length === 0, detail: mismErr ? mismErr.message : `${(mism ?? []).length} filas` });

  const { count: adjustments } = await admin
    .from("stock_movements")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", LOAD_TENANT_ID)
    .eq("reason", "adjustment")
    .gte("created_at", startedAt.toISOString());
  checks.push({ name: "sin ajustes de conciliación durante la corrida", ok: (adjustments ?? 0) === 0, detail: `${adjustments ?? 0} movimientos 'adjustment'` });

  const tenantSales = await fetchAll((a, b) => admin.from("sales").select("id, number, store_id, cash_shift_id, client_request_id").eq("tenant_id", LOAD_TENANT_ID).range(a, b));
  const numbering = checkNumbering(tenantSales.map((s) => Number(s.number)), { start: 1 });
  checks.push({ name: "numeración de ventas del negocio (1..N, sin huecos ni duplicados)", ok: numbering.ok, detail: `n=${numbering.count} máx=${fmt(numbering.max)} duplicados=${JSON.stringify(numbering.duplicates.slice(0, 10))} huecos=${JSON.stringify(numbering.gaps.slice(0, 10))}` });

  /** @type {Record<string, number>} */
  const perStore = {};
  for (const s of tenantSales) perStore[s.store_id] = (perStore[s.store_id] ?? 0) + 1;

  const shiftIds = new Set(workers.map((w) => w.shiftId));
  const runSales = tenantSales.filter((s) => shiftIds.has(s.cash_shift_id));
  const recon = reconcileSales(allSales, workers.flatMap((w) => w.failedRequestIds), runSales);
  checks.push({ name: "ventas OK del cliente = ventas en la base (client_request_id)", ok: recon.ok, detail: `faltan=${recon.missing.length} número distinto=${recon.numberMismatch.length} desconocidas=${recon.unknown.length} fantasma (error en el cliente pero entró)=${recon.phantom.length}` });
  checks.push({ name: "salesBefore + ventas de la corrida = total", ok: (salesBefore ?? 0) + runSales.length === tenantSales.length, detail: `${salesBefore ?? 0} + ${runSales.length} vs ${tenantSales.length}` });

  const zs = await fetchAll((a, b) => admin.from("cash_z_closures").select("z_number, cash_shift_id").eq("tenant_id", LOAD_TENANT_ID).range(a, b));
  const zNum = checkNumbering(zs.map((z) => Number(z.z_number)), { start: 1 });
  checks.push({ name: "numeración de cierres Z del negocio (1..N, sin huecos ni duplicados)", ok: zNum.ok, detail: `n=${zNum.count} máx=${fmt(zNum.max)} duplicados=${JSON.stringify(zNum.duplicates.slice(0, 10))} huecos=${JSON.stringify(zNum.gaps.slice(0, 10))}` });

  const closeErr = closes.filter((c) => c.error);
  const cashBad = closes.filter((c) => !c.error && (Math.abs(c.expected - c.clientExpected) > 0.01 || Math.abs(c.diff ?? 0) > 0.01));
  checks.push({ name: "cierre de los 6 turnos con el efectivo esperado", ok: !closeErr.length && !cashBad.length, detail: closeErr.length || cashBad.length ? JSON.stringify([...closeErr, ...cashBad]) : "6 turnos cerrados, diferencia 0" });

  const integrityOk = checks.every((c) => c.ok);

  /** @type {Record<string, ReturnType<typeof summarizeLatencies>>} */
  const latency = {};
  for (const op of ["product_search", "create_sale", "shift_sales", "void_sale", "open_cash_shift", "close_cash_shift"]) {
    if (rec.samples[op]) latency[op] = summarizeLatencies(rec.samples[op]);
  }
  /** @type {Record<string, number>} */
  const classTotals = {};
  for (const e of Object.values(rec.errors)) for (const [k, v] of Object.entries(e.byClass)) classTotals[k] = (classTotals[k] ?? 0) + v;
  const voidsOk = allSales.filter((s) => s.voided).length;

  const report = {
    task: "OPS-43",
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    environment: { node: process.version, platform: process.platform, ci: Boolean(env.CI), runner: env.RUNNER_NAME ?? null },
    config: { duration: opts.duration, elapsedS: Math.round(elapsedS * 10) / 10, workers: workers.length, stores: 3, voidEvery: opts.voidEvery, thinkMs: opts.thinkMs },
    totals: {
      salesOk: allSales.length,
      voidsOk,
      salesPerMinute: Math.round((allSales.length / Math.max(elapsedS, 1)) * 60 * 10) / 10,
      salesPerStore: perStore,
      deadlocks: classTotals.deadlock ?? 0,
      serializationFailures: classTotals.serialization_failure ?? 0,
      uniqueViolations: classTotals.unique_violation ?? 0,
    },
    budget: { createSaleP95Ms: BUDGET_CREATE_SALE_P95_MS, met: latency.create_sale?.p95 != null && latency.create_sale.p95 < BUDGET_CREATE_SALE_P95_MS },
    latency,
    errors: rec.errors,
    closes,
    integrity: { ok: integrityOk && allSales.length > 0, checks, phantomSales: recon.phantom, numberMismatch: recon.numberMismatch },
  };
  if (!allSales.length) checks.push({ name: "hubo ventas", ok: false, detail: "ninguna venta OK" });

  const md = renderMarkdown(report);
  const outDir = path.resolve(ROOT, opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "load-3-sucursales.json"), JSON.stringify(report, null, 2) + "\n");
  fs.writeFileSync(path.join(outDir, "load-3-sucursales.md"), md);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, md);
  console.log(md);
  console.log(`[load] reporte en ${path.relative(ROOT, outDir)}/load-3-sucursales.{json,md}`);
  return report.integrity.ok ? 0 : 1;
}

function isMain() {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(2);
    },
  );
}
