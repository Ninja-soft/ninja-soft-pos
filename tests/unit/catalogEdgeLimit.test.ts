// @vitest-environment node
// SEC-34b · ADR-215: límite por IP del catálogo público en el borde y caché
// corta de public_catalog.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { IpRateLimiter, SANDBOX_IP_LIMIT_PER_MIN } from "@/lib/api/ipRateLimit";
import {
  CATALOG_IP_LIMIT_PER_MIN,
  isPublicCatalogPath,
  limitPublicCatalog,
  tooManyRequestsHtml,
} from "@/lib/catalog/edgeLimit";

const updateSession = vi.fn(async () => NextResponse.next());
vi.mock("@/lib/supabase/middleware", () => ({ updateSession: (...a: unknown[]) => updateSession(...(a as [])) }));

const unstableCache = vi.fn();
vi.mock("next/cache", () => ({
  unstable_cache: (fn: () => Promise<unknown>, key: string[], opts: unknown) => {
    unstableCache(key, opts);
    return fn;
  },
}));
const rpc = vi.fn();
// React 18 sólo trae cache() con la condición react-server (la que usa Next).
vi.mock("react", async (orig) => ({ ...(await orig<typeof import("react")>()), cache: <T,>(fn: T) => fn }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ rpc }) }));

const hdrs = (ip: string) => new Headers({ "x-forwarded-for": `${ip}, 10.0.0.1` });
const T0 = Date.UTC(2026, 11, 27, 12, 0, 0);

describe("isPublicCatalogPath", () => {
  it("cubre /c/<slug>, el seguimiento del pedido y /p/<slug>/<code>", () => {
    expect(isPublicCatalogPath("/c/kiosco-ana")).toBe(true);
    expect(isPublicCatalogPath("/c/kiosco-ana/pedido/abc")).toBe(true);
    expect(isPublicCatalogPath("/p/kiosco-ana/AAAAAAAAAAAAAAAAAAAAAA")).toBe(true);
  });
  it("no toca el resto de la app", () => {
    for (const p of ["/", "/c", "/c/", "/p/", "/pos", "/panel", "/precios", "/catalogo", "/api/v1/products", "/cx/a"]) {
      expect(isPublicCatalogPath(p)).toBe(false);
    }
  });
});

describe("IpRateLimiter con tope configurable", () => {
  it("el sandbox sigue en 60/min y el catálogo usa 300/min", () => {
    expect(SANDBOX_IP_LIMIT_PER_MIN).toBe(60);
    expect(CATALOG_IP_LIMIT_PER_MIN).toBe(300);
    const l = new IpRateLimiter(3);
    expect([1, 2, 3].map(() => l.hit("1.1.1.1", T0).allowed)).toEqual([true, true, true]);
    expect(l.hit("1.1.1.1", T0).allowed).toBe(false);
    expect(l.hit("2.2.2.2", T0).allowed).toBe(true);
  });
});

describe("limitPublicCatalog", () => {
  it("deja pasar hasta el tope y responde 429 con página amable después", async () => {
    const l = new IpRateLimiter(CATALOG_IP_LIMIT_PER_MIN);
    for (let i = 0; i < CATALOG_IP_LIMIT_PER_MIN; i++) {
      expect(limitPublicCatalog("/c/kiosco", hdrs("203.0.113.7"), T0 + i, l)).toBeNull();
    }
    const res = limitPublicCatalog("/p/kiosco/x", hdrs("203.0.113.7"), T0 + 500, l);
    expect(res?.status).toBe(429);
    expect(res?.headers.get("Retry-After")).toBe("60");
    expect(res?.headers.get("RateLimit-Limit")).toBe("300");
    expect(res?.headers.get("Content-Type")).toContain("text/html");
    expect(res?.headers.get("Cache-Control")).toBe("no-store");
    expect(await res?.text()).toContain("Esperá 60 segundos");
    // Otra IP no se ve afectada.
    expect(limitPublicCatalog("/c/kiosco", hdrs("198.51.100.2"), T0 + 500, l)).toBeNull();
  });

  it("las rutas que no son del catálogo no cuentan", () => {
    const l = new IpRateLimiter(1);
    for (let i = 0; i < 5; i++) expect(limitPublicCatalog("/pos", hdrs("203.0.113.8"), T0, l)).toBeNull();
    expect(l.size).toBe(0);
  });

  it("se libera en la ventana siguiente", () => {
    const l = new IpRateLimiter(2);
    limitPublicCatalog("/c/a", hdrs("203.0.113.9"), T0, l);
    limitPublicCatalog("/c/a", hdrs("203.0.113.9"), T0, l);
    expect(limitPublicCatalog("/c/a", hdrs("203.0.113.9"), T0, l)?.status).toBe(429);
    expect(limitPublicCatalog("/c/a", hdrs("203.0.113.9"), T0 + 120_000, l)).toBeNull();
  });

  it("la página 429 no tiene datos del negocio", () => {
    const html = tooManyRequestsHtml(12);
    expect(html).toContain('lang="es"');
    expect(html).toContain("noindex");
    expect(html).toContain("12 segundos");
  });
});

