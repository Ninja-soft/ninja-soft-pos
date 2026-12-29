// @vitest-environment node
// =============================================================================
// PLT-56 (ADR-255): worker genérico de conectores de ecommerce con un
// conector FALSO. Nunca se llama a un canal real.
// =============================================================================
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  channelBackoffMs,
  channelOutcomeOf,
  finishArgs,
  processChannelJob,
  runChannelQueue,
  type ChannelJobRow,
  type ChannelWorkerDeps,
} from "@/supabase/functions/_shared/channels/worker";
import { CHANNEL_WRITE_KINDS, WRITES_DISABLED_NOTE, writeGate } from "@/supabase/functions/_shared/channels/writeGate";
import { ChannelApiError, type ChannelConnector, type ChannelOrder } from "@/supabase/functions/_shared/channels/types";
import { connectorFor, registeredProviders } from "@/supabase/functions/_shared/channels/registry";

type Call = { method: string; args: unknown[] };

function fakeConnector(over: Partial<ChannelConnector> = {}) {
  const calls: Call[] = [];
  const c: ChannelConnector = {
    provider: "fake",
    async pushStock(_ctx, p) {
      calls.push({ method: "pushStock", args: [p] });
    },
    async pushPrice(_ctx, p) {
      calls.push({ method: "pushPrice", args: [p] });
    },
    async fetchOrders(_ctx, q) {
      calls.push({ method: "fetchOrders", args: [q] });
      return { orders: [], cursor: null };
    },
    async ackOrder(_ctx, id) {
      calls.push({ method: "ackOrder", args: [id] });
    },
    ...over,
  };
  return { c, calls };
}

function deps(answers: Record<string, unknown>, conn: ChannelConnector | null) {
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const d: ChannelWorkerDeps = {
    rpc: async (fn, args) => {
      rpcCalls.push({ fn, args });
      const a = answers[fn];
      if (a instanceof Error) throw a;
      return typeof a === "function" ? (a as (x: unknown) => unknown)(args) : (a ?? null);
    },
    connector: (p) => (conn && p === conn.provider ? conn : null),
    context: (job) => ({ account: { id: job.account_id, tenant_id: job.tenant_id, provider: job.provider }, token: async () => "T" }),
    rand: () => 0.5,
  };
  return { d, rpcCalls };
}

const job = (over: Partial<ChannelJobRow> = {}): ChannelJobRow => ({
  id: "j1",
  tenant_id: "t",
  account_id: "acc",
  provider: "fake",
  kind: "stock_push",
  ref: null,
  payload: { link_id: "L1" },
  attempts: 1,
  max_attempts: 8,
  ...over,
});

const stockSnap = { push_enabled: true, external_product_id: "P9", external_variant_id: "V9", qty: 7 };
const priceSnap = { push_enabled: true, external_product_id: "P9", external_variant_id: null, price: "1999.999" };

describe("writeGate (sólo lectura por defecto)", () => {
  it("sólo true habilita; un trabajo que no escribe no consulta", async () => {
    for (const v of [false, null, undefined, { ok: true }, "true", 1]) {
      expect(await writeGate("stock_push", CHANNEL_WRITE_KINDS, async () => v)).toEqual({ status: "done", note: WRITES_DISABLED_NOTE });
    }
    expect(await writeGate("stock_push", CHANNEL_WRITE_KINDS, async () => true)).toBeNull();
    let asked = 0;
    expect(await writeGate("orders_fetch", CHANNEL_WRITE_KINDS, async () => (asked++, false))).toBeNull();
    expect(asked).toBe(0);
  });

  it("si la consulta falla, la excepción sube (el trabajo se reintenta)", async () => {
    await expect(writeGate("price_push", CHANNEL_WRITE_KINDS, async () => Promise.reject(new Error("down")))).rejects.toThrow("down");
  });
});

