// @vitest-environment node
// _shared/cronAuth.ts (OPS-58): el X-Cron-Secret de las Edge de cron. Un error
// al leer platform_secrets es 503 secret_lookup_failed, no 403 forbidden.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  cronAuthDecision,
  safeEqual,
  verifyCronSecret,
  type CronSecretClient,
  type SecretLookup,
} from "@/supabase/functions/_shared/cronAuth";

const ok = (token: unknown): SecretLookup => ({ data: { secrets: { token } }, error: null });

function client(result: SecretLookup | Error) {
  const calls: string[] = [];
  const c: CronSecretClient = {
    from(t) {
      calls.push(`from:${t}`);
      return {
        select(cols) {
          calls.push(`select:${cols}`);
          return {
            eq(col, v) {
              calls.push(`eq:${col}=${v}`);
              return {
                maybeSingle: () => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result)),
              };
            },
          };
        },
      };
    },
  };
  return { c, calls };
}

afterEach(() => vi.restoreAllMocks());

describe("safeEqual", () => {
  it("igual / distinto / largos distintos", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("", "")).toBe(true);
  });
});

describe("cronAuthDecision", () => {
  it("token correcto → ok", () => {
    expect(cronAuthDecision("s3cr3t", ok("s3cr3t"))).toEqual({ ok: true });
  });
  it("token distinto → 403 forbidden", () => {
    expect(cronAuthDecision("otro", ok("s3cr3t"))).toEqual({ ok: false, status: 403, error: "forbidden" });
  });
  it("sin header → 403, nunca acepta vacío", () => {
    expect(cronAuthDecision("", ok(""))).toEqual({ ok: false, status: 403, error: "forbidden" });
    expect(cronAuthDecision("", { data: null, error: null })).toMatchObject({ status: 403 });
    expect(cronAuthDecision("", ok("s3cr3t"))).toMatchObject({ status: 403 });
  });
  it("OPS-68: header presente pero esta base no tiene token (fila o token vacío) → 503 cron_secret_not_configured", () => {
    const nc = { ok: false, status: 503, error: "cron_secret_not_configured" };
    expect(cronAuthDecision("x", { data: null, error: null })).toEqual(nc);
    expect(cronAuthDecision("x", ok(""))).toEqual(nc);
    expect(cronAuthDecision("x", { data: { secrets: null }, error: null })).toEqual(nc);
  });
  it("error de la consulta → 503 secret_lookup_failed (aunque el header coincida con nada)", () => {
    expect(cronAuthDecision("s3cr3t", { data: null, error: { message: "canceling statement due to statement timeout" } })).toEqual({
      ok: false,
      status: 503,
      error: "secret_lookup_failed",
    });
  });
});

describe("verifyCronSecret", () => {
  it("consulta platform_secrets('internal_cron') y valida", async () => {
    const { c, calls } = client(ok("tok"));
    await expect(verifyCronSecret(c, "tok", "fn_x")).resolves.toEqual({ ok: true });
    expect(calls).toEqual(["from:platform_secrets", "select:secrets", "eq:key=internal_cron"]);
  });
  it("error de la base → 503 y console.error", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { c } = client({ data: null, error: { message: "too many connections" } });
    await expect(verifyCronSecret(c, "tok", "fn_x")).resolves.toMatchObject({ status: 503, error: "secret_lookup_failed" });
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("too many connections");
  });
  it("excepción del cliente (fetch caído) → 503, no 403", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { c } = client(new Error("fetch failed"));
    await expect(verifyCronSecret(c, "tok", "fn_x")).resolves.toMatchObject({ status: 503 });
  });
  it("OPS-68: sin token cargado → 503 y console.error con ese código", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { c } = client(ok(""));
    await expect(verifyCronSecret(c, "tok", "fn_x")).resolves.toMatchObject({ status: 503, error: "cron_secret_not_configured" });
    expect(String(err.mock.calls[0]?.[0])).toContain("cron_secret_not_configured");
  });
  it("token incorrecto → 403 sin loguear error", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { c } = client(ok("tok"));
    await expect(verifyCronSecret(c, "nope", "fn_x")).resolves.toMatchObject({ status: 403 });
    expect(err).not.toHaveBeenCalled();
  });
});

// OPS-58 + OPS-58b: todas las Edge de cron validan con verifyCronSecret; ninguna
// vuelve a leer platform_secrets('internal_cron') inline ni compara con !==.
const CRON_EDGES = [
  "arca_wsfe",
  "pending_charges_sync",
  "delivery_channel_worker",
  "channel_worker",
  "process_pending_emails",
  "catalog_sync",
  "account_reminders",
  "alerts_email",
  "audit_anchor",
  "ml_full",
  "ml_worker",
  "mp_update_subscription_amount",
  "nubceo_sync",
  "platform_fx_sync",
  "platform_mp_reconcile",
  "reminders_email",
  "settlements",
  "shipping",
];
const FUNCTIONS = path.join(process.cwd(), "supabase", "functions");
const code = (fn: string) =>
  fs
    .readFileSync(path.join(FUNCTIONS, fn, "index.ts"), "utf8")
    .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("Edges de cron usan verifyCronSecret (OPS-58b)", () => {
  it.each(CRON_EDGES)("%s", (fn) => {
    const src = code(fn);
    expect(src).toContain('from "../_shared/cronAuth.ts"');
    expect(src).toContain(`verifyCronSecret(`);
    expect(src).toMatch(new RegExp(`verifyCronSecret\\(\\w+, \\w+, "${fn}"\\)`));
    expect(src, "lectura inline del secreto").not.toMatch(/["']internal_cron["']/);
    expect(src, "copia local de safeEqual").not.toMatch(/function safeEqual\(/);
  });

  it("ninguna otra Edge lee internal_cron inline", () => {
    const inline = fs
      .readdirSync(FUNCTIONS)
      .filter((d) => !d.startsWith("_") && fs.existsSync(path.join(FUNCTIONS, d, "index.ts")))
      .filter((d) => /["']internal_cron["']/.test(code(d)));
    expect(inline).toEqual([]);
  });
});
