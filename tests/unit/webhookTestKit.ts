// OPS-24: utilidades compartidas por los tests de los webhooks de cobro
// extraídos a _shared (getnet, payway, nave, mobbex). Una base en memoria con
// el subconjunto del query builder de supabase-js de WebhookDbPort, un
// WebhookCtx que registra lo que anotó el handler y un fetch falso por URL.
// No es un test (no termina en .test.ts).
import type { WebhookDbPort, WebhookDbQuery, WebhookDbResult } from "@/supabase/functions/_shared/webhookDbPort";
import type { WebhookCtx } from "@/supabase/functions/_shared/webhookLog";

export type Row = Record<string, unknown>;
export type Write = { table: string; op: "update" | "insert"; values: Row; affected: number };
/** Falla inyectada: la operación `op` sobre `table` lanza (como un cliente caído). */
export type Fault = { table: string; op: "select" | "update" | "insert"; message: string };

export function createFakeDb(seed: Record<string, Row[]>, opts: { faults?: Fault[] } = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const writes: Write[] = [];
  const faultFor = (table: string, op: Fault["op"]) =>
    (opts.faults ?? []).find((f) => f.table === table && f.op === op)?.message ?? null;

  const db: WebhookDbPort = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const filters: ((r: Row) => boolean)[] = [];
      let update: Row | null = null;
      let insert: Row | null = null;
      let selected = false;
      let max: number | null = null;

      const run = (): WebhookDbResult => {
        const op = insert ? "insert" : update ? "update" : "select";
        const injected = faultFor(table, op);
        if (injected) throw new Error(injected);
        if (insert) {
          rows.push({ ...insert });
          writes.push({ table, op: "insert", values: insert, affected: 1 });
          return { data: null, error: null };
        }
        let matched = rows.filter((r) => filters.every((f) => f(r)));
        if (update) {
          for (const r of matched) Object.assign(r, update);
          writes.push({ table, op: "update", values: update, affected: matched.length });
          return { data: selected ? matched.map((r) => ({ id: r.id })) : null, error: null };
        }
        if (max !== null) matched = matched.slice(0, max);
        return { data: matched.map((r) => ({ ...r })), error: null };
      };

      const q: WebhookDbQuery = {
        select() {
          selected = true;
          return q;
        },
        update(values) {
          update = values;
          return q;
        },
        insert(values) {
          insert = values;
          return q;
        },
        eq(column, value) {
          filters.push((r) => r[column] === value);
          return q;
        },
        neq(column, value) {
          filters.push((r) => r[column] !== value);
          return q;
        },
        in(column, values) {
          filters.push((r) => values.includes(r[column]));
          return q;
        },
        gte(column, value) {
          filters.push((r) => String(r[column] ?? "") >= String(value));
          return q;
        },
        limit(count) {
          max = count;
          return q;
        },
        maybeSingle() {
          return Promise.resolve().then(() => {
            const res = run();
            const list = (res.data as Row[] | null) ?? [];
            return { data: list[0] ?? null, error: null };
          });
        },
        then(ok, ko) {
          return Promise.resolve().then(run).then(ok, ko);
        },
      };
      return q;
    },
  };
  return { db, tables, writes, updates: () => writes.filter((w) => w.op === "update" && w.table === "mp_payment_intents") };
}

export type WhLog = {
  tenant: string | null;
  refs: string[];
  done: boolean;
  fails: string[];
  notes: string[];
};

export function createWh(): { wh: WebhookCtx; log: WhLog } {
  const log: WhLog = { tenant: null, refs: [], done: false, fails: [], notes: [] };
  const wh: WebhookCtx = {
    tenant: (id) => {
      log.tenant = id ?? null;
    },
    ref: (id) => {
      if (id != null) log.refs.push(String(id));
    },
    done: () => {
      log.done = true;
    },
    fail: (err) => {
      log.fails.push(err instanceof Error ? err.message : String(err));
    },
    note: (text) => {
      log.notes.push(text);
    },
    defer: () => {},
  };
  return { wh, log };
}

export type FetchCall = { url: string; init: RequestInit };
export type Reply = Response | Error | ((call: FetchCall) => Response | Promise<Response>);

/**
 * Respuesta de un proveedor colgado: no contesta hasta que el handler aborta
 * por su tope (PAY-29). Sin signal falla enseguida (el test no queda colgado).
 */
export const hangUntilAbort = (call: FetchCall): Promise<Response> =>
  new Promise((_, reject) => {
    const signal = call.init.signal;
    if (!signal) return reject(new Error("fetch sin signal: el handler no puso tope"));
    signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")));
  });

/** Respuestas en orden, una por llamada (la última se repite). */
export const sequence = (...replies: (Response | Error)[]) => {
  let i = 0;
  return (): Response => {
    const r = replies[Math.min(i++, replies.length - 1)]!;
    if (r instanceof Error) throw r;
    return r.clone();
  };
};

/**
 * fetch falso: la primera regla cuyo prefijo coincide con la URL responde.
 * Sin regla → lanza (ninguna llamada a un proveedor real se escapa).
 */
export function createFakeFetch(rules: [prefix: string, reply: Reply][]) {
  const calls: FetchCall[] = [];
  const fetchFn = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const call = { url: String(url), init };
    calls.push(call);
    const rule = rules.find(([prefix]) => call.url.startsWith(prefix));
    if (!rule) throw new Error(`fetch no simulado: ${call.url}`);
    const reply = rule[1];
    if (reply instanceof Error) throw reply;
    if (typeof reply === "function") return reply(call);
    return reply.clone();
  };
  return { fetch: fetchFn, calls };
}

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export const post = (url: string, body: unknown) =>
  new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** Un webhook nunca debe llamar a una API real: los tests fallan si algo usa el fetch global. */
export function forbidGlobalFetch(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    throw new Error(`fetch global prohibido en tests de webhooks: ${String(input)}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}
