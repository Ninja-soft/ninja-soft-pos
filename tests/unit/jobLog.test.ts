// @vitest-environment node
// OPS-38 (ADR-268): withJobLog registra el resultado de las corridas de cron de
// las Edge sin cambiar la respuesta.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildJobRun,
  cronMode,
  extractCounts,
  isForeignCronRejection,
  resolveJobStatus,
  withJobLog,
} from "@/supabase/functions/_shared/jobLog";

const g = globalThis as Record<string, unknown>;

afterEach(() => {
  delete g.Deno;
  delete g.EdgeRuntime;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  g.Deno = {
    env: {
      get: (k: string) => ({ SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "svc" })[k],
    },
  };
  const waits: Promise<unknown>[] = [];
  g.EdgeRuntime = { waitUntil: (p: Promise<unknown>) => waits.push(p) };
  const fetchMock = vi.fn(async (..._args: unknown[]) => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return { waits, fetchMock, log };
}

const cronReq = (body: unknown = { mode: "cron" }) =>
  new Request("https://f/fn", {
    method: "POST",
    headers: { "X-Cron-Secret": "s3cr3t", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Call = [string, RequestInit];
const calls = (fetchMock: ReturnType<typeof vi.fn>) =>
  (fetchMock.mock.calls as unknown as Call[]).map(([url, init]) => ({
    url,
    body: JSON.parse(init.body as string) as Record<string, unknown>,
  }));
const byRpc = (fetchMock: ReturnType<typeof vi.fn>, fn: string) =>
  calls(fetchMock).filter((c) => c.url === `https://x.supabase.co/rest/v1/rpc/${fn}`);

describe("extractCounts / resolveJobStatus / buildJobRun", () => {
  it("toma processed y failed (número o lista) y sólo el código de error", () => {
    expect(extractCounts({ processed: 3, failed: 0, sent: 3, detail: "x" })).toEqual({ processed: 3, failed: 0, error: null });
    expect(extractCounts({ processed: [1, 2], failed: ["a"], error: "query_failed" })).toEqual({
      processed: 2,
      failed: 1,
      error: "query_failed",
    });
    expect(extractCounts({ result: { processed: 5, failed: 2 } })).toEqual({ processed: 5, failed: 2, error: null });
    expect(extractCounts([1, 2])).toEqual({ processed: null, failed: null, error: null });
    expect(extractCounts({ processed: -1, failed: "2" })).toEqual({ processed: null, failed: null, error: null });
  });

  it("status: error (excepción, >= 400 salvo 409/429), failed (fallos parciales) u ok", () => {
    expect(resolveJobStatus({ httpStatus: 200, failed: 0, error: null })).toBe("ok");
    expect(resolveJobStatus({ httpStatus: 202, failed: null, error: null })).toBe("ok");
    expect(resolveJobStatus({ httpStatus: 200, failed: 2, error: null })).toBe("failed");
    expect(resolveJobStatus({ httpStatus: 500, failed: null, error: null })).toBe("error");
    expect(resolveJobStatus({ httpStatus: 403, failed: null, error: null })).toBe("error");
    expect(resolveJobStatus({ httpStatus: 400, failed: null, error: null })).toBe("error");
    expect(resolveJobStatus({ httpStatus: 409, failed: null, error: null })).toBe("ok");
    expect(resolveJobStatus({ httpStatus: null, failed: null, error: new Error("x") })).toBe("error");
  });

  it("buildJobRun recorta el error, tapa tokens y pone http_<status> si no hay mensaje", () => {
    const run = buildJobRun({
      name: "nubceo-sync",
      startedAt: new Date("2027-01-01T00:00:00Z"),
      durationMs: 12.4,
      httpStatus: 503,
      processed: null,
      failed: null,
      error: null,
    });
    expect(run).toEqual({
      job_name: "nubceo-sync",
      started_at: "2027-01-01T00:00:00.000Z",
      duration_ms: 12,
      status: "error",
      http_status: 503,
      processed: null,
      failed: null,
      error: "http_503",
    });
    const long = buildJobRun({
      name: "x",
      startedAt: new Date(),
      durationMs: -5,
      httpStatus: null,
      processed: null,
      failed: null,
      error: new Error("Bearer abc.def " + "y".repeat(600)),
    });
    expect(long.duration_ms).toBe(0);
    expect(long.error!.length).toBeLessThanOrEqual(300);
    expect(long.error).toContain("Bearer ***");
  });
});

describe("withJobLog", () => {
  it("éxito: misma respuesta, una línea de log y la fila en ops_job_runs, sin incidente", async () => {
    const { waits, fetchMock, log } = setup();
    const handler = withJobLog("arca-wsfe", async (req) => {
      const b = (await req.json()) as { mode: string };
      return jsonRes({ processed: 4, failed: 0, sent: 4, via: b.mode });
    });
    const res = await handler(cronReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 4, failed: 0, sent: 4, via: "cron" });
    await Promise.all(waits);

    expect(byRpc(fetchMock, "ops_incident_upsert")).toHaveLength(0);
    const rec = byRpc(fetchMock, "ops_job_run_record");
    expect(rec).toHaveLength(1);
    expect(rec[0]!.body).toMatchObject({
      p_job_name: "arca-wsfe",
      p_status: "ok",
      p_http_status: 200,
      p_processed: 4,
      p_failed: 0,
      p_error: null,
    });
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"evt":"job_run"'));
    expect(lines).toHaveLength(1);
    // Nunca el secreto ni el body del pedido.
    expect(lines[0]).not.toContain("s3cr3t");
    expect(lines[0]).not.toContain('"mode"');
    expect(JSON.stringify(calls(fetchMock))).not.toContain("s3cr3t");
  });

  it("failed > 0: incidente medium edge/job:<name> y status failed", async () => {
    const { waits, fetchMock } = setup();
    const handler = withJobLog("pending-charges-sync", () => jsonRes({ checked: 5, processed: 5, failed: 2 }));
    await handler(cronReq());
    await Promise.all(waits);
    const inc = byRpc(fetchMock, "ops_incident_upsert");
    expect(inc).toHaveLength(1);
    expect(inc[0]!.body).toMatchObject({
      p_source: "edge",
      p_key: "job:pending-charges-sync",
      p_severity: "medium",
      p_count: 1,
    });
    expect(byRpc(fetchMock, "ops_job_run_record")[0]!.body).toMatchObject({ p_status: "failed", p_failed: 2 });
  });

  it("excepción: incidente high y se vuelve a lanzar (Deno responde 500 como antes)", async () => {
    const { waits, fetchMock } = setup();
    const handler = withJobLog("shipping-worker", () => {
      throw new Error("boom");
    });
    await expect(handler(cronReq())).rejects.toThrow("boom");
    await Promise.all(waits);
    const inc = byRpc(fetchMock, "ops_incident_upsert");
    expect(inc).toHaveLength(1);
    expect(inc[0]!.body).toMatchObject({ p_key: "job:shipping-worker", p_severity: "high" });
    expect(byRpc(fetchMock, "ops_job_run_record")[0]!.body).toMatchObject({
      p_status: "error",
      p_http_status: null,
      p_error: "boom",
    });
  });

  it("un 500 del handler queda como error con el código del body (no el detail)", async () => {
    const { waits, fetchMock } = setup();
    const handler = withJobLog("alerts-email", () => jsonRes({ error: "internal", detail: "secreto adentro" }, 500));
    const res = await handler(cronReq());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal", detail: "secreto adentro" });
    await Promise.all(waits);
    const rec = byRpc(fetchMock, "ops_job_run_record")[0]!.body;
    expect(rec).toMatchObject({ p_status: "error", p_http_status: 500, p_error: "internal" });
    expect(JSON.stringify(calls(fetchMock))).not.toContain("secreto adentro");
  });

  it("respuesta no JSON: pasa intacta y se registra sin números", async () => {
    const { waits, fetchMock } = setup();
    const handler = withJobLog("catalog-sync-continue", () => new Response("hola", { status: 200 }));
    const res = await handler(cronReq());
    expect(await res.text()).toBe("hola");
    await Promise.all(waits);
    expect(byRpc(fetchMock, "ops_job_run_record")[0]!.body).toMatchObject({
      p_status: "ok",
      p_processed: null,
      p_failed: null,
    });
  });

  it("OPS-68: 403 forbidden (secreto ajeno, p. ej. una base de CI) no es corrida: sin fila ni incidente, una línea job_auth_rejected", async () => {
    const { waits, fetchMock } = setup();
    const warn = console.warn as unknown as ReturnType<typeof vi.fn>;
    const handler = withJobLog("pending-charges-sync", () => jsonRes({ error: "forbidden" }, 403));
    const res = await handler(cronReq());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
    await Promise.all(waits);
    expect(fetchMock).not.toHaveBeenCalled();
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"evt":"job_auth_rejected"'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ job_name: "pending-charges-sync", http_status: 403 });
    expect(lines[0]).not.toContain("s3cr3t");
  });

  it("OPS-68: lo que sí es nuestro sigue contando: 503 de cronAuth, 403 con otro código, 401", async () => {
    for (const [body, status, code] of [
      [{ error: "cron_secret_not_configured" }, 503, "cron_secret_not_configured"],
      [{ error: "secret_lookup_failed" }, 503, "secret_lookup_failed"],
      [{ error: "feature_not_in_plan" }, 403, "feature_not_in_plan"],
      [{ error: "unauthorized" }, 401, "unauthorized"],
    ] as const) {
      const { waits, fetchMock } = setup();
      await withJobLog("pending-charges-sync", () => jsonRes(body, status))(cronReq());
      await Promise.all(waits);
      expect(byRpc(fetchMock, "ops_incident_upsert")).toHaveLength(1);
      expect(byRpc(fetchMock, "ops_job_run_record")[0]!.body).toMatchObject({
        p_status: "error",
        p_http_status: status,
        p_error: code,
      });
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("OPS-68: isForeignCronRejection sólo para 403 + forbidden", () => {
    expect(isForeignCronRejection(403, "forbidden")).toBe(true);
    expect(isForeignCronRejection(403, null)).toBe(false);
    expect(isForeignCronRejection(403, "feature_not_in_plan")).toBe(false);
    expect(isForeignCronRejection(401, "forbidden")).toBe(false);
    expect(isForeignCronRejection(503, "secret_lookup_failed")).toBe(false);
    expect(isForeignCronRejection(null, "forbidden")).toBe(false);
  });

  it("pedidos que no son del cron (sin X-Cron-Secret) pasan directo, sin registrar", async () => {
    const { waits, fetchMock, log } = setup();
    const inner = vi.fn(() => jsonRes({ ok: true, failed: 3 }));
    const handler = withJobLog("arca-wsfe", inner);
    const req = new Request("https://f/fn", { method: "POST", body: "{}" });
    const res = await handler(req);
    expect(inner).toHaveBeenCalledWith(req);
    expect(res.status).toBe(200);
    await handler(new Request("https://f/fn", { method: "OPTIONS", headers: { "X-Cron-Secret": "s" } }));
    await Promise.all(waits);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("si el registro falla (red, RPC inexistente), la Edge responde igual", async () => {
    const { waits } = setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("red caída");
      }),
    );
    vi.spyOn(console, "log").mockImplementation(() => {
      throw new Error("log roto");
    });
    const handler = withJobLog("ml-tokens", () => jsonRes({ processed: 1, failed: 1 }));
    const res = await handler(cronReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 1, failed: 1 });
    await expect(Promise.all(waits)).resolves.toBeDefined();
  });

  it("si el resolver del nombre lanza, el handler corre igual sin registrar", async () => {
    const { fetchMock } = setup();
    const handler = withJobLog(
      () => {
        throw new Error("x");
      },
      () => jsonRes({ ok: true }),
    );
    const res = await handler(cronReq());
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("nombre por mode (ml_worker): lee un clon y el handler recibe el body intacto", async () => {
    const { waits, fetchMock } = setup();
    const names: Record<string, string> = { cron: "ml-worker", tokens: "ml-tokens" };
    const handler = withJobLog(
      async (req) => names[(await cronMode(req)) ?? "cron"] ?? "ml-worker",
      async (req) => jsonRes({ ok: true, got: await req.json() }),
    );
    const res = await handler(cronReq({ mode: "tokens" }));
    expect(await res.json()).toEqual({ ok: true, got: { mode: "tokens" } });
    await Promise.all(waits);
    expect(byRpc(fetchMock, "ops_job_run_record")[0]!.body).toMatchObject({ p_job_name: "ml-tokens" });
    expect(await cronMode(new Request("https://f", { method: "POST", body: "no json" }))).toBeNull();
  });
});
