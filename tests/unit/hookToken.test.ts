// @vitest-environment node
// supabase/functions/_shared/hookToken.ts (SEC-29 · ADR-199): token HMAC por
// intent en las URLs de notificación sin firma (Ualá Bis, Talo, Viumi) y la
// decisión de los webhooks.
import { createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  HOOK_TOKEN_LEN,
  HOOK_TOKEN_SINCE,
  checkHookToken,
  decideHookToken,
  resolveHookSecret,
  signHookToken,
  verifyHookToken,
  withHookToken,
} from "@/supabase/functions/_shared/hookToken";

const INTENT = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const OTHER = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const SRK = "service-role-key-de-prueba";
const enc = new TextEncoder();

const b64url = (buf: Buffer) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("hookToken · sign", () => {
  it("es base64url(HMAC-SHA256) truncado a 22 y estable", async () => {
    const secret = enc.encode("secreto-explicito");
    const t1 = await signHookToken(INTENT, secret);
    const t2 = await signHookToken(INTENT, secret);
    expect(t1).toBe(t2);
    expect(t1).toHaveLength(HOOK_TOKEN_LEN);
    expect(t1).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const expected = b64url(createHmac("sha256", "secreto-explicito").update(INTENT).digest()).slice(0, 22);
    expect(t1).toBe(expected);
    expect(await signHookToken(OTHER, secret)).not.toBe(t1);
  });

  it("agrega t con ? o & según la URL", async () => {
    const secret = enc.encode("s");
    const t = await signHookToken(INTENT, secret);
    expect(await withHookToken(`https://hooks.soft.ninja/talo?intent=${INTENT}`, INTENT, secret)).toBe(
      `https://hooks.soft.ninja/talo?intent=${INTENT}&t=${t}`,
    );
    expect(await withHookToken("https://hooks.soft.ninja/x", INTENT, secret)).toBe(`https://hooks.soft.ninja/x?t=${t}`);
  });
});

describe("hookToken · secreto", () => {
  it("usa HOOK_URL_SECRET si está", async () => {
    const s = await resolveHookSecret({ HOOK_URL_SECRET: "abc", SUPABASE_SERVICE_ROLE_KEY: SRK });
    expect(Buffer.from(s).toString("utf8")).toBe("abc");
  });

  it("sin HOOK_URL_SECRET deriva de la service role key con HKDF (hook-url-v1)", async () => {
    const s = await resolveHookSecret({ HOOK_URL_SECRET: "  ", SUPABASE_SERVICE_ROLE_KEY: SRK });
    const expected = Buffer.from(hkdfSync("sha256", SRK, Buffer.alloc(0), "hook-url-v1", 32));
    expect(Buffer.from(s).equals(expected)).toBe(true);
    // No es la service role key cruda.
    expect(Buffer.from(s).toString("utf8")).not.toBe(SRK);
    const t = await signHookToken(INTENT, s);
    expect(t).toBe(b64url(createHmac("sha256", expected).update(INTENT).digest()).slice(0, 22));
  });

  it("sin ningún secreto falla", async () => {
    await expect(resolveHookSecret({})).rejects.toThrow("hook_secret_missing");
  });
});

describe("hookToken · verify", () => {
  const secret = enc.encode("secreto-explicito");

  it("acepta el token del intent", async () => {
    const t = await signHookToken(INTENT, secret);
    expect(await verifyHookToken(INTENT, t, secret)).toBe(true);
  });

  it("rechaza token falso, de otro intent, truncado, vacío o con otro secreto", async () => {
    const t = await signHookToken(INTENT, secret);
    const flipped = (t[0] === "A" ? "B" : "A") + t.slice(1);
    expect(await verifyHookToken(INTENT, flipped, secret)).toBe(false);
    expect(await verifyHookToken(OTHER, t, secret)).toBe(false);
    expect(await verifyHookToken(INTENT, t.slice(0, 21), secret)).toBe(false);
    expect(await verifyHookToken(INTENT, `${t}A`, secret)).toBe(false);
    expect(await verifyHookToken(INTENT, "", secret)).toBe(false);
    expect(await verifyHookToken(INTENT, null, secret)).toBe(false);
    expect(await verifyHookToken(INTENT, undefined, secret)).toBe(false);
    expect(await verifyHookToken(INTENT, "!".repeat(22), secret)).toBe(false);
    expect(await verifyHookToken(INTENT, t, enc.encode("otro"))).toBe(false);
    expect(await verifyHookToken("", t, secret)).toBe(false);
  });
});

describe("hookToken · decisión del webhook", () => {
  const OLD = "2026-12-20T10:00:00Z";
  const NEW = "2027-01-05T10:00:00Z";

  it("la transición está fijada en el código", () => {
    expect(Number.isFinite(Date.parse(HOOK_TOKEN_SINCE))).toBe(true);
    expect(Date.parse(OLD)).toBeLessThan(Date.parse(HOOK_TOKEN_SINCE));
    expect(Date.parse(NEW)).toBeGreaterThan(Date.parse(HOOK_TOKEN_SINCE));
  });

  it("token ok → ok (también en intents viejos)", () => {
    expect(decideHookToken({ token: "x", tokenValid: true, createdAt: NEW })).toBe("ok");
    expect(decideHookToken({ token: "x", tokenValid: true, createdAt: OLD })).toBe("ok");
  });

  it("falta el token + intent viejo → legacy (se acepta)", () => {
    expect(decideHookToken({ token: null, tokenValid: false, createdAt: OLD })).toBe("legacy");
    expect(decideHookToken({ token: "", tokenValid: false, createdAt: OLD })).toBe("legacy");
  });

  it("falta el token + intent nuevo o sin fecha → bad_token", () => {
    expect(decideHookToken({ token: null, tokenValid: false, createdAt: NEW })).toBe("bad_token");
    expect(decideHookToken({ token: undefined, tokenValid: false, createdAt: HOOK_TOKEN_SINCE })).toBe("bad_token");
    expect(decideHookToken({ token: null, tokenValid: false, createdAt: null })).toBe("bad_token");
    expect(decideHookToken({ token: null, tokenValid: false, createdAt: "no-es-fecha" })).toBe("bad_token");
  });

  it("token falso → bad_token siempre (también en intents viejos)", () => {
    expect(decideHookToken({ token: "x", tokenValid: false, createdAt: NEW })).toBe("bad_token");
    expect(decideHookToken({ token: "x", tokenValid: false, createdAt: OLD })).toBe("bad_token");
  });

  it("checkHookToken compone verify + decide", async () => {
    const secret = enc.encode("secreto-explicito");
    const t = await signHookToken(INTENT, secret);
    expect(await checkHookToken(INTENT, t, NEW, secret)).toBe("ok");
    expect(await checkHookToken(INTENT, null, OLD, secret)).toBe("legacy");
    expect(await checkHookToken(INTENT, null, NEW, secret)).toBe("bad_token");
    expect(await checkHookToken(OTHER, t, OLD, secret)).toBe("bad_token");
  });
});