describe("middleware", () => {
  beforeEach(() => updateSession.mockClear());

  it("corta /c/* con 429 antes de la sesión y no toca otras rutas", async () => {
    const { middleware } = await import("@/middleware");
    const req = (path: string) =>
      new NextRequest(`https://pos.soft.ninja${path}`, { headers: { "x-forwarded-for": "192.0.2.50", host: "pos.soft.ninja" } });
    for (let i = 0; i < CATALOG_IP_LIMIT_PER_MIN; i++) {
      const r = await middleware(req("/c/kiosco"));
      expect(r.status).toBe(200);
    }
    expect(updateSession).toHaveBeenCalledTimes(CATALOG_IP_LIMIT_PER_MIN);
    const blocked = await middleware(req("/c/kiosco"));
    expect(blocked.status).toBe(429);
    expect(updateSession).toHaveBeenCalledTimes(CATALOG_IP_LIMIT_PER_MIN);
    // El panel con la misma IP sigue andando.
    const panel = await middleware(req("/panel"));
    expect(panel.status).toBe(200);
  });

  it("los prefetch de /c y /p cuentan en el tope y no piden sesión", async () => {
    const { middleware, config } = await import("@/middleware");
    expect(config.matcher).toEqual(expect.arrayContaining(["/c/:path+", "/p/:path+"]));
    const pre = (h: Record<string, string>) =>
      new NextRequest("https://pos.soft.ninja/p/kiosco/AAAAAAAAAAAAAAAAAAAAAA", {
        headers: { "x-forwarded-for": "192.0.2.77", host: "pos.soft.ninja", ...h },
      });
    for (let i = 0; i < CATALOG_IP_LIMIT_PER_MIN / 2; i++) {
      expect((await middleware(pre({ purpose: "prefetch" }))).status).toBe(200);
      expect((await middleware(pre({ "next-router-prefetch": "1" }))).status).toBe(200);
    }
    expect(updateSession).not.toHaveBeenCalled();
    expect((await middleware(pre({ purpose: "prefetch" }))).status).toBe(429);
  });
});

describe("getPublicCatalog (caché corta)", () => {
  beforeEach(() => {
    rpc.mockReset();
    unstableCache.mockClear();
  });

  it("configura unstable_cache por slug con revalidate corto y la RPC anon", async () => {
    const { getPublicCatalog, CATALOG_CACHE_SECONDS } = await import("@/lib/catalog/publicCatalogCache");
    rpc.mockResolvedValue({ data: { tenant: { name: "Ana" } }, error: null });
    const c = await getPublicCatalog("kiosco-ana");
    expect(c).toEqual({ tenant: { name: "Ana" } });
    expect(rpc).toHaveBeenCalledWith("public_catalog", { p_slug: "kiosco-ana" });
    expect(CATALOG_CACHE_SECONDS).toBeGreaterThan(0);
    expect(CATALOG_CACHE_SECONDS).toBeLessThanOrEqual(30);
    expect(unstableCache).toHaveBeenCalledWith(["public_catalog", "kiosco-ana"], {
      revalidate: CATALOG_CACHE_SECONDS,
      tags: ["public_catalog:kiosco-ana"],
    });
  });

  it("un error de la RPC devuelve null y fetchPublicCatalog lanza (unstable_cache no guarda lo que lanza)", async () => {
    const { getPublicCatalog, fetchPublicCatalog } = await import("@/lib/catalog/publicCatalogCache");
    rpc.mockResolvedValue({ data: null, error: { message: "boom" } });
    expect(await getPublicCatalog("roto")).toBeNull();
    await expect(fetchPublicCatalog(async () => ({ data: null, error: new Error("x") }), "s")).rejects.toThrow("x");
    await expect(fetchPublicCatalog(async () => ({ data: null, error: null }), "s")).resolves.toBeNull();
  });
});
