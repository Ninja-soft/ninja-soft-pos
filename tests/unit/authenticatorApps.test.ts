// SEC-23 (ADR-186): catálogo de apps autenticadoras del MFA del staff.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  AUTHENTICATOR_APPS,
  BRANDED_AUTHENTICATOR_APPS,
  appFromFriendlyName,
  buildFactorFriendlyName,
  factorDisplayName,
  getAuthenticatorApp,
  isAuthenticatorAppKey,
} from "@/lib/auth/authenticatorApps";

describe("catálogo de apps autenticadoras", () => {
  it("tiene las 4 apps pedidas más Otra", () => {
    expect(AUTHENTICATOR_APPS.map((a) => a.key)).toEqual([
      "google_authenticator",
      "microsoft_authenticator",
      "authy",
      "onepassword",
      "other",
    ]);
    expect(BRANDED_AUTHENTICATOR_APPS).toHaveLength(4);
  });

  it("cada logo es un SVG local que existe en public/", () => {
    for (const a of BRANDED_AUTHENTICATOR_APPS) {
      expect(a.logo).toMatch(/^\/images\/authenticators\/.+\.svg$/);
      expect(fs.existsSync(path.join(process.cwd(), "public", a.logo!))).toBe(true);
    }
  });

  it("los links de descarga son https y las apps de celular tienen las dos tiendas", () => {
    for (const a of AUTHENTICATOR_APPS) {
      for (const d of a.downloads) expect(d.href.startsWith("https://")).toBe(true);
    }
    for (const k of ["google_authenticator", "microsoft_authenticator", "authy"] as const) {
      const hrefs = getAuthenticatorApp(k).downloads.map((d) => d.href).join(" ");
      expect(hrefs).toContain("apps.apple.com");
      expect(hrefs).toContain("play.google.com");
    }
    expect(getAuthenticatorApp("onepassword").downloads[0]!.href).toContain("1password.com");
  });

  it("isAuthenticatorAppKey", () => {
    expect(isAuthenticatorAppKey("authy")).toBe(true);
    expect(isAuthenticatorAppKey("bitwarden")).toBe(false);
    expect(isAuthenticatorAppKey(undefined)).toBe(false);
  });
});

describe("friendly_name del factor", () => {
  const now = new Date("2026-12-28T13:05:00Z");

  it("arma '<App> · <fecha>' y lo vuelve a leer", () => {
    for (const a of BRANDED_AUTHENTICATOR_APPS) {
      const fn = buildFactorFriendlyName(a.key, now);
      expect(fn).toBe(`${a.label} · 2026-12-28 13:05`);
      expect(appFromFriendlyName(fn)).toBe(a.key);
      expect(factorDisplayName(fn)).toBe(a.label);
    }
  });

  it("'Otra app' queda como App autenticadora, sin app conocida", () => {
    const fn = buildFactorFriendlyName("other", now);
    expect(fn).toBe("App autenticadora · 2026-12-28 13:05");
    expect(appFromFriendlyName(fn)).toBeNull();
    expect(factorDisplayName(fn)).toBe("App autenticadora");
  });

  it("factores viejos sin app elegida", () => {
    expect(appFromFriendlyName("NinjaSoft 2026-12-28 10:00")).toBeNull();
    expect(factorDisplayName("NinjaSoft 2026-12-28 10:00")).toBe("App autenticadora");
    expect(factorDisplayName(null)).toBe("App autenticadora");
    expect(factorDisplayName("")).toBe("App autenticadora");
  });

  it("normaliza variantes de nombre", () => {
    expect(appFromFriendlyName("google auth")).toBe("google_authenticator");
    expect(appFromFriendlyName("MS Authenticator")).toBe("microsoft_authenticator");
    expect(appFromFriendlyName("Twilio")).toBe("authy");
    expect(appFromFriendlyName("1 Password")).toBe("onepassword");
    expect(appFromFriendlyName("OnePassword")).toBe("onepassword");
    expect(appFromFriendlyName("Mi Yubikey")).toBeNull();
    expect(factorDisplayName("Mi Yubikey · 2026-01-01 00:00")).toBe("Mi Yubikey");
  });
});
