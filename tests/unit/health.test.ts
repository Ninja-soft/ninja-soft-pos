// @vitest-environment node
// Healthcheck (F1.5 · ADR-098).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  APP_VERSION,
  DEEP_CHECK_TIMEOUT_MS,
  OPS_THRESHOLDS,
  baseReport,
  deepChecks,
  opsAuthorized,
  opsBreaches,
  opsCheck,
} from "@/lib/health";

const PKG_VERSION = (
  JSON.parse(
    readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
  ) as { version: string }
).version;

describe("healthcheck", () => {
  it("liveness con env y commit corto, sin secretos", () => {
    const r = baseReport(
      {
        VERCEL_ENV: "production",
        VERCEL_GIT_COMMIT_SHA: "abcdef1234567",
        SUPABASE_SERVICE_ROLE_KEY: "secreto",
      },
      new Date("2026-10-13T00:00:00Z"),
    );
    expect(r).toEqual({
      status: "ok",
      service: "ninja-soft-pos",
      version: PKG_VERSION,
      env: "production",
      commit: "abcdef1",
      time: "2026-10-13T00:00:00.000Z",
    });
    expect(JSON.stringify(r)).not.toContain("secreto");
  });

  it("version sale de package.json, no de npm_package_version (OPS-53)", () => {
    expect(APP_VERSION).toBe(PKG_VERSION);
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(baseReport({ npm_package_version: "9.9.9" }).version).toBe(
      PKG_VERSION,
    );
    expect(baseReport({}).version).toBe(PKG_VERSION);
  });

  it("deep: prueba Auth y la base con la anon key", async () => {
    const fetchFn = vi.fn(async () => new Response("[]", { status: 200 }));
    const checks = await deepChecks({
      fetchFn,
      supabaseUrl: "https://abc.supabase.co/",
      anonKey: "anon",
    });
    expect(checks.supabase_auth.ok).toBe(true);
    expect(checks.supabase_db.ok).toBe(true);
    const urls = fetchFn.mock.calls
      .map((c) => (c as unknown as [string])[0])
      .sort();
    expect(urls).toEqual([
      "https://abc.supabase.co/auth/v1/health",
      "https://abc.supabase.co/rest/v1/plans?select=key&limit=1",
    ]);
  });

  it("deep: caída o sin configurar = no ok", async () => {
    const down = await deepChecks({
      fetchFn: async () => {
        throw new TypeError("fetch failed");
      },
      supabaseUrl: "https://abc.supabase.co",
      anonKey: "anon",
    });
    expect(down.supabase_auth).toMatchObject({
      ok: false,
      status: null,
      error: "unreachable",
    });
    const err = await deepChecks({
      fetchFn: async () => new Response("", { status: 503 }),
      supabaseUrl: "https://x",
      anonKey: "a",
    });
    expect(err.supabase_db).toMatchObject({ ok: false, status: 503 });
    const none = await deepChecks({
      fetchFn: vi.fn(),
      supabaseUrl: undefined,
      anonKey: undefined,
    });
    expect(none.supabase_auth.error).toBe("not_configured");
  });
});

// OPS-32 · ADR-220: bloque `ops` (crons y colas) detrás de x-health-token.

const SUMMARY = {
  crons_failed_1h: 0,
  crons_stale: 0,
  crons_runs_1h: 530,
  arca_dead_letter: 0,
  webhook_errors_1h: 0,
  offline_pending_24h: 0,
  computed_at: "2026-12-27T00:00:00Z",
};