describe("worker genérico con un conector falso", () => {
  it("stock_push: manda el valor ABSOLUTO del snapshot y lo registra", async () => {
    const { c, calls } = fakeConnector();
    const { d, rpcCalls } = deps({ channel_account_writes_enabled: true, channel_link_snapshot: stockSnap }, c);
    expect(await processChannelJob(d, job())).toEqual({ status: "done" });
    expect(calls).toEqual([{ method: "pushStock", args: [{ externalProductId: "P9", externalVariantId: "V9", qty: 7 }] }]);
    expect(rpcCalls.map((r) => r.fn)).toEqual(["channel_account_writes_enabled", "channel_link_snapshot", "channel_link_pushed"]);
    expect(rpcCalls[1]!.args).toEqual({ p_link: "L1", p_kind: "stock_push" });
    expect(rpcCalls[2]!.args).toEqual({ p_link: "L1", p: { stock: 7 } });
  });

  it("price_push: redondea a 2 decimales", async () => {
    const { c, calls } = fakeConnector();
    const { d, rpcCalls } = deps({ channel_account_writes_enabled: true, channel_link_snapshot: priceSnap }, c);
    expect(await processChannelJob(d, job({ kind: "price_push" }))).toEqual({ status: "done" });
    expect(calls[0]).toEqual({ method: "pushPrice", args: [{ externalProductId: "P9", externalVariantId: null, price: 2000 }] });
    expect(rpcCalls.at(-1)!.args).toEqual({ p_link: "L1", p: { price: 2000 } });
  });

  it("cuenta en sólo lectura: stock y precio no llaman al conector ni al snapshot", async () => {
    for (const enabled of [false, null, { ok: true }]) {
      const { c, calls } = fakeConnector();
      const { d, rpcCalls } = deps({ channel_account_writes_enabled: enabled, channel_link_snapshot: stockSnap }, c);
      expect(await processChannelJob(d, job())).toEqual({ status: "done", note: "writes_disabled" });
      expect(await processChannelJob(d, job({ kind: "price_push" }))).toEqual({ status: "done", note: "writes_disabled" });
      expect(calls).toHaveLength(0);
      expect(rpcCalls.map((r) => r.fn)).toEqual(["channel_account_writes_enabled", "channel_account_writes_enabled"]);
      expect(rpcCalls[0]!.args).toEqual({ p_account: "acc" });
    }
  });

  it("si no se puede leer el modo, el trabajo queda en error (nunca escribe)", async () => {
    const { c, calls } = fakeConnector();
    const { d } = deps({ channel_account_writes_enabled: new Error("connection reset") }, c);
    const r = await processChannelJob(d, job());
    expect(r.status).toBe("error");
    expect(calls).toHaveLength(0);
  });

  it("snapshot sin push (sincronización apagada, vínculo borrado, sin stock) no llama al conector", async () => {
    const { c, calls } = fakeConnector();
    const cases: Array<[unknown, string]> = [
      [{ push_enabled: false }, "push_disabled"],
      [{ push_enabled: false, reason: "link_not_found" }, "link_not_found"],
      [{ ...stockSnap, qty: null }, "no_stock_tracking"],
    ];
    for (const [snap, note] of cases) {
      const { d } = deps({ channel_account_writes_enabled: true, channel_link_snapshot: snap }, c);
      expect(await processChannelJob(d, job())).toEqual({ status: "done", note });
    }
    const { d } = deps({ channel_account_writes_enabled: true, channel_link_snapshot: { ...priceSnap, price: null } }, c);
    expect(await processChannelJob(d, job({ kind: "price_push" }))).toEqual({ status: "done", note: "no_price" });
    const { d: d2 } = deps({ channel_account_writes_enabled: true }, c);
    expect(await processChannelJob(d2, job({ payload: {} }))).toEqual({ status: "done", note: "invalid_payload" });
    expect(calls).toHaveLength(0);
  });

  it("provider sin conector: error con espera larga, sin consultar nada", async () => {
    const { d, rpcCalls } = deps({ channel_account_writes_enabled: true }, null);
    expect(await processChannelJob(d, job({ provider: "otro" }))).toEqual({ status: "error", error: "provider_not_supported", retryMs: 6 * 3600_000 });
    expect(rpcCalls).toHaveLength(0);
  });

  it("errores del canal: 429 espera sin gastar intento, 5xx backoff, credenciales espera larga", async () => {
    const mk = (e: Error) => fakeConnector({ pushStock: async () => Promise.reject(e) }).c;
    const run = (e: Error) => processChannelJob(deps({ channel_account_writes_enabled: true, channel_link_snapshot: stockSnap }, mk(e)).d, job({ attempts: 2 }));
    expect(await run(new ChannelApiError("rate_limited", "slow down", 429, true, 3000))).toEqual({ status: "retry", error: "slow down", retryMs: 3000 });
    expect(await run(new ChannelApiError("server_error", "boom", 502))).toEqual({ status: "error", error: "boom", retryMs: channelBackoffMs(2, () => 0.5) });
    expect(await run(new ChannelApiError("unauthorized", "token", 401))).toEqual({ status: "error", error: "unauthorized: token", retryMs: 6 * 3600_000 });
    expect(channelOutcomeOf(new Error("x"), 1, () => 0.5)).toEqual({ status: "error", error: "x", retryMs: 30_000 });
    expect(channelBackoffMs(100, () => 0.5)).toBe(6 * 3600_000);
  });

  it("orders_fetch: ingresa, encola un ack por orden ingresada y la página siguiente; no consulta el modo", async () => {
    const orders: ChannelOrder[] = [
      { externalId: "O1", status: "paid", updatedAt: null, payload: {} },
      { externalId: "O2", status: "open", updatedAt: null, payload: {} },
    ];
    const { c } = fakeConnector({ fetchOrders: async () => ({ orders, cursor: "next" }) });
    const { d, rpcCalls } = deps({ _channel_enqueue: "id" }, c);
    const ingested: string[] = [];
    d.ingestOrder = async (_ctx, o) => (ingested.push(o.externalId), { ok: true });
    expect(await processChannelJob(d, job({ kind: "orders_fetch", payload: { since: "2026-12-01T00:00:00Z" } }))).toEqual({ status: "done", note: "ingested:2" });
    expect(ingested).toEqual(["O1", "O2"]);
    expect(rpcCalls.some((r) => r.fn === "channel_account_writes_enabled")).toBe(false);
    const enq = rpcCalls.filter((r) => r.fn === "_channel_enqueue").map((r) => r.args);
    expect(enq).toEqual([
      expect.objectContaining({ p_kind: "order_ack", p_ref: "O1", p_dedupe: "order_ack:acc:O1" }),
      expect.objectContaining({ p_kind: "order_ack", p_ref: "O2", p_dedupe: "order_ack:acc:O2" }),
      expect.objectContaining({ p_kind: "orders_fetch", p_dedupe: "orders_fetch:acc:page", p_payload: { since: "2026-12-01T00:00:00Z", cursor: "next" } }),
    ]);
  });

  it("orders_fetch: una orden que no entra corta la página, no avanza el cursor y se reintenta", async () => {
    const orders: ChannelOrder[] = [
      { externalId: "O1", status: "paid", updatedAt: null, payload: {} },
      { externalId: "O2", status: "paid", updatedAt: null, payload: {} },
      { externalId: "O3", status: "paid", updatedAt: null, payload: {} },
    ];
    const { c } = fakeConnector({ fetchOrders: async () => ({ orders, cursor: "next" }) });
    const { d, rpcCalls } = deps({ _channel_enqueue: "id" }, c);
    d.ingestOrder = async (_ctx, o) => ({ ok: o.externalId !== "O2", note: "sin_stock" });
    const r = await processChannelJob(d, job({ kind: "orders_fetch", payload: {} }));
    expect(r).toEqual({ status: "error", error: "ingest_failed:O2:sin_stock", retryMs: channelBackoffMs(1, () => 0.5) });
    const enq = rpcCalls.filter((x) => x.fn === "_channel_enqueue").map((x) => x.args.p_kind);
    expect(enq).toEqual(["order_ack"]);
  });

  it("orders_fetch sin ingreso de órdenes del provider: error, nunca se dan por leídas", async () => {
    const { c, calls } = fakeConnector();
    const { d } = deps({}, c);
    expect(await processChannelJob(d, job({ kind: "orders_fetch", payload: {} }))).toEqual({ status: "error", error: "orders_not_supported", retryMs: 6 * 3600_000 });
    expect(calls).toHaveLength(0);
  });

  it("order_ack llama al conector con la orden; un tipo desconocido se cierra", async () => {
    const { c, calls } = fakeConnector();
    const { d } = deps({}, c);
    expect(await processChannelJob(d, job({ kind: "order_ack", ref: "O1", payload: {} }))).toEqual({ status: "done" });
    expect(calls).toEqual([{ method: "ackOrder", args: ["O1"] }]);
    expect(await processChannelJob(d, job({ kind: "raro", payload: {} }))).toEqual({ status: "done", note: "kind_not_supported" });
  });

  it("runChannelQueue: toma lotes, cierra cada trabajo con el mapeo de ml_worker y corta con la cola vacía", async () => {
    const { c } = fakeConnector();
    let claims = 0;
    const { d, rpcCalls } = deps(
      {
        channel_jobs_claim: () => (claims++ === 0 ? [job(), job({ id: "j2", kind: "price_push" })] : []),
        channel_account_writes_enabled: false,
      },
      c,
    );
    expect(await runChannelQueue(d, { budgetMs: 10_000 })).toBe(2);
    const fin = rpcCalls.filter((r) => r.fn === "channel_job_finish").map((r) => r.args);
    expect(fin).toEqual([
      { p_id: "j1", p_status: "done", p_error: "writes_disabled", p_result: { note: "writes_disabled", provider: "fake" }, p_retry_ms: null },
      { p_id: "j2", p_status: "done", p_error: "writes_disabled", p_result: { note: "writes_disabled", provider: "fake" }, p_retry_ms: null },
    ]);
    expect(finishArgs(job(), { status: "retry", error: "e", retryMs: 5 })).toEqual({ p_id: "j1", p_status: "retry", p_error: "e", p_result: null, p_retry_ms: 5 });
    expect(finishArgs(job(), { status: "ignored" })).toMatchObject({ p_status: "done", p_result: null });
  });

  it("registro: hoy no hay conectores (Tienda Nube llega en PLT-57)", () => {
    expect(registeredProviders()).toEqual([]);
    expect(connectorFor("tiendanube")).toBeNull();
    expect(connectorFor("__proto__")).toBeNull();
  });
});

