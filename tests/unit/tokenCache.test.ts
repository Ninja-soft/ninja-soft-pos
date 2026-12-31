// PAY-12 (ADR-287): caché por instancia del token OAuth de Getnet y Nave.
// Expira y se renueva; ante un 401 la Edge la descarta y pide uno nuevo.
import { describe, expect, it, vi } from "vitest";
import {
  TOKEN_RENEW_MARGIN_MS,
  TOKEN_TTL_DEFAULT_MS,
  TokenCache,
  credentialCacheKey,
  secretFingerprint,
  tokenExpiry,
} from "@/supabase/functions/_shared/tokenCache";
import {
  type GetnetTokenCache,
  forgetGetnetToken,
  getnetTokenKey,
  resolveGetnetAuthCached,
} from "@/supabase/functions/_shared/getnet";
import { createNaveClient } from "@/supabase/functions/_shared/nave";

describe("tokenCache · clave", () => {
  it("la clave no lleva el secreto en claro y cambia con el secreto", () => {
    const a = credentialCacheKey(["prod", "cid"], "super-secreto-1");
    const b = credentialCacheKey(["prod", "cid"], "super-secreto-2");
    expect(a).not.toContain("super-secreto");
    expect(a).not.toBe(b);
    expect(a.startsWith("prod|cid|")).toBe(true);
    expect(credentialCacheKey(["prod", "cid"], "super-secreto-1")).toBe(a);
    expect(secretFingerprint("x")).toMatch(/^[0-9a-f]+$/);
  });

  it("separa ambiente y client_id", () => {
    expect(credentialCacheKey(["prod", "cid"], "s")).not.toBe(credentialCacheKey(["test", "cid"], "s"));
    expect(credentialCacheKey(["prod", "a"], "s")).not.toBe(credentialCacheKey(["prod", "b"], "s"));
  });
});

describe("tokenCache · vencimiento", () => {
  it("usa expires_in menos el margen, y 10 min si no viene", () => {
    expect(tokenExpiry(1_000, 3600)).toBe(1_000 + 3600_000 - TOKEN_RENEW_MARGIN_MS);
    expect(tokenExpiry(1_000, undefined)).toBe(1_000 + TOKEN_TTL_DEFAULT_MS);
    expect(tokenExpiry(1_000, "nope")).toBe(1_000 + TOKEN_TTL_DEFAULT_MS);
    expect(tokenExpiry(0, 10 * 24 * 3600)).toBe(24 * 3600_000);
  });

  it("una entrada vencida no se devuelve y se borra", () => {
    let now = 0;
    const c = new TokenCache<{ p: string }>(() => now);
    c.set("k", "T1", 100, { p: "x" });
    expect(c.get("k")?.token).toBe("T1");
    now = 100;
    expect(c.get("k")).toBeNull();
    expect(c.size).toBe(0);
  });
});

describe("getnet · token cacheado (resolveGetnetAuthCached)", () => {
  const tokenRes = (token: string, expires_in?: number) =>
    new Response(JSON.stringify({ access_token: token, ...(expires_in ? { expires_in } : {}) }), { status: 200 });
  const sec = { client_id: "cid", client_secret: "s1", api_profile: "geopagos", environment: "prod" };

  function setup(tokens: string[], expiresIn?: number) {
    let now = 1_000_000;
    const cache: GetnetTokenCache = new TokenCache(() => now);
    const fetchImpl = vi.fn(async () => {
      const t = tokens.shift();
      if (!t) throw new Error("sin respuesta");
      return tokenRes(t, expiresIn);
    });
    return { cache, fetchImpl, advance: (ms: number) => (now += ms) };
  }

  it("pide el token una vez y después lo reutiliza", async () => {
    const { cache, fetchImpl } = setup(["T1"]);
    const a = await resolveGetnetAuthCached(sec, false, { fetchImpl, cache });
    const b = await resolveGetnetAuthCached(sec, false, { fetchImpl, cache });
    expect(a.ok && a.token).toBe("T1");
    expect(a.ok && a.cached).toBe(false);
    expect(b.ok && b.token).toBe("T1");
    expect(b.ok && b.cached).toBe(true);
    expect(b.ok && b.profile.key).toBe("geopagos");
    expect(b.ok && b.detected).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("expira y se renueva", async () => {
    const { cache, fetchImpl, advance } = setup(["T1", "T2"], 120);
    await resolveGetnetAuthCached(sec, false, { fetchImpl, cache });
    advance(120_000 - TOKEN_RENEW_MARGIN_MS);
    const r = await resolveGetnetAuthCached(sec, false, { fetchImpl, cache });
    expect(r.ok && r.token).toBe("T2");
    expect(r.ok && r.cached).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("ante un 401 se descarta (forgetGetnetToken) y se renueva", async () => {
    const { cache, fetchImpl } = setup(["T1", "T2"]);
    await resolveGetnetAuthCached(sec, false, { fetchImpl, cache });
    forgetGetnetToken(sec, false, cache);
    const r = await resolveGetnetAuthCached(sec, false, { fetchImpl, cache });
    expect(r.ok && r.token).toBe("T2");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("otro client_secret no reusa el token", async () => {
    const { cache, fetchImpl } = setup(["T1", "T2"]);
    await resolveGetnetAuthCached(sec, false, { fetchImpl, cache });
    const r = await resolveGetnetAuthCached({ ...sec, client_secret: "s2" }, false, { fetchImpl, cache });
    expect(r.ok && r.token).toBe("T2");
    expect(getnetTokenKey(sec, false)).not.toBe(getnetTokenKey({ ...sec, client_secret: "s2" }, false));
    expect(getnetTokenKey(sec, false)).not.toContain("s1|");
  });

  it("credencial incompleta: sin clave ni caché", async () => {
    expect(getnetTokenKey({ client_id: "cid" }, false)).toBeNull();
  });

  it("un fallo de token no queda cacheado", async () => {
    const cache: GetnetTokenCache = new TokenCache();
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 401 }));
    const r = await resolveGetnetAuthCached(sec, false, { fetchImpl, cache });
    expect(r.ok).toBe(false);
    expect(cache.size).toBe(0);
  });
});

describe("nave · clave del token con la huella del secreto", () => {
  it("otro client_secret con el mismo client_id no reusa el token", async () => {
    const cache = new Map<string, { token: string; exp: number }>();
    const tokens = ["T1", "T2"];
    const seen: string[] = [];
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (auth) {
        seen.push(auth);
        return new Response("{}", { status: 200 });
      }
      return new Response(JSON.stringify({ access_token: tokens.shift(), expires_in: 86400 }), { status: 200 });
    });
    const mk = (clientSecret: string) =>
      createNaveClient({
        env: "sandbox",
        clientId: "cid",
        clientSecret,
        fetchFn: fetchFn as unknown as typeof fetch,
        tokenCache: cache,
      });
    await mk("s1").request("GET", "https://api-sandbox.ranty.io/x");
    await mk("s1").request("GET", "https://api-sandbox.ranty.io/x");
    await mk("s2").request("GET", "https://api-sandbox.ranty.io/x");
    expect(seen).toEqual(["Bearer T1", "Bearer T1", "Bearer T2"]);
    expect([...cache.keys()].some((k) => k.includes("s1"))).toBe(false);
  });
});
