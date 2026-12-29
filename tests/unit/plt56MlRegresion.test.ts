// @vitest-environment node
// =============================================================================
// PLT-56 (ADR-255) · regresión de Mercado Libre: el corte de sólo lectura de
// ML ahora pasa por el writeGate de la capa de canales
// (_shared/channels/writeGate.ts). Esta suite fija que el worker de ML hace
// EXACTAMENTE lo mismo que con PLT-55 (ADR-253):
//   - los mismos tres trabajos de escritura (stock_push, price_push, item_status);
//   - con la cuenta en sólo lectura: `done` + `writes_disabled`, una sola
//     consulta a ml_account_writes_enabled({ p_account }) y ninguna llamada a ML;
//   - sólo `true` habilita; si la consulta falla, error (se reintenta);
//   - los demás trabajos no consultan el modo y dan el mismo resultado y las
//     mismas llamadas con la escritura prendida o apagada.
// Nunca se llama a Mercado Libre: el fetch es falso.
// =============================================================================
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMlClient } from "@/supabase/functions/_shared/mercadolibre/client";
import { WRITE_JOB_KINDS, processJob, type JobDeps, type JobRow } from "@/supabase/functions/_shared/mercadolibre/worker";

type Call = { url: string; method: string; body: string | null };

function harness(writes: unknown) {
  const http: Call[] = [];
  const rpc: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const answers: Record<string, unknown> = {
    ml_item_stock_snapshot: { ml_item_id: "MLA1", user_product_id: null, stock_mode: "item", has_variations: false, push_enabled: true, links: [{ ml_variation_id: null, qty: 3 }] },
    ml_item_price_snapshot: { ml_item_id: "MLA1", price_source: "pos", has_variations: false, push_enabled: true, links: [{ ml_variation_id: null, price: 1999 }] },
  };
  const fetchFn = async (url: string, init?: RequestInit) => {
    http.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
    return new Response(JSON.stringify({ id: "MLA1", status: "active" }), { status: 200 });
  };
  const d: JobDeps = {
    rpc: async (fn, args) => {
      rpc.push({ fn, args });
      if (fn === "ml_account_writes_enabled") {
        if (writes instanceof Error) throw writes;
        return writes;
      }
      return answers[fn] ?? null;
    },
    client: () => createMlClient({ fetch: fetchFn, getToken: async () => "T" }),
    postForm: async () => ({ ids: ["FD-1"] }),
    rand: () => 0.5,
  };
  return { d, http, rpc };
}

const job = (kind: string, over: Partial<JobRow> = {}): JobRow => ({
  id: "j",
  account_id: "acc",
  tenant_id: "t",
  kind,
  ref: "MLA1",
  payload: kind === "item_status" ? { status: "paused" } : { item_id: "row" },
  attempts: 1,
  max_attempts: 8,
  ...over,
});

const WRITE_KINDS = ["stock_push", "price_push", "item_status"];
const OTHER_KINDS = ["item_refresh", "answer_question", "claim_refresh", "order_refresh", "me1_tracking", "item_publish", "desconocido"];

describe("PLT-56 · Mercado Libre sin cambios de comportamiento", () => {
  it("los trabajos de escritura siguen siendo exactamente los de PLT-55", () => {
    expect([...WRITE_JOB_KINDS].sort()).toEqual([...WRITE_KINDS].sort());
  });

  it.each(WRITE_KINDS)("%s en sólo lectura: done + writes_disabled, una consulta y ninguna llamada a ML", async (kind) => {
    for (const v of [false, null, undefined, { ok: true }, "true", 1]) {
      const { d, http, rpc } = harness(v);
      expect(await processJob(d, job(kind))).toEqual({ status: "done", note: "writes_disabled" });
      expect(http).toHaveLength(0);
      expect(rpc).toEqual([{ fn: "ml_account_writes_enabled", args: { p_account: "acc" } }]);
    }
  });

  it.each(WRITE_KINDS)("%s con la escritura habilitada: consulta primero y después escribe en ML", async (kind) => {
    const { d, http, rpc } = harness(true);
    expect(await processJob(d, job(kind))).toEqual({ status: "done" });
    expect(rpc[0]).toEqual({ fn: "ml_account_writes_enabled", args: { p_account: "acc" } });
    expect(rpc.filter((r) => r.fn === "ml_account_writes_enabled")).toHaveLength(1);
    expect(http.some((c) => c.method === "PUT")).toBe(true);
  });

  it.each(WRITE_KINDS)("%s: si no se puede leer el modo, error (se reintenta) y no escribe", async (kind) => {
    const { d, http } = harness(new Error("connection reset"));
    const r = await processJob(d, job(kind));
    expect(r.status).toBe("error");
    expect(http).toHaveLength(0);
  });

  it.each(OTHER_KINDS)("%s no consulta el modo y hace lo mismo con la escritura prendida o apagada", async (kind) => {
    const on = harness(true);
    const off = harness(false);
    const rOn = await processJob(on.d, job(kind));
    const rOff = await processJob(off.d, job(kind));
    expect(rOff).toEqual(rOn);
    expect(off.rpc).toEqual(on.rpc);
    expect(off.http).toEqual(on.http);
    expect(on.rpc.some((r) => r.fn === "ml_account_writes_enabled")).toBe(false);
  });

  it("el worker de ML usa el writeGate de la capa y la Edge ml_worker no cambió de forma", () => {
    const root = process.cwd();
    const worker = readFileSync(join(root, "supabase/functions/_shared/mercadolibre/worker.ts"), "utf8");
    expect(worker).toContain('from "../channels/writeGate.ts"');
    expect(worker).toMatch(/writeGate\(job\.kind, WRITE_JOB_KINDS, \(\) => writesEnabled\(deps, job\.account_id\)\)/);
    expect(worker).toMatch(/ml_account_writes_enabled/);
    // ml_worker sigue con su propia cola (ml_jobs_claim / ml_job_finish): ML no se migra en PLT-56.
    const edge = readFileSync(join(root, "supabase/functions/ml_worker/index.ts"), "utf8");
    expect(edge).toContain('rpc("ml_jobs_claim"');
    expect(edge).toContain('rpc("ml_job_finish"');
    expect(edge).not.toMatch(/channel_/);
  });
});