describe("migración PLT-56 (estático)", () => {
  const sql = readFileSync(join(process.cwd(), "supabase/migrations/20270207290000_plt56_channels_core.sql"), "utf8");
  const code = sql.replace(/--.*$/gm, "");

  it("cuenta nueva en sólo lectura y tokens deny-all", () => {
    expect(code).toMatch(/writes_enabled\s+boolean not null default false/);
    expect(code).toMatch(/revoke all on channel_tokens from public, anon, authenticated;/);
    expect(code).not.toMatch(/grant[^;]*on[^;]*channel_tokens/i);
  });

  it("RLS en las cuatro tablas, sin is_internal() y sin escritura por REST", () => {
    for (const t of ["channel_accounts", "channel_tokens", "channel_product_links", "channel_jobs"]) {
      expect(code).toContain(`alter table ${t}`);
      expect(code).toMatch(new RegExp(`alter table ${t}\\s+enable row level security`));
    }
    expect(code).not.toMatch(/is_internal\(\)/);
    expect(code).not.toMatch(/grant\s+(insert|update|delete)/i);
    expect(code).not.toMatch(/create policy[^;]*for (insert|update|delete|all)/i);
  });

  it("toda función tiene search_path fijo y revoke explícito", () => {
    const fns = [...code.matchAll(/create or replace function (\w+)\(/g)].map((m) => m[1]!);
    expect(fns.length).toBeGreaterThan(15);
    for (const f of fns) {
      expect(code, f).toMatch(new RegExp(`revoke all on function ${f}\\(`));
    }
    expect(code.match(/security definer/g)!.length).toBe(code.match(/set search_path = public, pg_temp/g)!.length);
    // Sólo channel_account_set_writes es de authenticated.
    const authGrants = [...code.matchAll(/grant execute on function (\w+)\([^)]*\) to authenticated/g)].map((m) => m[1]);
    expect(authGrants).toEqual(["channel_account_set_writes"]);
  });

  it("los triggers nunca frenan la operación del POS", () => {
    for (const f of ["trg_channel_stock_change", "trg_channel_price_change", "trg_channel_link_push"]) {
      const body = code.slice(code.indexOf(`function ${f}()`));
      expect(body.slice(0, body.indexOf("$$;")), f).toMatch(/exception when others then\s+raise warning/);
    }
  });

  it("no toca nada de Mercado Libre", () => {
    expect(code).not.toMatch(/\bml_\w+/);
  });
});
