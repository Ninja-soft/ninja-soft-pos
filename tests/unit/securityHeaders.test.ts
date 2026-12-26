import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config.mjs";
import { buildCsp, securityHeaders, supabaseOrigins } from "../../lib/security/headers.mjs";
import { parseCspReport, stripUrl } from "@/lib/security/cspReport";

// SEC-44 / ADR-197: headers de seguridad y CSP sólo en report-only.
type Entry = { source: string; headers: { key: string; value: string }[] };
const SUPA = "https://abc123.supabase.co";

function headersFor(entries: Entry[], source: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of entries.filter((x) => x.source === source)) for (const h of e.headers) out[h.key] = h.value;
  return out;
}

describe("securityHeaders (SEC-44)", () => {
  const entries = securityHeaders({ supabaseUrl: SUPA }) as Entry[];
  const all = headersFor(entries, "/:path*");

  it("manda HSTS, nosniff, Referrer-Policy y Permissions-Policy en toda la app", () => {
    expect(all["Strict-Transport-Security"]).toBe("max-age=63072000; includeSubDomains");
    expect(all["Strict-Transport-Security"]).not.toContain("preload");
    expect(all["X-Content-Type-Options"]).toBe("nosniff");
    expect(all["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(all["Permissions-Policy"]).toBe("camera=(self), geolocation=(self), microphone=()");
  });

  it("la CSP es sólo report-only, nunca enforce", () => {
    for (const e of entries) {
      expect(e.headers.map((h) => h.key)).not.toContain("Content-Security-Policy");
    }
    expect(all["Content-Security-Policy-Report-Only"]).toContain("report-uri /api/client-error?kind=csp");
  });

  it("X-Frame-Options SAMEORIGIN en todo menos el catálogo público", () => {
    const xfo = entries.find((e) => e.headers.some((h) => h.key === "X-Frame-Options"))!;
    expect(xfo.headers).toEqual([{ key: "X-Frame-Options", value: "SAMEORIGIN" }]);
    const re = new RegExp(`^${xfo.source}$`);
    for (const p of ["/", "/login", "/pos", "/pagar/123", "/customer-display", "/kds", "/clientes", "/internal"]) {
      expect(re.test(p), p).toBe(true);
    }
    expect(re.test("/c/mi-negocio")).toBe(false);
    expect(re.test("/c/mi-negocio/pedido/tok")).toBe(false);
  });

  it("el catálogo público pisa la CSP sin frame-ancestors (va después de la general)", () => {
    const idxAll = entries.findIndex((e) => e.source === "/:path*");
    const idxC = entries.findIndex((e) => e.source === "/c/:path*");
    expect(idxC).toBeGreaterThan(idxAll);
    const c = headersFor(entries, "/c/:path*")["Content-Security-Policy-Report-Only"];
    expect(c).not.toContain("frame-ancestors");
    expect(all["Content-Security-Policy-Report-Only"]).toContain("frame-ancestors 'self'");
  });

  it("next.config expone los mismos headers", async () => {
    const fromConfig = (await nextConfig.headers!()) as Entry[];
    expect(fromConfig.map((e) => e.source)).toEqual(entries.map((e) => e.source));
  });
});

describe("buildCsp (SEC-44)", () => {
  const csp = buildCsp({ supabaseUrl: SUPA });
  const dir = (name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `)) ?? "";

  it("conecta a Supabase por https y wss (Realtime) y al puente local", () => {
    expect(dir("connect-src")).toContain(SUPA);
    expect(dir("connect-src")).toContain("wss://abc123.supabase.co");
    expect(dir("connect-src")).toContain("ws://127.0.0.1:*");
    expect(dir("connect-src")).toContain("https://dolarapi.com");
  });

  it("permite Leaflet, Google Fonts e imágenes https; bloquea object", () => {
    expect(dir("script-src")).toContain("https://unpkg.com");
    expect(dir("style-src")).toContain("https://fonts.googleapis.com");
    expect(dir("font-src")).toContain("https://fonts.gstatic.com");
    expect(dir("img-src")).toBe("img-src 'self' data: blob: https:");
    expect(dir("object-src")).toBe("object-src 'none'");
    expect(dir("base-uri")).toBe("base-uri 'self'");
  });

  it("vercel.live sólo en previews", () => {
    expect(csp).not.toContain("vercel.live");
    expect(buildCsp({ supabaseUrl: SUPA, vercelPreview: true })).toContain("https://vercel.live");
  });

  it("sin URL de Supabase cae al comodín", () => {
    expect(supabaseOrigins(undefined)).toEqual(["https://*.supabase.co", "wss://*.supabase.co"]);
    expect(supabaseOrigins("http://127.0.0.1:54321")).toEqual(["http://127.0.0.1:54321", "ws://127.0.0.1:54321"]);
  });
});

describe("parseCspReport (SEC-44)", () => {
  it("normaliza el reporte y saca query strings", () => {
    const v = parseCspReport({
      "csp-report": {
        "document-uri": "https://pos.soft.ninja/pagar/abc?token=secreto",
        "violated-directive": "script-src-elem 'self'",
        "effective-directive": "script-src-elem",
        "blocked-uri": "https://evil.example/x.js?k=1",
        "source-file": "https://pos.soft.ninja/_next/static/chunks/a.js?v=2",
        "line-number": 12,
        disposition: "report",
        "script-sample": "alert(document.cookie)",
      },
    });
    expect(v).toEqual({
      document: "/pagar/abc",
      directive: "script-src-elem",
      blocked: "https://evil.example/x.js",
      source: "https://pos.soft.ninja/_next/static/chunks/a.js",
      line: 12,
      disposition: "report",
    });
    expect(JSON.stringify(v)).not.toContain("secreto");
    expect(JSON.stringify(v)).not.toContain("cookie");
  });

  it("usa el nombre de violated-directive si falta effective-directive", () => {
    const v = parseCspReport({ "csp-report": { "violated-directive": "img-src 'self' https:", "blocked-uri": "inline" } });
    expect(v?.directive).toBe("img-src");
    expect(v?.blocked).toBe("inline");
  });

  it("rechaza lo que no es un reporte CSP", () => {
    expect(parseCspReport(null)).toBeNull();
    expect(parseCspReport({ boundary: "x" })).toBeNull();
    expect(parseCspReport({ "csp-report": "x" })).toBeNull();
  });

  it("data: y blob: quedan como esquema", () => {
    expect(stripUrl("data:image/png;base64,AAAA")).toBe("data");
    expect(stripUrl("blob:https://pos.soft.ninja/uuid")).toBe("blob");
  });
});
