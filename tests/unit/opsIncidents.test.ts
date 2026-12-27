// @vitest-environment node
// OPS-35 (ADR-229): incidentes desde /api/client-error — umbral por clave,
// tope por instancia, sin PII y dormido sin la key de service role.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  clientIncidentKey,
  clientIncidentSample,
  CLIENT_INCIDENT_THRESHOLD,
  createIncidentCounter,
  upsertOpsIncident,
} from "@/lib/ops/incidents";
import { POST } from "@/app/api/client-error/route";

describe("createIncidentCounter", () => {
  it("dispara al llegar al umbral dentro de la ventana y reinicia la cuenta", () => {
    const c = createIncidentCounter(3, 1000, 10);
    expect([c.hit("a", 0), c.hit("a", 1), c.hit("a", 2)]).toEqual([false, false, true]);
    expect([c.hit("a", 3), c.hit("a", 4), c.hit("a", 5)]).toEqual([false, false, true]);
  });

  it("fuera de la ventana la cuenta vuelve a empezar", () => {
    const c = createIncidentCounter(2, 1000, 10);
    expect(c.hit("a", 0)).toBe(false);
    expect(c.hit("a", 1500)).toBe(false);
    expect(c.hit("a", 1600)).toBe(true);
  });

  it("tope de disparos por ventana para toda la instancia", () => {
    const c = createIncidentCounter(1, 1000, 2);
    expect([c.hit("a", 0), c.hit("b", 1), c.hit("c", 2)]).toEqual([true, true, false]);
    expect(c.hit("d", 1500)).toBe(true);
  });

  it("tope de claves en memoria", () => {
    const c = createIncidentCounter(2, 1000, 10, 2);
    c.hit("a", 0);
    c.hit("b", 0);
    expect(c.hit("c", 1)).toBe(false);
    expect(c.hit("c", 2)).toBe(false);
  });
});

describe("clientIncidentKey", () => {
  it("usa el digest si hay, si no nombre + path sin ids, y tacha PII", () => {
    expect(clientIncidentKey({ kind: "unknown", name: "TypeError", digest: "123abc", path: "/pos" })).toBe("unknown:digest:123abc");
    expect(clientIncidentKey({ kind: "unknown", name: "TypeError", digest: null, path: "/clientes/ana@x.com" })).toBe(
      "unknown:TypeError@/clientes/[email]",
    );
    expect(
      clientIncidentKey({ kind: "unknown", name: "TypeError", digest: null, path: "/ventas/0b6c1a2e-1111-4222-8333-444455556666/ticket/123" }),
    ).toBe("unknown:TypeError@/ventas/:id/ticket/:id");
    // Un digest con otra forma (lo manda el cliente) no se usa como clave.
    expect(clientIncidentKey({ kind: "unknown", name: "TypeError", digest: "ana@x.com", path: "/pos" })).toBe("unknown:TypeError@/pos");
  });

  it("la muestra no lleva el mensaje", () => {
    expect(clientIncidentSample({ name: "TypeError", boundary: "panel", path: "/clientes/30123456", digest: "abc" })).toBe(
      "TypeError en panel /clientes/:id digest abc",
    );
  });
});

describe("upsertOpsIncident", () => {
  it("sin URL o sin key no llama a nada", async () => {
    const fetchFn = vi.fn();
    expect(await upsertOpsIncident({ fetchFn, supabaseUrl: undefined, serviceKey: "k" }, { source: "edge", key: "x", severity: "low" })).toBe(false);
    expect(await upsertOpsIncident({ fetchFn, supabaseUrl: "https://s", serviceKey: undefined }, { source: "edge", key: "x", severity: "low" })).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("llama a la RPC con la muestra tachada y no tira si falla", async () => {
    const fetchFn = vi.fn(async () => new Response("null", { status: 200 }));
    const ok = await upsertOpsIncident(
      { fetchFn, supabaseUrl: "https://s.example/", serviceKey: "svc" },
      { source: "client_error", key: "k", severity: "medium", sample: "boom ana@x.com dni 30123456", count: 5 },
    );
    expect(ok).toBe(true);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://s.example/rest/v1/rpc/ops_incident_upsert");
    expect(JSON.parse(String(init.body))).toEqual({
      p_source: "client_error",
      p_key: "k",
      p_severity: "medium",
      p_sample: "boom [email] dni [doc]",
      p_tenant: null,
      p_count: 5,
    });
    const failing = vi.fn(async () => {
      throw new Error("down");
    });
    expect(await upsertOpsIncident({ fetchFn: failing, supabaseUrl: "https://s", serviceKey: "svc" }, { source: "edge", key: "x", severity: "low" })).toBe(false);
  });
});

describe("POST /api/client-error → ops_incidents", () => {
  const body = (digest: string, message = "boom pepe@x.com") =>
    JSON.stringify({
      boundary: "panel",
      kind: "unknown",
      name: "TypeError",
      message,
      digest,
      path: "/pos",
      stack: null,
      release: null,
    });
  const req = (b: string, ip: string) =>
    new NextRequest("http://localhost:3000/api/client-error", {
      method: "POST",
      body: b,
      headers: { host: "localhost:3000", "content-type": "application/json", "x-forwarded-for": ip },
    });

  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fetchSpy = vi.fn(async () => new Response("null", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("sin la key de service role no abre incidentes", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://s.example");
    for (let i = 0; i < CLIENT_INCIDENT_THRESHOLD; i++) {
      expect((await POST(req(body("dormido"), "10.0.0.1"))).status).toBe(204);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("abre el incidente al repetirse N veces, una sola llamada y sin PII", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "svc-test");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://s.example");
    for (let i = 0; i < CLIENT_INCIDENT_THRESHOLD - 1; i++) {
      expect((await POST(req(body("abc123"), "10.0.0.2"))).status).toBe(204);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await POST(req(body("abc123"), "10.0.0.2"))).status).toBe(204);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://s.example/rest/v1/rpc/ops_incident_upsert");
    const sent = JSON.parse(String(init.body));
    expect(sent).toMatchObject({
      p_source: "client_error",
      p_key: "unknown:digest:abc123",
      p_severity: "medium",
      p_count: CLIENT_INCIDENT_THRESHOLD,
    });
    expect(sent.p_sample).toBe("TypeError en panel /pos digest abc123");
    expect(JSON.stringify(sent)).not.toContain("pepe@x.com");
    // Otro error distinto no suma al anterior.
    expect((await POST(req(body("otro"), "10.0.0.3"))).status).toBe(204);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("si la RPC falla, el reporte igual responde 204", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "svc-test");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://s.example");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("down");
      }),
    );
    const codes: number[] = [];
    for (let i = 0; i < CLIENT_INCIDENT_THRESHOLD; i++) codes.push((await POST(req(body("falla"), "10.0.0.4"))).status);
    expect(codes.every((c) => c === 204)).toBe(true);
  });
});