describe("healthcheck · ops (OPS-32)", () => {
  it("token: sin env, sin header o distinto = no autorizado", () => {
    expect(opsAuthorized("abc", undefined)).toBe(false);
    expect(opsAuthorized("abc", "")).toBe(false);
    expect(opsAuthorized(null, "secreto-largo-de-al-menos-32-caracteres")).toBe(
      false,
    );
    expect(
      opsAuthorized(
        "secreto-largo-de-al-menos-32-caractere",
        "secreto-largo-de-al-menos-32-caracteres",
      ),
    ).toBe(false);
    expect(
      opsAuthorized(
        "secreto-largo-de-al-menos-32-caracteresX",
        "secreto-largo-de-al-menos-32-caracteres",
      ),
    ).toBe(false);
    expect(
      opsAuthorized(
        "secreto-largo-de-al-menos-32-caracteres",
        "secreto-largo-de-al-menos-32-caracteres",
      ),
    ).toBe(true);
    // Env más corta que OPS_TOKEN_MIN_LENGTH: el bloque queda apagado aunque coincida.
    expect(opsAuthorized("corto", "corto")).toBe(false);
  });

  it("umbrales: superarlos da breaches; null (sin pg_cron) no cuenta", () => {
    expect(opsBreaches(SUMMARY)).toEqual([]);
    expect(
      opsBreaches({
        ...SUMMARY,
        crons_stale: 1,
        webhook_errors_1h: OPS_THRESHOLDS.webhook_errors_1h,
      }),
    ).toEqual(["crons_stale", "webhook_errors_1h"]);
    expect(
      opsBreaches({ ...SUMMARY, crons_failed_1h: null, crons_stale: null }),
    ).toEqual([]);
  });

  it("opsCheck llama la RPC con el service role y devuelve sólo conteos", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ ...SUMMARY, tenant: "x" }), {
          status: 200,
        }),
    );
    const r = await opsCheck({
      fetchFn,
      supabaseUrl: "https://abc.supabase.co/",
      serviceKey: "svc",
    });
    expect(r).toMatchObject({ ok: true, status: 200, breaches: [] });
    expect(r.counts).toEqual({
      crons_failed_1h: 0,
      crons_stale: 0,
      crons_runs_1h: 530,
      arca_dead_letter: 0,
      webhook_errors_1h: 0,
      offline_pending_24h: 0,
    });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://abc.supabase.co/rest/v1/rpc/ops_health_summary");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer svc",
    );
  });

  it("opsCheck: umbral superado, RPC caída o sin configurar = no ok", async () => {
    const bad = await opsCheck({
      fetchFn: async () =>
        new Response(JSON.stringify({ ...SUMMARY, arca_dead_letter: 2 }), {
          status: 200,
        }),
      supabaseUrl: "https://x",
      serviceKey: "s",
    });
    expect(bad).toMatchObject({ ok: false, breaches: ["arca_dead_letter"] });
    const err = await opsCheck({
      fetchFn: async () => new Response("", { status: 401 }),
      supabaseUrl: "https://x",
      serviceKey: "s",
    });
    expect(err).toMatchObject({ ok: false, status: 401, error: "rpc_failed" });
    const none = await opsCheck({
      fetchFn: vi.fn(),
      supabaseUrl: "https://x",
      serviceKey: undefined,
    });
    expect(none.error).toBe("not_configured");
  });
});

describe("GET /api/health · ops (OPS-32)", () => {
  async function call(
    url: string,
    headers: Record<string, string> = {},
    summary: Record<string, unknown> = SUMMARY,
  ) {
    vi.resetModules();
    const fetchMock = vi.fn(async (input: string) =>
      input.includes("/rpc/ops_health_summary")
        ? new Response(JSON.stringify(summary), { status: 200 })
        : new Response("[]", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { GET } = await import("@/app/api/health/route");
    const { NextRequest } = await import("next/server");
    const res = await GET(new NextRequest(url, { headers }));
    vi.unstubAllGlobals();
    return {
      res,
      body: (await res.json()) as Record<string, unknown>,
      fetchMock,
    };
  }

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://abc.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "svc");
    vi.stubEnv(
      "HEALTH_OPS_TOKEN",
      "token-de-prueba-largo-de-32-caracteres-o-mas",
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  it("sin token (o token malo) no expone ops ni llama la RPC", async () => {
    for (const headers of [{}, { "x-health-token": "otro" }] as Record<
      string,
      string
    >[]) {
      const { res, body, fetchMock } = await call(
        "https://pos.test/api/health?deep=1&ops=1",
        headers,
      );
      expect(res.status).toBe(200);
      expect(body).not.toHaveProperty("ops");
      expect(
        fetchMock.mock.calls.some((c) =>
          String(c[0]).includes("ops_health_summary"),
        ),
      ).toBe(false);
    }
  });

  it("sin HEALTH_OPS_TOKEN el bloque no se activa aunque manden header", async () => {
    vi.stubEnv("HEALTH_OPS_TOKEN", "");
    const { body } = await call("https://pos.test/api/health?deep=1&ops=1", {
      "x-health-token": "",
    });
    expect(body).not.toHaveProperty("ops");
  });

  it("la caché de ops no se filtra a un pedido sin token en la misma instancia", async () => {
    vi.resetModules();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) =>
        input.includes("/rpc/ops_health_summary")
          ? new Response(JSON.stringify(SUMMARY), { status: 200 })
          : new Response("[]", { status: 200 }),
      ),
    );
    const { GET } = await import("@/app/api/health/route");
    const { NextRequest } = await import("next/server");
    const url = "https://pos.test/api/health?deep=1&ops=1";
    const withToken = await (
      await GET(
        new NextRequest(url, {
          headers: {
            "x-health-token": "token-de-prueba-largo-de-32-caracteres-o-mas",
          },
        }),
      )
    ).json();
    expect(withToken).toHaveProperty("ops");
    const without = await (await GET(new NextRequest(url))).json();
    expect(without).not.toHaveProperty("ops");
    vi.unstubAllGlobals();
  });

  it("con token: ops con conteos; umbral superado = degraded y 503", async () => {
    const h = {
      "x-health-token": "token-de-prueba-largo-de-32-caracteres-o-mas",
    };
    const ok = await call("https://pos.test/api/health?deep=1&ops=1", h);
    expect(ok.res.status).toBe(200);
    expect(ok.body.status).toBe("ok");
    expect(ok.body.ops).toMatchObject({ ok: true, breaches: [] });

    const bad = await call("https://pos.test/api/health?deep=1&ops=1", h, {
      ...SUMMARY,
      crons_stale: 2,
    });
    expect(bad.res.status).toBe(503);
    expect(bad.body.status).toBe("degraded");
    expect(bad.body.ops).toMatchObject({
      ok: false,
      breaches: ["crons_stale"],
    });
  });
});

