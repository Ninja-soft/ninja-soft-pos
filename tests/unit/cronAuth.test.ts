// @vitest-environment node
// _shared/cronAuth.ts (OPS-58): el X-Cron-Secret de las Edge de cron. Un error
// al leer platform_secrets es 503 secret_lookup_failed, no 403 forbidden.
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
  it("secreto ausente (fila o token vacío) → 403, nunca acepta vacío", () => {
    expect(cronAuthDecision("x", { data: null, error: null })).toMatchObject({ status: 403 });
    expect(cronAuthDecision("x", ok(""))).toMatchObject({ status: 403 });
    expect(cronAuthDecision("", ok(""))).toMatchObject({ status: 403 });
    expect(cronAuthDecision("", { data: null, error: null })).toMatchObject({ status: 403 });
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
  it("token incorrecto → 403 sin loguear error", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { c } = client(ok("tok"));
    await expect(verifyCronSecret(c, "nope", "fn_x")).resolves.toMatchObject({ status: 403 });
    expect(err).not.toHaveBeenCalled();
  });
});