// OPS-31: el monitor de uptime externo mira sólo el código HTTP. Una caída de
// Supabase tiene que dar 503 (no 200 con el error en el JSON), igual en GET y
// en HEAD, sin caché y con un tope de 10 s por chequeo.
describe("GET/HEAD /api/health?deep=1 · monitor de uptime (OPS-31)", () => {
  type Fail = "ok" | "auth" | "db" | "timeout";

  // Simula Supabase: `fail` decide qué chequeo se cae y cómo.
  function supabaseMock(fail: Fail) {
    return vi.fn(async (input: string) => {
      const isAuth = input.includes("/auth/v1/health");
      if (fail === "timeout") {
        // Lo mismo que tira fetch cuando vence AbortSignal.timeout().
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      if (fail === "auth" && isAuth) return new Response("", { status: 500 });
      if (fail === "db" && !isAuth) return new Response("", { status: 503 });
      return new Response("[]", { status: 200 });
    });
  }

  // Importa la ruta de cero (sin la caché de 10 s de otro test) y la llama.
  async function call(method: "GET" | "HEAD", fail: Fail) {
    vi.resetModules();
    vi.stubGlobal("fetch", supabaseMock(fail));
    const route = await import("@/app/api/health/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest("https://pos.test/api/health?deep=1", { method });
    const res = await route[method](req);
    vi.unstubAllGlobals();
    return res;
  }

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://abc.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
  });
  afterEach(() => vi.unstubAllEnvs());

  const cases: [Fail, number, string][] = [
    ["ok", 200, "todo OK"],
    ["auth", 503, "falla Auth"],
    ["db", 503, "falla la base"],
    ["timeout", 503, "timeout"],
  ];

  for (const [fail, status, label] of cases) {
    it(`${label} → ${status} en GET y en HEAD, sin caché`, async () => {
      const get = await call("GET", fail);
      expect(get.status).toBe(status);
      expect(get.headers.get("cache-control")).toBe("no-store");
      const body = (await get.json()) as { status: string; checks: Record<string, { error?: string }> };
      expect(body.status).toBe(status === 200 ? "ok" : "degraded");
      if (fail === "timeout") expect(body.checks.supabase_db?.error).toBe("timeout");

      const head = await call("HEAD", fail);
      expect(head.status).toBe(status);
      expect(head.headers.get("cache-control")).toBe("no-store");
      expect(await head.text()).toBe("");
    });
  }

  it("cada chequeo de Supabase corta a los 10 s", async () => {
    expect(DEEP_CHECK_TIMEOUT_MS).toBe(10_000);
    const spy = vi.spyOn(AbortSignal, "timeout");
    await deepChecks({
      fetchFn: async () => new Response("[]", { status: 200 }),
      supabaseUrl: "https://abc.supabase.co",
      anonKey: "anon",
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls.every(([ms]) => ms === 10_000)).toBe(true);
    spy.mockRestore();
  });
});
